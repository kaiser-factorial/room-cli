/**
 * The menu: `room` with no command. Start opens a choice of defaults, the
 * last setup, or a configuration for this room. Also look back
 * at past rooms, set up the moderator, and see what
 * skills and MCP servers the harnesses here have (and share them).
 *
 * Keys: ↑↓ move, enter picks or edits, space toggles, ←→ cycles a choice,
 * esc goes back, q quits from home.
 */
import { Box, Text, useApp, useInput, useStdout } from "ink";
import TextInput from "ink-text-input";
import { useEffect, useMemo, useRef, useState } from "react";
import { defaultProfile, PROFILES, type StartupProfile } from "../../profiles.js";
import { SkillPicker } from "../tui/skill-picker.js";
import { defaultSkillPins } from "../../skill-pins.js";
import type { McpServerEntry, Skill } from "../../discover.js";
import { humanBytes } from "../../history.js";
import { DEFAULT_MODERATOR_MODEL } from "../../moderator.js";
import type { SeatConfig } from "../../seat/types.js";
import { untaggedAudience } from "../../coordination/wake.js";
import { maskKey, type Settings } from "../../settings.js";
import { applyTeam, teamFromSetup, type Team } from "../../teams.js";
import { sanitizeForTerminal } from "../terminal.js";

/** The global history has two kinds of rooms with different reopen semantics. */
export type ManagedPastRoomSummary = {
  kind: "managed";
  migrated?: boolean;
  id: string;
  name: string;
  cwd: string;
  started?: string;
  seats: string[];
  latestSeats?: string[];
  updated: Date;
  bytes: number;
  archived: boolean;
  desks: number;
  last?: string;
};

export type HostedPastRoomSummary = {
  kind: "hosted";
  id: string;
  name: string;
  human: string;
  updated: Date;
  bytes: number;
  live: boolean;
  last?: string;
};

export type PastRoomSummary = ManagedPastRoomSummary | HostedPastRoomSummary;

export type MenuResult =
  | { action: "start"; settings: Settings }
  | { action: "resume"; id: string; cwd: string; seats?: string[]; hybrid?: boolean }
  | { action: "host"; name: string; live?: boolean }
  | { action: "quit" };

export interface MenuContext {
  roster: SeatConfig[];
  rosterFor?: (cwd: string) => SeatConfig[];
  roles: Array<{ id: string; label: string }>;
  settings: Settings;
  lastSetup?: Settings;
  teams: {
    list: () => string[];
    load: (name: string) => Team;
    save: (name: string, team: Team, replace: boolean) => void;
    fromRoom: (id: string) => { team: Team; warning?: string };
  };
  firstRun: boolean;
  /** The saved OpenRouter key, or the environment's. */
  openrouterKey?: string;
  skills: Skill[];
  mcp: McpServerEntry[];
  rooms: () => PastRoomSummary[] | Promise<PastRoomSummary[]>;
  /** Rendered transcript lines for either kind of room. */
  transcript: (room: PastRoomSummary) => string[];
  archive: (room: ManagedPastRoomSummary) => Promise<{ saved: number }>;
  /** Archive every idle room in this directory. */
  prune?: () => Promise<{ saved: number; rooms: number }>;
  save: (s: Settings) => void;
  saveKey: (key: string | undefined) => void;
  cwd: string;
}

type Screen = "home" | "start" | "teams" | "configure" | "moderator" | "skills" | "rooms" | "room" | "resumeSeats" | "view";

interface Editing {
  label: string;
  value: string;
  mask?: boolean;
  done: (value: string) => void;
}

const MOD_CHOICES = ["auto", "you", "off", "model"] as const;

export function Menu({ ctx, onDone }: { ctx: MenuContext; onDone: (r: MenuResult) => void }) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [screen, setScreen] = useState<Screen>("home");
  const [cursor, setCursor] = useState(0);
  const [settings, setSettings] = useState<Settings>(ctx.settings);
  const [draft, setDraft] = useState<Settings>(ctx.settings);
  const [teamName, setTeamName] = useState<string>();
  const [teams, setTeams] = useState<{ name: string; seats?: string[] }[]>([]);
  const [key, setKey] = useState<string | undefined>(ctx.openrouterKey);
  const [editing, setEditing] = useState<Editing | undefined>();
  const [note, setNote] = useState<string | undefined>(ctx.firstRun ? "Welcome. Choose Start room, then Configure room to pick your seats." : undefined);
  const initialRooms = useMemo(() => ctx.rooms(), []);
  const [rooms, setRooms] = useState<PastRoomSummary[]>(() => Array.isArray(initialRooms) ? initialRooms : []);
  const [loadingRooms, setLoadingRooms] = useState(!Array.isArray(initialRooms));
  const roomsRequest = useRef(0);
  useEffect(() => {
    if (!Array.isArray(initialRooms)) {
      const request = ++roomsRequest.current;
      void initialRooms.then((fresh) => {
        if (request === roomsRequest.current) { setRooms(fresh); setLoadingRooms(false); }
      }).catch((err) => { if (request === roomsRequest.current) { setLoadingRooms(false); setNote((err as Error).message); } });
    }
  }, [initialRooms]);
  const [picked, setPicked] = useState<PastRoomSummary | undefined>();
  const [resumeDraft, setResumeDraft] = useState<{ id: string; cwd: string; missing: string[]; seats: string[]; roster: SeatConfig[]; hybrid?: boolean }>();
  const [scroll, setScroll] = useState(0);
  const [browsing, setBrowsing] = useState(false);
  const [pinSeat, setPinSeat] = useState<SeatConfig>();

  const finish = (r: MenuResult) => {
    onDone(r);
    exit();
  };
  const refreshRooms = (after?: (fresh: PastRoomSummary[]) => void) => {
    const request = ++roomsRequest.current;
    const loaded = ctx.rooms();
    const show = (fresh: PastRoomSummary[]) => {
      if (request !== roomsRequest.current) return;
      setRooms(fresh);
      setLoadingRooms(false);
      after?.(fresh);
    };
    if (Array.isArray(loaded)) show(loaded);
    else {
      setLoadingRooms(true);
      void loaded.then(show).catch((err) => { if (request === roomsRequest.current) { setLoadingRooms(false); setNote((err as Error).message); } });
    }
  };
  const go = (s: Screen) => {
    if (s === "teams") {
      try {
        setTeams(ctx.teams.list().map(name => {
          try { return { name, seats: ctx.teams.load(name).seats }; }
          catch { return { name }; }
        }));
      } catch (err) { return setNote((err as Error).message); }
    }
    if (s === "rooms") refreshRooms();
    setScreen(s);
    setCursor(0);
    setNote(undefined);
  };
  const update = (patch: Partial<Settings>) => setSettings((s) => ({ ...s, ...patch }));
  const persist = (s: Settings, msg = "saved") => {
    ctx.save(s);
    setNote(msg);
  };
  const start = (s: Settings) => {
    if (!s.seats?.length) return setNote("No seats selected. Choose Configure room to pick who joins.");
    const missing = s.seats.filter((name) => !ctx.roster.some((seat) => seat.name === name));
    if (missing.length) return setNote(`Seats unavailable in this roster: ${missing.join(", ")}. Choose Configure room to pick available seats.`);
    finish({ action: "start", settings: s });
  };
  const resumeManaged = (room: ManagedPastRoomSummary, cwd: string, hybrid?: boolean) => {
    const target = { id: room.id, cwd, hybrid };
    const first = room.migrated && !room.seats.length;
    if (cwd !== ctx.cwd && !first) return finish({ action: "resume", ...target });
    let roster = ctx.roster;
    if (cwd !== ctx.cwd) {
      if (!ctx.rosterFor) return setNote("Open the menu in the target workspace to choose native seats.");
      try { roster = ctx.rosterFor(cwd); }
      catch (err) { return setNote((err as Error).message); }
    }
    const available = new Set(roster.map((seat) => seat.name));
    const missing = room.seats.filter((seat) => !available.has(seat));
    if (!first && !missing.length) return finish({ action: "resume", ...target });
    setResumeDraft({ ...target, roster, missing, seats: room.seats.filter((seat) => available.has(seat)) });
    go("resumeSeats");
  };
  const configure = (name?: string) => {
    try {
      setDraft(structuredClone(name ? applyTeam(settings, ctx.teams.load(name)) : settings));
    } catch (err) { return setNote((err as Error).message); }
    setTeamName(name);
    go("configure");
  };
  const saveAsTeam = (source: () => { team: Team; warning?: string }) => {
    try {
      const { team, warning } = source();
      setNote(warning ?? `Saves ${team.seats.join(", ")} and their personas. Joined chats stay separate.`);
      setEditing({ label: "Team name", value: "", done: value => {
        const name = value.trim();
        const write = (replace: boolean) => {
          try {
            ctx.teams.save(name, team, replace);
            if (screen === "teams") go("teams");
            setNote(`Saved team ${name}.${warning ? " " + warning : ""}`);
          } catch (err) { setNote((err as Error).message); }
        };
        try {
          if (ctx.teams.list().includes(name)) {
            setEditing({ label: `Replace team ${name}? Type yes`, value: "", done: v =>
              v.trim() === "yes" ? write(true) : setNote("Team unchanged.") });
          } else write(false);
        } catch (err) { setNote((err as Error).message); }
      } });
    } catch (err) { setNote((err as Error).message); }
  };
  const edit = (patch: Partial<Settings>) => setDraft((s) => ({ ...s, ...patch }));

  const inRoom = draft.seats ?? [];
  const missingSeats = inRoom.filter(name => !ctx.roster.some(s => s.name === name));
  const backFromConfig = () => go(teamName ? "teams" : "start");
  const roleIds = ["", ...ctx.roles.map((r) => r.id)];
  const modSpec = settings.moderator ?? "auto";
  const modChoice: (typeof MOD_CHOICES)[number] = (MOD_CHOICES as readonly string[]).includes(modSpec) ? (modSpec as "auto") : "model";

  // ---- rows per screen: a label, and what enter / space / ←→ do ----
  interface Row {
    label: React.ReactNode;
    enter?: () => void;
    space?: () => void;
    cycle?: (dir: 1 | -1) => void;
    tab?: () => void;
    skills?: () => void;
    hint?: string;
  }
  let title = "";
  let rows: Row[] = [];
  let body: React.ReactNode = null;

  if (screen === "home") {
    title = "room";
    rows = [
      {
        label: "Start room",
        enter: () => go("start"),
      },
      { label: loadingRooms ? "Past rooms (loading…)" : `Past rooms (${rooms.length})`, enter: () => go("rooms") },
      { label: `Moderator: ${modSpec === "auto" ? `auto (${key ? "OpenRouter" : "you, no key yet"})` : modSpec}`, enter: () => go("moderator") },
      { label: `Skills & MCP (${ctx.skills.length} skills, ${ctx.mcp.length} servers)`, enter: () => go("skills") },
      { label: "Quit", enter: () => finish({ action: "quit" }) },
    ];
  } else if (screen === "start") {
    title = "Start room";
    rows = [
      { label: `Start default (${settings.seats?.join(", ") || "no seats set"})`, enter: () => start(settings) },
      {
        label: `Start last room setup (${ctx.lastSetup?.seats?.join(", ") || "none yet"})`,
        hint: "A new conversation with the last setup; use Past rooms to resume a conversation.",
        enter: () => ctx.lastSetup?.seats?.length ? start(ctx.lastSetup) : setNote("No last setup saved yet. Start a default or configured room first."),
      },
      { label: "Configure room", enter: configure },
      { label: "Saved teams", hint: "Review a lineup or start a new conversation.", enter: () => go("teams") },
      { label: "Back", enter: () => go("home") },
    ];
  } else if (screen === "teams") {
    title = "Saved teams";
    body = <Text dimColor>{teams.length ? "Enter to review, edit or start a fresh room." : "No teams yet. Save a lineup here or from Past rooms."}</Text>;
    rows = [
      ...teams.map(({ name, seats }) => ({
        label: `${name} · ${seats?.join(", ") ?? "unreadable"}`, enter: () => configure(name),
      })),
      { label: "Configure a new team", enter: configure },
      ...(ctx.lastSetup?.seats?.length ? [{ label: "Save last setup as team",
        enter: () => saveAsTeam(() => ({ team: teamFromSetup(ctx.lastSetup!) })) }] : []),
      { label: "Back", enter: () => go("start") },
    ];
  } else if (screen === "configure") {
    title = teamName ? `Configure room · ${teamName}` : "Configure room";
    body = <Text dimColor>Tab sets the seat profile · S opens skill pins · * profile override</Text>;
    const cycleDefault = (d: number) => edit({ profile: PROFILES[(PROFILES.indexOf(draft.profile ?? "coding") + d + PROFILES.length) % PROFILES.length] });
    rows = [
      ...(missingSeats.length ? [{ label: `Remove unavailable seats (${missingSeats.join(", ")})`,
        enter: () => edit({ seats: inRoom.filter(n => !missingSeats.includes(n)) }) }]
        : teamName ? [{ label: `Start fresh with ${inRoom.join(", ") || "no seats"}`, enter: () => start(draft) }] : []),
      {
        label: `Your name: ${draft.human ?? "Corina"}`,
        enter: () => setEditing({ label: "Your name", value: draft.human ?? "Corina", done: (v) => v.trim() && edit({ human: v.trim() }) }),
      },
      ...ctx.roster.map((s): Row => {
        const on = inRoom.includes(s.name);
        const role = draft.roles?.[s.name] === "none" ? "" : draft.roles?.[s.name] ?? s.role ?? "";
        const persona = draft.personas?.[s.name];
        const override = Object.hasOwn(draft.profiles ?? {}, s.name) ? draft.profiles?.[s.name] : undefined;
        const profile = defaultProfile(s, draft);
        const pinCount = defaultSkillPins(s, draft).length;
        return {
          label: (
            <Text>
              <Text color={on ? "green" : "gray"}>{on ? "[x]" : "[ ]"}</Text>
              {` ${s.name.padEnd(8)} role: ${(ctx.roles.find((r) => r.id === role)?.label ?? "none").padEnd(12)} `}
              <Text color="cyan">{(profile + (override || s.profile ? "*" : "")).padEnd(11)}</Text>
              {pinCount ? <Text color="yellow">{` pins ${pinCount}`}</Text> : null}
              {` persona: ${persona ? truncate(sanitizeForTerminal(persona), pinCount ? 13 : 20) : "none"}`}
            </Text>
          ),
          hint: "space in/out · ←→ role · tab profile · s skill pins · enter persona",
          skills: () => draft.shareSkills === false ? setNote("Enable sharing in Skills & MCP to use skill pins.") : setPinSeat(s),
          tab: () => {
            const choices: (StartupProfile | undefined)[] = [undefined, ...PROFILES];
            const next = choices[(choices.indexOf(override) + 1) % choices.length];
            const profiles = { ...draft.profiles };
            if (next) profiles[s.name] = next;
            else delete profiles[s.name];
            edit({ profiles });
          },
          space: () => edit({ seats: on ? inRoom.filter(x => x !== s.name) : [...inRoom, s.name] }),
          cycle: (d) => {
            const next = roleIds[(roleIds.indexOf(role) + d + roleIds.length) % roleIds.length];
            const roles = { ...(draft.roles ?? {}) };
            if (next) roles[s.name] = next;
            else if (s.role) roles[s.name] = "none";
            else delete roles[s.name];
            edit({ roles });
          },
          enter: () =>
            setEditing({
              label: `${s.name}'s persona (who it is, in a sentence or two; empty for none)`,
              value: persona ?? "",
              done: (v) => {
                const personas = { ...(draft.personas ?? {}) };
                if (v.trim()) personas[s.name] = v.trim();
                else delete personas[s.name];
                edit({ personas });
              },
            }),
        };
      }),
      {
        label: `Default startup profile: ${draft.profile ?? "coding"}`,
        hint: "←→ coding, review or discussion · applies to seats without an override",
        cycle: cycleDefault,
        enter: () => cycleDefault(1),
      },
      {
        label: `Untagged messages wake: ${untaggedAudience(draft.wake)}`,
        hint: "←→ or enter",
        cycle: () => edit({ wake: draft.wake === "last" ? "addressed" : draft.wake === "addressed" ? "all" : "last" }),
        enter: () => edit({ wake: draft.wake === "last" ? "addressed" : draft.wake === "addressed" ? "all" : "last" }),
      },
      {
        label: `Seat-to-seat wakes per message: ${draft.cap === "off" ? "no limit" : (draft.cap ?? 6)}`,
        hint: "←→",
        cycle: (d) => {
          const cur = draft.cap === "off" ? 0 : (draft.cap ?? 6);
          const next = cur + d;
          edit({ cap: next <= 0 ? "off" : next });
        },
      },
      {
        label: `Turn order: ${draft.mode ?? "sequential"}`,
        hint: "←→ or enter",
        cycle: () => edit({ mode: draft.mode === "parallel" ? "sequential" : "parallel" }),
        enter: () => edit({ mode: draft.mode === "parallel" ? "sequential" : "parallel" }),
      },
      {
        label: `Open rooms in: ${draft.tui === false ? "the plain REPL" : "the TUI"}`,
        hint: "←→ or enter",
        cycle: () => edit({ tui: draft.tui === false }),
        enter: () => edit({ tui: draft.tui === false }),
      },
      ...(!teamName || missingSeats.length ? [{ label: <Text bold>Start room</Text>, enter: () => start(draft) }] : []),
      {
        label: "Save as default",
        enter: () => {
          persist(draft, "Saved as default. Choose Start room when ready.");
          setSettings(structuredClone(draft));
        },
      },
      { label: "Save as team", hint: "Use a new name to keep the original team.", enter: () => saveAsTeam(() => ({ team: teamFromSetup(draft, ctx.roster) })) },
      { label: "Back", enter: backFromConfig },
    ];
  } else if (screen === "moderator") {
    title = "Moderator";
    body = (
      <Text dimColor>
        When a limit trips (the wake cap, an echo, a seat's post limit), the moderator decides whether it goes through. auto: a model on
        OpenRouter when there is a key, else you.
      </Text>
    );
    rows = [
      {
        label: `Who decides: ${modChoice === "model" ? `a model of your choosing (${modSpec})` : modChoice}`,
        hint: "←→",
        cycle: (d) => {
          const next = MOD_CHOICES[(MOD_CHOICES.indexOf(modChoice) + d + MOD_CHOICES.length) % MOD_CHOICES.length];
          update({ moderator: next === "model" ? DEFAULT_MODERATOR_MODEL : next });
        },
      },
      {
        label: `Model: ${modChoice === "model" ? modSpec : `${DEFAULT_MODERATOR_MODEL} (default)`}`,
        hint: "enter to type an OpenRouter model id",
        enter: () => setEditing({ label: "OpenRouter model id", value: modChoice === "model" ? modSpec : DEFAULT_MODERATOR_MODEL, done: (v) => v.trim() && update({ moderator: v.trim() }) }),
      },
      {
        label: `OpenRouter key: ${maskKey(key)}`,
        hint: "enter to paste a key (saved to secrets.toml, readable only by you); empty clears it",
        enter: () =>
          setEditing({
            label: "OpenRouter API key",
            value: "",
            mask: true,
            done: (v) => {
              const k = v.trim() || undefined;
              ctx.saveKey(k);
              setKey(k);
              setNote(k ? "Key saved." : "Key cleared.");
            },
          }),
      },
      { label: <Text bold>Save</Text>, enter: () => persist(settings) },
      { label: "Back", enter: () => go("home") },
    ];
  } else if (screen === "skills") {
    title = "Skills & MCP";
    const share = settings.shareSkills !== false;
    const shared = new Set(settings.shareMcp ?? []);
    rows = [
      {
        label: `Share skills with every seat: ${share ? "on" : "off"}`,
        hint: "space · seats read them through the room's skills tool",
        space: () => update({ shareSkills: !share }),
        enter: () => update({ shareSkills: !share }),
      },
      { label: `Browse skills (${ctx.skills.length})`, hint: "enter to explore by topic or search", enter: () => setBrowsing(true) },
      ...ctx.mcp.map((m): Row => {
        const on = shared.has(m.name);
        return {
          label: (
            <Text>
              <Text color={on ? "green" : "gray"}>{on ? "[x]" : "[ ]"}</Text>
              {` mcp ${m.name.padEnd(20)} ${m.harness.padEnd(7)} ${truncate(m.url ?? [m.command, ...(m.args ?? [])].join(" "), 50)}`}
            </Text>
          ),
          hint: "space to share this server with coding seats",
          space: () => update({ shareMcp: on ? [...shared].filter((x) => x !== m.name) : [...shared, m.name] }),
        };
      }),
      { label: <Text bold>Save</Text>, enter: () => persist(settings) },
      { label: "Back", enter: () => go("home") },
    ];
    if (!ctx.skills.length && !ctx.mcp.length) body = <Text dimColor>No skills or MCP servers found in ~/.claude, ~/.codex, ~/.gemini, ~/.hermes, or ~/.agents.</Text>;
  } else if (screen === "rooms") {
    title = "Past rooms";
    rows = [
      ...rooms.map((r): Row => ({
        label: r.kind === "managed"
          ? `${r.name.padEnd(12)} managed  ${ago(r.updated).padEnd(9)} ${r.seats.join(", ").padEnd(18)} ${humanBytes(r.bytes).padStart(8)}${r.archived ? " archived" : ""}  ${shortPath(r.cwd)}  #${r.id}`
          : `${r.name.padEnd(12)} shared   ${ago(r.updated).padEnd(9)} ${(r.live ? "live" : "closed").padEnd(18)} ${humanBytes(r.bytes).padStart(8)}  #${r.id}`,
        hint: r.last ? truncate(r.last, 90) : undefined,
        enter: () => {
          setPicked(r);
          go("room");
        },
      })),
      ...(ctx.prune && rooms.some((r) => r.kind === "managed" && r.cwd === ctx.cwd && (!r.archived || r.desks))
        ? [
            {
              label: "Archive every idle managed room here (transcripts gzipped, worktrees removed, branches kept)",
              enter: () =>
                void ctx.prune!().then(({ saved, rooms: n }) => {
                  refreshRooms();
                  setNote(`Archived ${n} room${n === 1 ? "" : "s"}; freed ${humanBytes(saved)}.`);
                }),
            } as Row,
          ]
        : []),
      { label: "Back", enter: () => go("home") },
    ];
    if (!rooms.length) body = <Text dimColor>{loadingRooms ? "Loading past rooms…" : "No rooms yet."}</Text>;
  } else if (screen === "room" && picked?.kind === "managed") {
    const managed = picked;
    const workspaces = [...new Set([ctx.cwd, managed.cwd])];
    title = `${managed.name} (managed room #${managed.id})`;
    body = (
      <Text dimColor>
        {`${managed.seats.join(", ") || "No native seats yet"} · last workspace ${shortPath(managed.cwd)} · started ${managed.started?.slice(0, 16).replace("T", " ") ?? "?"} · ${humanBytes(managed.bytes)}${managed.desks ? ` · ${managed.desks} desk worktrees on disk` : ""}`}
      </Text>
    );
    rows = [
      { label: "Read transcript", enter: () => (setScroll(Number.MAX_SAFE_INTEGER), setScreen("view")) },
      ...(managed.migrated ? [
        ...workspaces.map(cwd => ({
          label: `Resume hybrid in ${shortPath(cwd)}`,
          hint: "Joined participants can read the full conversation and address native seats.",
          enter: () => resumeManaged(managed, cwd, true),
        })),
        { label: "Attach or host without starting native seats", enter: () => finish({ action: "host", name: managed.name }) },
      ] : []),
      ...workspaces.map(cwd => ({
        label: managed.migrated ? `Resume without joins in ${shortPath(cwd)}` :
          cwd === ctx.cwd ? `Resume here in ${shortPath(cwd)}` : `Resume in last workspace ${shortPath(cwd)}`,
        enter: () => resumeManaged(managed, cwd),
      })),
      {
        label: managed.archived && !managed.desks ? "Archived" : "Archive: gzip the transcript, remove desk worktrees (branches stay)",
        enter: () =>
          void ctx.archive(managed).then(({ saved }) => {
            refreshRooms((fresh) => setPicked(fresh.find((r) => r.kind === "managed" && r.id === managed.id)));
            setNote(`Archived; freed ${humanBytes(saved)}. Resume unpacks it.`);
          }, (err: Error) => setNote(`Not archived: ${err.message}`)),
      },
      ...((managed.latestSeats ?? managed.seats).length ? [{
        label: `Save as team (${(managed.latestSeats ?? managed.seats).join(", ")})`,
        hint: "Uses the last workspace's native seats. Existing chats reconnect separately.",
        enter: () => saveAsTeam(() => ctx.teams.fromRoom(managed.id)),
      }] : []),
      { label: "Back", enter: () => go("rooms") },
    ];
  } else if (screen === "room" && picked?.kind === "hosted") {
    const hosted = picked;
    title = `${hosted.name} (shared room)`;
    body = (
      <Text dimColor>
        {`#${hosted.id} · hosted by ${hosted.human} · ${hosted.live ? "live" : "closed"} · ${humanBytes(hosted.bytes)}`}
      </Text>
    );
    rows = [
      { label: "Read transcript", enter: () => (setScroll(Number.MAX_SAFE_INTEGER), setScreen("view")) },
      {
        label: hosted.live ? "Open shared room (attach to live host)" : "Open shared room (rehost saved transcript)",
        enter: () => finish({ action: "host", name: hosted.name, live: hosted.live }),
      },
      { label: "Back", enter: () => go("rooms") },
    ];
  } else if (screen === "resumeSeats" && resumeDraft) {
    title = `Choose seats for ${picked?.name ?? "room"}`;
    body = <Text dimColor>{resumeDraft.missing.length
      ? `Unavailable in this project's roster: ${resumeDraft.missing.join(", ")}. Pick the seats to use here.`
      : "Choose native seats with space. Existing chats reconnect separately."}</Text>;
    rows = [
      ...resumeDraft.roster.map((seat): Row => ({
        label: `${resumeDraft.seats.includes(seat.name) ? "[x]" : "[ ]"} ${seat.name}`,
        hint: "space: select or remove",
        space: () => setResumeDraft((draft) => draft && ({
          ...draft,
          seats: draft.seats.includes(seat.name) ? draft.seats.filter((n) => n !== seat.name) : [...draft.seats, seat.name],
        })),
      })),
      {
        label: "Resume with selected seats",
        enter: () => resumeDraft.seats.length
          ? finish({ action: "resume", id: resumeDraft.id, cwd: resumeDraft.cwd, seats: resumeDraft.seats, hybrid: resumeDraft.hybrid })
          : setNote("Choose at least one available seat to resume this room."),
      },
      { label: "Back", enter: () => go("room") },
    ];
  }

  const viewLines = screen === "view" && picked ? ctx.transcript(picked) : [];
  const page = 20;
  const top = Math.max(0, Math.min(scroll, viewLines.length - page));

  useInput((input, k) => {
    if (browsing || pinSeat) return;
    if (editing) {
      if (k.escape) { setEditing(undefined); setNote(undefined); }
      return;
    }
    if (screen === "view") {
      if (k.escape || input === "q") setScreen("room");
      else if (k.upArrow) setScroll(top - 1);
      else if (k.downArrow) setScroll(top + 1);
      else if (k.pageUp || input === "b") setScroll(top - page);
      else if (k.pageDown || input === " ") setScroll(top + page);
      return;
    }
    if (k.upArrow) setCursor((c) => (c - 1 + rows.length) % rows.length);
    else if (k.downArrow) setCursor((c) => (c + 1) % rows.length);
    else if (k.return) rows[cursor]?.enter?.();
    else if (k.tab) rows[cursor]?.tab?.();
    else if (input.toLowerCase() === "s" && !k.ctrl && !k.meta) rows[cursor]?.skills?.();
    else if (input === " ") (rows[cursor]?.space ?? rows[cursor]?.enter)?.();
    else if (k.leftArrow) rows[cursor]?.cycle?.(-1);
    else if (k.rightArrow) rows[cursor]?.cycle?.(1);
    else if (k.escape && screen === "configure") backFromConfig();
    else if (k.escape) go(screen === "room" ? "rooms" : screen === "resumeSeats" ? "room" : screen === "teams" ? "start" : "home");
    else if (input === "q" && screen === "home") finish({ action: "quit" });
  });

  if (browsing) return <SkillPicker skills={ctx.skills} filter={{}} onClose={() => setBrowsing(false)} />;
  if (pinSeat) return <SkillPicker skills={ctx.skills} filter={{}} onClose={() => setPinSeat(undefined)} pins={{
    seat: pinSeat.name,
    values: defaultSkillPins(pinSeat, draft),
    change: values => {
      const skillPins = { ...draft.skillPins, [pinSeat.name]: values ?? [] };
      if (!values) delete skillPins[pinSeat.name];
      edit({ skillPins });
    },
  }} />;
  if (screen === "view" && picked) {
    return (
      <Box flexDirection="column">
        <Text bold>{`${picked.name}  ${top + 1}–${Math.min(top + page, viewLines.length)} of ${viewLines.length} lines`}</Text>
        {viewLines.slice(top, top + page).map((l, i) => (
          <Text key={i} dimColor={l.startsWith("  ")}>
            {l || " "}
          </Text>
        ))}
        <Text dimColor>↑↓ line · space/b page · esc back</Text>
      </Box>
    );
  }

  const hint = editing ? undefined : rows[cursor]?.hint;
  const reserved = 5 + Number(!!body) + Number(!!hint) + (note ? 2 : 0) + (editing ? 2 : 0);
  const count = Math.max(4, (stdout.rows || 30) - reserved);
  const first = Math.max(0, Math.min(cursor - Math.floor(count / 2), rows.length - count));
  return (
    <Box flexDirection="column">
      <Text bold color="cyan">
        {title}{rows.length > count ? `  ${cursor + 1}/${rows.length}` : ""}
      </Text>
      {body}
      <Box flexDirection="column" marginTop={1}>
        {rows.slice(first, first + count).map((r, i) => (
          <Text key={first + i} inverse={first + i === cursor && !editing}>
            {first + i === cursor ? "› " : "  "}
            {r.label}
          </Text>
        ))}
      </Box>
      {editing ? (
        <Box marginTop={1}>
          <Text>{`${editing.label}: `}</Text>
          <TextInput
            value={editing.value}
            mask={editing.mask ? "*" : undefined}
            onChange={(v) => setEditing({ ...editing, value: v })}
            onSubmit={(v) => {
              setEditing(undefined);
              editing.done(v);
            }}
          />
        </Box>
      ) : null}
      <Box marginTop={1} flexDirection="column">
        {hint ? <Text dimColor>{hint}</Text> : null}
        {note ? <Text color="green">{note}</Text> : null}
        <Text dimColor>{editing ? "enter saves · esc cancels" : `↑↓ move · enter pick · space toggle · ←→ change · esc back${screen === "home" ? " · q quit" : ""}`}</Text>
      </Box>
    </Box>
  );
}

function truncate(s: string, n: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n - 1) + "…" : one;
}

function shortPath(p: string): string {
  const home = process.env.HOME;
  return home && p.startsWith(home) ? "~" + p.slice(home.length) : p;
}

function ago(d: Date): string {
  const s = (Date.now() - d.getTime()) / 1000;
  if (s < 90) return "just now";
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400 * 2) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
