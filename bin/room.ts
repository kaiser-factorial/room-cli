#!/usr/bin/env node
/**
 * room: a terminal room for one human and several coding agents.
 *
 * `start` and `resume` open a room in a REPL; `acp` serves it to an editor;
 * `doctor`, `roster`, and `spike` check the seats.
 */
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { DraftPrompt } from "../src/ui/draft.js";
import { onHumanPost, pickerMembers } from "../src/ui/delivery.js";
import readline from "node:readline/promises";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { Command } from "commander";
import { applyRoomFile, ConfigError, loadRoomFile, loadRoster, pickSeats, profileOverrides, skillPinOverrides } from "../src/config.js";
import { defaultSkillPins } from "../src/skill-pins.js";
import { defaultProfile } from "../src/profiles.js";
import { applyTeam, listTeams, loadTeam, removeTeam, saveTeam, teamFromRoom, teamFromSetup, teamFromState } from "../src/teams.js";
import { runDoctor, type DoctorRow } from "../src/doctor.js";
import { EXIT } from "../src/exit-codes.js";
import { Room } from "../src/room.js";
import { AcpSeat } from "../src/seat/acp.js";
import type { PermissionRequestView, SeatConfig } from "../src/seat/types.js";
import { roleList, rolePrompt } from "../src/preamble.js";
import { serveAcp } from "../src/server/acp.js";
import { runTui, TuiUI } from "../src/ui/tui/run.js";
import { TuiStore } from "../src/ui/tui/store.js";
import { LineSource, ReplUI, runRepl, sanitizeForTerminal } from "../src/ui/repl.js";
import { TerminalNames } from "../src/ui/names.js";
import { render } from "ink";
import { createElement } from "react";
import { findMcpServers } from "../src/discover.js";
import { SkillLibrary } from "../src/skill-library.js";
import { archiveManagedRoom, humanBytes, listManagedSummaries, pruneManagedRooms, readManagedTranscript } from "../src/history.js";
import { createManagedRoom, freshManagedName, managedNameExists, readManagedRoom, resolveManagedRoom } from "../src/managed-store.js";
import { applySecrets, hasSettings, loadLastSetup, loadSecrets, loadSettings, saveLastSetup, saveOpenRouterKey, saveSettings, type Settings } from "../src/settings.js";
import { runAttachedHost, runHost } from "../src/hub/host.js";
import { checkHubBinding, listVerifiedHubs, migratedRoomId, probeHub, readHubFile, readHostedTranscript } from "../src/hub/hub.js";
import { migrateHosted } from "../src/hub/migration.js";
import { JoinServer, runJoinServer } from "../src/hub/join.js";
import { connections } from "../src/hub/client.js";
import { runParticipant } from "../src/hub/participant.js";
import type { WakeMode } from "../src/coordination/wake.js";
import { runLocalWake } from "../src/hub/local-wake.js";
import { runCompanion } from "../src/hub/companion.js";
import { runHook } from "../src/hub/hook.js";
import { setupAntigravity, setupClaude, setupGrok, setupMcpOnly } from "../src/hub/setup.js";
import { Menu, type MenuContext, type MenuResult, type PastRoomSummary } from "../src/ui/menu/menu.js";

applySecrets();
const program = new Command();
program
  .name("room")
  .description("One human, several coding agents, over the Agent Client Protocol")
  .version("0.0.1")
  .option("--roster <file>", "roster file (default: .room.toml, then ~/.config/room/roster.toml)");

program
  .command("roster")
  .description("Print the effective roster")
  .option("--json", "machine-readable output")
  .action((opts: { json?: boolean }) => {
    const roster = withConfig(() => loadRoster(program.opts().roster));
    if (opts.json) {
      console.log(JSON.stringify(roster, null, 2));
      return;
    }
    console.log(`# ${roster.source}`);
    for (const s of roster.seats) {
      console.log(`${s.name.padEnd(8)} ${s.adapter}  ${[s.command, ...(s.args ?? [])].join(" ")}`);
    }
  });

program
  .command("doctor [seats...]")
  .description("Start each seat, complete the ACP handshake, and report")
  .option("--json", "machine-readable output")
  .option("--deep", "also open a session and prove the permission round trip")
  .option("--timeout <seconds>", "handshake timeout", "90")
  .option("--turn-timeout <seconds>", "per-turn timeout in deep mode", "180")
  .option("--keep-scratch", "keep the scratch directories from deep mode")
  .action(
    async (
      names: string[],
      opts: { json?: boolean; deep?: boolean; timeout: string; turnTimeout: string; keepScratch?: boolean },
    ) => {
      const roster = withConfig(() => loadRoster(program.opts().roster));
      const seats = withConfig(() => pickSeats(roster, names));
      const report = await runDoctor(seats, {
        deep: Boolean(opts.deep),
        timeoutMs: Number(opts.timeout) * 1000,
        promptTimeoutMs: Number(opts.turnTimeout) * 1000,
        keepScratch: opts.keepScratch,
        log: opts.json ? undefined : (line) => console.error(line),
      });
      if (opts.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(renderRows(report.rows, Boolean(opts.deep)));
      }
      process.exitCode = report.code;
    },
  );

program
  .command("spike <seat> [prompt...]")
  .description("Open one seat, send one prompt, stream its events, answer permissions by hand")
  .option("--cwd <dir>", "session working directory", process.cwd())
  .action(async (name: string, words: string[], opts: { cwd: string }) => {
    const roster = withConfig(() => loadRoster(program.opts().roster));
    const [config] = withConfig(() => pickSeats(roster, [name]));
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    const seat = new AcpSeat(config, (req) => askHuman(rl, req));
    const prompt = words.length ? words.join(" ") : "Say hello and list the files in the current directory.";
    try {
      const info = await seat.start();
      console.error(`[${name}] ${info.agentName ?? "?"} ${info.agentVersion ?? ""} loadSession=${info.loadSession}`);
      const sid = await seat.newSession(opts.cwd);
      console.error(`[${name}] session ${sid} in ${opts.cwd}`);
      for await (const ev of seat.prompt(prompt)) {
        switch (ev.type) {
          case "text":
            process.stdout.write(ev.text);
            break;
          case "thought":
            break;
          case "tool_call":
            console.error(`\n[${name}] tool: ${ev.title} (${ev.kind ?? "?"}, ${ev.status ?? "?"})`);
            break;
          case "tool_update":
            if (ev.status) console.error(`[${name}] tool ${ev.id}: ${ev.status}`);
            break;
          case "stop":
            process.stdout.write("\n");
            console.error(`[${name}] stop: ${ev.stopReason}`);
            break;
          default:
            console.error(`[${name}] ${ev.update}`);
        }
      }
    } finally {
      rl.close();
      await seat.stop();
    }
  });

interface StartOptions {
  cwd: string;
  team?: string;
  hybrid?: boolean;
  hybridAs?: string;
  human?: string;
  roomFile?: string;
  git: boolean;
  desks: boolean;
  parallel?: boolean;
  auto?: boolean;
  tui?: boolean;
  role?: string[];
  profile?: string[];
  pinSkill?: string[];
  session?: string[];
  inPlace?: boolean;
  wake?: string;
  cap?: string;
  moderator?: string;
  landCheck?: string;
  turnTimeout: string;
}

function startupOptions(cmd: Command): Command {
  return cmd.option("--profile <[seat=]name>", "startup profile (coding, review, discussion). Repeat for overrides, e.g. --profile review --profile claude=coding",
    (value: string, prior: string[] = []) => [...prior, value])
    .option("--pin-skill <seat=selector>", "prefer a skill or topic, e.g. grok=topic:design or grok=pdf. Repeat to add, use grok= to clear",
    (value: string, prior: string[] = []) => [...prior, value]);
}

function roomOptions(cmd: Command): Command {
  return startupOptions(cmd)
    .option("--hybrid", "let room join and MCP participants read and post to this native conversation for this run")
    .option("--hybrid-as <name>", "enable hybrid access under a distinct join name")
    .option("--cwd <dir>", "working directory the seats share", process.cwd())
    .option("--human <name>", "your name in the transcript (default: yours from the menu, else Corina)")
    .option("--room-file <file>", "TOML with seats, profiles, modes, roles and policy")
    .option("--no-git", "do not branch or commit per turn")
    .option("--no-desks", "seats share one working directory instead of a worktree each")
    .option("--parallel", "start in parallel discussion mode")
    .option("--auto", "tool calls run without asking you, except deny and ask rules")
    .option("--wake <who>", "wake policy (all, last or addressed)")
    .option("--cap <n>", "seat-to-seat wakes per thread before the room pauses it (a number, or off)")
    .option("--moderator <who>", "who decides when a limit trips: auto (OpenRouter if OPENROUTER_API_KEY, else you), you, off, or an OpenRouter model id")
    .option("--land-check <command>", "a command that must pass in a seat's desk before its work lands, e.g. \"pnpm typecheck && pnpm test\"")
    .option("--tui", "full-screen terminal UI: live seat boxes, a status bar, and the input always open")
    .option("--role <seat=role...>", "give seats roles from the web app's presets, e.g. --role grok=critic claude=implementer")
    .option("--session <seat=id...>", "bring in a harness session made outside the room, e.g. --session claude=<session id> (a copy, unless --in-place)")
    .option("--in-place", "with --session: open the session itself rather than a copy (close it anywhere else first)")
    .option("--turn-timeout <seconds>", "per-turn timeout", "600");
}

/** `--session claude=<id>`: those seats open that harness session (a fork unless --in-place). */
function withSessions(seats: SeatConfig[], pairs: string[] | undefined, inPlace?: boolean): SeatConfig[] {
  if (!pairs?.length) return seats;
  const set = new Map<string, string>();
  for (const p of pairs) {
    const at = p.indexOf("=");
    const seat = p.slice(0, at);
    const id = p.slice(at + 1);
    if (at < 1 || !id) withConfig(() => { throw new ConfigError(`--session takes seat=id, e.g. claude=6f1c... (got "${p}")`); });
    if (!seats.some((s) => s.name === seat)) withConfig(() => { throw new ConfigError(`--session: no seat "${seat}" in this room`); });
    set.set(seat, id);
  }
  return seats.map((s) => (set.has(s.name) ? { ...s, session: set.get(s.name), fork: !inPlace } : s));
}

function wakeOpt(v: string | undefined): WakeMode | undefined {
  if (v === undefined || v === "last" || v === "all" || v === "addressed") return v;
  return withConfig(() => {
    throw new ConfigError(`--wake takes last, all or addressed (got "${v}")`);
  });
}

function capOpt(v: string | undefined): number | null | undefined {
  if (v === undefined) return undefined;
  if (v === "off") return null;
  if (/^\d+$/.test(v)) return Number(v);
  return withConfig(() => {
    throw new ConfigError(`--cap takes a number or off (got "${v}")`);
  });
}

/** `--role grok=critic`: the named seats' roles, over the roster's and the room file's. */
function withRoles(seats: SeatConfig[], roles: string[] | undefined): SeatConfig[] {
  const set = new Map<string, string | undefined>();
  for (const r of roles ?? []) {
    const [seat, role] = r.split("=");
    if (!seat || !role) withConfig(() => { throw new ConfigError(`--role takes seat=role, e.g. grok=critic (got "${r}")`); });
    if (!seats.some((s) => s.name === seat)) withConfig(() => { throw new ConfigError(`--role: no seat "${seat}" in this room`); });
    withConfig(() => {
      try {
        if (role !== "none") rolePrompt(role, seat);
      } catch (err) {
        throw new ConfigError(`--role: ${(err as Error).message}`);
      }
    });
    set.set(seat, role === "none" ? undefined : role);
  }
  return seats.map((s) => (set.has(s.name) ? { ...s, role: set.get(s.name) } : s));
}

/** Seats named on the command line, else the room file's, with the room file's overrides applied. */
function lineup(names: string[], roomFile: string | undefined, fallback: string[] = [], cwd = process.cwd()): SeatConfig[] {
  const roster = withConfig(() => loadRoster(program.opts().roster, cwd));
  const file = roomFile ? withConfig(() => loadRoomFile(roomFile)) : undefined;
  const saved = withConfig(() => loadSettings()).seats ?? [];
  const wanted = names.length ? names : file?.seats?.length ? file.seats : fallback.length ? fallback : saved;
  if (wanted.length === 0) {
    console.error(`room: name the seats to open, e.g. room start claude grok, or set defaults with: room menu (roster has: ${roster.seats.map((s) => s.name).join(", ")})`);
    process.exit(EXIT.CONFIG);
  }
  const seats = withConfig(() => pickSeats(roster, wanted));
  return file ? applyRoomFile(seats, file) : seats;
}

async function runRoom(name: string, lineupSeats: SeatConfig[], opts: StartOptions, setup?: Settings, managedId?: string): Promise<void> {
  const cwd = resolve(opts.cwd);
  const defaults = withConfig(() => loadSettings());
  const saved = setup ?? defaults;
  const file = opts.roomFile ? withConfig(() => loadRoomFile(opts.roomFile!)) : undefined;
  const profiles = withConfig(() => profileOverrides(lineupSeats, opts.profile, file));
  const seats = withSessions(withSeatDefaults(withRoles(withRoles(lineupSeats, settingRoles(lineupSeats, saved)), opts.role), saved), opts.session, opts.inPlace);
  const tui = opts.tui ?? saved.tui ?? false;
  const found = findMcpServers({ cwd });
  const base = {
    name,
    hybrid: opts.hybridAs ?? (opts.hybrid ? name : undefined),
    cwd,
    managed: managedId ? { id: managedId } : undefined,
    seats,
    personas: saved.personas,
    explicitRoles: [...(opts.role ?? []).map(r => r.split("=")[0]), ...Object.keys(file?.roles ?? {})],
    profileOverrides: profiles,
    skillPinOverrides: withConfig(() => skillPinOverrides(lineupSeats, opts.pinSkill, file)),
    human: opts.human ?? saved.human ?? "Corina",
    git: opts.git ? undefined : false,
    desks: opts.desks,
    auto: opts.auto,
    wake: wakeOpt(opts.wake) ?? saved.wake,
    // `--cap off` is null, a choice, not "unset": only a missing flag falls back to settings.
    cap: opts.cap !== undefined ? capOpt(opts.cap) : saved.cap === "off" ? null : saved.cap,
    mode: opts.parallel ? ("parallel" as const) : saved.mode,
    turnTimeoutMs: Number(opts.turnTimeout) * 1000,
    skillLibrary: await SkillLibrary.open({ cwd, enabled: saved.shareSkills !== false, categories: defaults.skillCategories }),
    shareMcp: found.filter((m) => saved.shareMcp?.includes(m.name)),
    claudeStartup: defaults.claudeStartup,
    deskLinks: saved.deskLinks,
    landCheck: opts.landCheck ?? file?.landCheck,
  };
  const moderator = opts.moderator ?? saved.moderator ?? "auto";
  const resumeHint = (room: Room) => {
    const flag = opts.hybridAs ? ` --hybrid-as ${opts.hybridAs}` : opts.hybrid ? " --hybrid" : "";
    console.log(`Resume with: room resume ${room.id}${flag}`);
  };
  const remember = (room: Room) => {
    // Defaults never overwrite saved room choices, but an explicit resume
    // flag should take effect before accepting the first message.
    if (opts.wake !== undefined && base.wake && base.wake !== room.state.wake) room.setWake(base.wake);
    saveLastSetup({
      ...saved,
      ...teamFromState(room.state),
      human: base.human,
      moderator,
      tui,
    });
  };
  if (tui) {
    const store = new TuiStore();
    const room = await Room.open({ ...base, ui: new TuiUI(store) });
    let started = false;
    withConfig(() => room.useModerator(moderator));
    store.status(`room "${name}" with ${seats.map((s) => s.name).join(", ")} in ${cwd}. /help for commands, Ctrl+C to cancel a round.`);
    for (const warning of base.skillLibrary.warnings) store.status(warning);
    store.status(`moderator: ${room.moderator?.label ?? "off"}; ${base.skillLibrary.active.length} skills shared`);
    const ready = room.start().then(() => {
      started = true;
      remember(room);
    });
    try {
      await runTui(room, store, ready);
    } finally {
      await ready.catch(() => undefined);
      await room.stop();
      if (started) resumeHint(room);
    }
    return;
  }
  const draft: DraftPrompt = new DraftPrompt("native", new TerminalNames(), () => pickerMembers(room.pickerRoster(), seats));
  const { rl } = draft;
  const lines = new LineSource(rl, process.stdout, draft);
  const ui = new ReplUI(lines);
  const room = await Room.open({ ...base, ui });
  let started = false;
  withConfig(() => room.useModerator(moderator));
  for (const warning of base.skillLibrary.warnings) ui.status(warning);
  ui.status(`moderator: ${room.moderator?.label ?? "off"}; ${base.skillLibrary.active.length} skills shared`);
  ui.status(`starting ${seats.map((s) => s.name).join(", ")} in ${cwd}`);
  try {
    await room.start();
    started = true;
    remember(room);
    const unsubscribe = onHumanPost(room.transcript, post => draft.posted(post));
    try { await runRepl(room, lines, ui); }
    finally { unsubscribe(); }
  } finally {
    rl.close();
    await room.stop();
    if (started) resumeHint(room);
  }
}

/** Your saved roles as `seat=role` flags, under anything given on the command line. */
function settingRoles(seats: SeatConfig[], saved: Settings): string[] {
  return Object.entries(saved.roles ?? {})
    .filter(([seat]) => seats.some((s) => s.name === seat))
    .map(([seat, role]) => `${seat}=${role}`);
}

/** Apply local defaults without mutating the roster. */
function withSeatDefaults(seats: SeatConfig[], saved: Settings): SeatConfig[] {
  return seats.map(seat => ({ ...seat, profile: defaultProfile(seat, saved), skillPins: defaultSkillPins(seat, saved) }));
}

/** A team supplies the lineup and seat preferences only. Keep host settings
 * and sharing decisions local, and resolve executables in the target roster. */
function launchTeam(names: string[], opts: Pick<StartOptions, "team" | "roomFile">): Settings | undefined {
  if (opts.team === undefined) return;
  if (names.length || opts.roomFile) throw new ConfigError("Choose --team, or a lineup with seat names / --room-file.");
  return applyTeam(loadSettings(), loadTeam(opts.team));
}

/** Resume the same conversation in the chosen project, with that project's roster. */
async function runSavedRoom(ref: string, names: string[], opts: StartOptions): Promise<void> {
  const cwd = realpathSync(resolve(opts.cwd));
  const saved = resolveManagedRoom(ref);
  if (!saved) throw new ConfigError(`no saved room "${ref}" in global history`);
  const episode = saved.episodes.find((e) => e.cwd === cwd) ?? saved.episodes.find((e) => e.id === saved.activeEpisodeId);
  const previousSeats = episode ? Room.savedSeats(episode.cwd, saved.name, episode.stateDir) : [];
  if (saved.hosted) {
    opts.human ??= saved.hosted.human;
    if (!names.length && !previousSeats.length && !opts.roomFile)
      throw new ConfigError(`Choose native seats for the first launch, e.g. room resume ${saved.id} claude --hybrid. For participants only, use room host ${saved.name}.`);
  }
  await runRoom(saved.name, lineup(names, opts.roomFile, previousSeats, cwd), opts, undefined, saved.id);
}

function hostName(name: string): string {
  const id = migratedRoomId(name);
  const human = id ? readManagedRoom(id)?.hosted?.human : undefined;
  return human ?? withConfig(() => loadSettings()).human ?? "Corina";
}

async function runMenu(): Promise<void> {
  const cwd = realpathSync(process.cwd());
  const roster = withConfig(() => loadRoster(program.opts().roster));
  let result = { action: "quit" } as MenuResult;
  const pastRooms = async (): Promise<PastRoomSummary[]> => [
    ...listManagedSummaries().map((r) => {
      const record = readManagedRoom(r.id);
      const here = record?.episodes.find((episode) => episode.cwd === cwd);
      const projectSeats = here ? Room.savedSeats(here.cwd, record!.name, here.stateDir) : [];
      return { ...r, latestSeats: r.seats, seats: projectSeats.length ? projectSeats : r.seats, migrated: !!record?.hosted, kind: "managed" as const };
    }),
    ...(await listVerifiedHubs()).map((h) => ({
      kind: "hosted" as const,
      id: h.name,
      name: h.name,
      human: h.human ?? "Corina",
      updated: h.updated,
      bytes: h.bytes,
      live: h.live,
      last: h.last,
    })),
  ].sort((a, b) => b.updated.getTime() - a.updated.getTime());
  const settings = withConfig(() => loadSettings());
  const ctx: MenuContext = {
    roster: roster.seats,
    rosterFor: (target) => loadRoster(program.opts().roster, target).seats,
    roles: roleList(),
    settings,
    lastSetup: withConfig(() => loadLastSetup()),
    teams: { list: listTeams, load: loadTeam, save: saveTeam, fromRoom: teamFromRoom },
    firstRun: !hasSettings(),
    openrouterKey: process.env.OPENROUTER_API_KEY || loadSecrets().openrouterApiKey,
    skills: (await SkillLibrary.open({ cwd, categories: settings.skillCategories })).active,
    mcp: findMcpServers({ cwd }),
    rooms: pastRooms,
    transcript: (room) => room.kind === "managed"
      ? readManagedTranscript(room.id).flatMap((e) => e.kind === "message" ? [`#${e.id} [${sanitizeForTerminal(e.from)}]`, ...sanitizeForTerminal(e.text).split("\n"), ""] : [`#${e.id} ${sanitizeForTerminal(e.text)}`, ""])
      : readHostedTranscript(room.name).flatMap((m) => [`#${m.id} [${sanitizeForTerminal(m.from)}] ${m.at}`, ...sanitizeForTerminal(m.text).split("\n"), ""]),
    archive: (room) => archiveManagedRoom(room.id),
    prune: async () => {
      const done = (await pruneManagedRooms(cwd)).filter((r) => !r.skipped);
      return { saved: done.reduce((n, r) => n + r.saved, 0), rooms: done.length };
    },
    save: (s) => void saveSettings(s),
    saveKey: (k) => {
      saveOpenRouterKey(k);
      if (k) process.env.OPENROUTER_API_KEY = k;
      else delete process.env.OPENROUTER_API_KEY;
    },
    cwd,
  };
  const app = render(createElement(Menu, { ctx, onDone: (r: MenuResult) => (result = r) }));
  await app.waitUntilExit();
  const defaults: StartOptions = { cwd, git: true, desks: true, turnTimeout: "600", tui: loadSettings().tui ?? true };
  if (result.action === "start") {
    const setup = result.settings;
    const seats = lineup([], undefined, setup.seats ?? []);
    const name = freshManagedName(cwd);
    const saved = createManagedRoom(cwd, name);
    await runRoom(name, seats, { ...defaults, tui: setup.tui ?? true }, setup, saved.id);
  } else if (result.action === "resume") {
    await runSavedRoom(result.id, result.seats ?? [], { ...defaults, cwd: result.cwd, hybrid: result.hybrid });
  } else if (result.action === "host") {
    const name = result.name;
    const human = hostName(name);
    const live = readHubFile(name);
    if (live && await probeHub(live)) await runAttachedHost(name, human);
    else await runHost(name, human);
  }
}

program
  .command("migrate-hosted <name>")
  .description("Preview or apply an offline hosted-to-hybrid migration, retaining the original join name")
  .option("--cwd <dir>", "initial project for native seats", process.cwd())
  .option("--human <name>", "host name for a legacy room without a saved human")
  .option("--apply", "back up the source and switch to the verified managed transcript")
  .option("--dry-run", "preview only (the default)")
  .option("--json", "emit a machine-readable report without chat contents")
  .action(async (name: string, opts: { cwd: string; human?: string; apply?: boolean; dryRun?: boolean; json?: boolean }) => {
    try {
      if (opts.apply && opts.dryRun) throw new Error("Choose --dry-run or --apply");
      const result = await migrateHosted(name, opts);
      if (opts.json) return console.log(JSON.stringify(result));
      console.log(sanitizeForTerminal(`${result.name} · ${result.state} · ${result.entries} original entries · ${result.cwd}`));
      if ("seats" in result) console.log(`${result.seats} saved participants · ${result.pins} pins · ${result.replies} replies · ${result.actions} coordination entries · ${result.withoutAuthorId} posts without stable author IDs`);
      if (result.state === "preview") return console.log("No changes. Repeat with --apply to migrate this closed room.");
      console.log(sanitizeForTerminal(`Backup at ${result.backup}\nFrom the project directory, run room resume ${result.id} claude --hybrid --wake addressed, or room host ${name} for participants only.`));
    } catch (error) {
      console.error("room: " + sanitizeForTerminal((error as Error).message));
      process.exitCode = EXIT.CONFIG;
    }
  });

program
  .command("host <name>")
  .description("Host a room that sessions already running elsewhere (Claude Code, Grok) join through `room mcp`")
  .option("--human <name>", "your name in the room (default: the menu's, else Corina)")
  .option("--topic <text>", "describe what the room is for (shown when sessions join)")
  .action(async (name: string, opts: { human?: string; topic?: string }) => {
    await runHost(name, opts.human ?? hostName(name), { topic: opts.topic });
  });

program
  .command("attach <name>")
  .description("Open a second terminal on a running hosted room without restarting it")
  .action(async (name: string) => {
    await runAttachedHost(name, hostName(name));
  });

program
  .command("rooms")
  .description("List live hosted rooms on this machine")
  .action(async () => { console.log(new TerminalNames().display(await new JoinServer().call("rooms", {}))); });

program
  .command("join [room]")
  .description("Join a hosted room as a participant with the same operations as room mcp")
  .option("--as <name>", "participant name", "terminal")
  .option("--role <text>", "short public role shown in the roster")
  .option("--chat-id <id>", "originating harness chat identifier for local reconnects")
  .option("--companion-profile <key>", "room-scoped Windows companion profile for an SSH participant")
  .option("--harness <name>", "local wake adapter (codex, use Room MCP for Claude channels)")
  .option("--wake <mode>", "off (default), addressed, or external to pair a separate local Codex listener")
  .option("--wake-from <names>", "only accept wakes from these connected names, comma separated, or host")
  .option("--seat <label>", "persistent local seat label, including parallel seats in one chat")
  .option("--takeover", "retire a previous active connection of this local seat")
  .option("--history <count>", "recent posts on first join (0–50)", Number)
  .action((room: string | undefined, opts: Parameters<typeof runParticipant>[2] & { as: string }) => runParticipant(room, opts.as, opts));

program
  .command("wake-local <room>")
  .description("Listen for directed wakes for an existing --wake external participant on this machine")
  .requiredOption("--as <name>", "exact name of the connected participant")
  .requiredOption("--chat-id <id>", "exact local Codex thread UUID, also required on the participant")
  .action((room: string, opts: { as: string; chatId: string }) => runLocalWake(room, opts));

program
  .command("companion")
  .description("Connect a local Codex conversation to a hosted Room over SSH")
  .allowUnknownOption()
  .allowExcessArguments()
  .helpOption(false)
  .action((_opts, command: Command) => runCompanion(command.args));

program
  .command("connections [room]")
  .description("Show private local participant connection history and recorded chat IDs")
  .action((room?: string) => { console.log(sanitizeForTerminal(connections(room))); });

program
  .command("mcp")
  .description("The MCP server a harness registers to join hosted rooms (stdio); `room setup claude` registers it")
  .option("--wake-adapter <name>", "enable a local adapter (codex or claude) for opt-in wake subscriptions")
  .option("--wake-from <names>", "restrict wake senders to host or a comma-separated list of connected names")
  .action(opts => runJoinServer(opts));

program
  .command("hook <event>")
  .description("Claude Code hook: a quiet note when a hosted room has something new (post-tool, prompt, stop)")
  .action((event: string) => runHook(event));

program
  .command("setup <harness>")
  .description("Register `room mcp` with a harness (claude, grok, antigravity also get the ping hooks; codex, hermes, pool the server only)")
  .option("--dry-run", "say what would change, change nothing")
  .action(async (harness: string, opts: { dryRun?: boolean }) => {
    if (harness === "claude") return setupClaude({ dryRun: opts.dryRun });
    if (harness === "grok") return setupGrok({ dryRun: opts.dryRun });
    if (harness === "antigravity" || harness === "agy") return setupAntigravity({ dryRun: opts.dryRun });
    if (["codex", "hermes", "pool"].includes(harness)) return setupMcpOnly(harness, { dryRun: opts.dryRun });
    throw new ConfigError(`setup knows claude, grok, antigravity, codex, hermes, and pool; for another harness, register this stdio MCP server by hand: room mcp`);
  });

program
  .command("prune [rooms...]")
  .description("Archive idle rooms here: gzip transcripts, remove their worktrees (seats' uncommitted work is committed first)")
  .option("--branches", "also delete branches whose work is already merged (desks into their trunk, a trunk into your branch)")
  .option("--dry-run", "say what would happen, change nothing")
  .action(async (names: string[], opts: { branches?: boolean; dryRun?: boolean }) => {
    const reports = await pruneManagedRooms(process.cwd(), { names, branches: opts.branches, dryRun: opts.dryRun });
    if (!reports.length) return console.log("no managed rooms have worked in this directory");
    let total = 0;
    for (const r of reports) {
      total += r.saved;
      if (r.skipped) {
        console.log(`${r.room}: skipped, ${r.skipped}`);
        continue;
      }
      const parts = [opts.dryRun ? "would archive" : `archived, freed ${humanBytes(r.saved)}`];
      if (r.deleted.length) parts.push(`${opts.dryRun ? "would delete" : "deleted"} ${r.deleted.join(", ")}`);
      if (r.kept.length) parts.push(`kept ${r.kept.join("; ")}`);
      console.log(`${r.room}: ${parts.join("; ")}`);
    }
    if (!opts.dryRun) console.log(`freed ${humanBytes(total)} in all; room resume <name> brings a room back`);
    if (!opts.branches) console.log("(branches kept; --branches deletes the ones already merged)");
  });

program
  .command("menu", { isDefault: true })
  .description("The menu: start a room with your defaults, past rooms, defaults, moderator, skills and MCP (also: room with no command)")
  .action(runMenu);

const teams = program.command("team").description("Manage reusable native lineups for fresh rooms");
teams.command("list").description("List saved teams").action(() => {
  const names = listTeams();
  if (!names.length) return console.log("No teams yet. Use /team save <name> in a room or room team save <name> --from <room-id>.");
  for (const name of names) {
    try { console.log(`${name}  ${loadTeam(name).seats.join(", ")}`); }
    catch { console.log(`${name}  (unreadable, check room team show ${name})`); }
  }
});
teams.command("show <name>").description("Inspect a team without starting any seats")
  .action((name: string) => {
    const t = withConfig(() => loadTeam(name));
    console.log(`${name} · ${t.mode} · wake ${t.wake} · cap ${t.cap}`);
    for (const n of t.seats) {
      console.log(`  ${n} · role ${t.roles[n]} · ${t.profiles[n]} · pins ${t.skillPins[n].join(", ") || "none"}`);
      if (t.personas[n]) console.log(`    ${sanitizeForTerminal(t.personas[n])}`);
    }
  });
teams.command("save <name>").description("Save the most recent native setup from a managed room or last launch")
  .option("--from <id>", "capture a managed room by ID or unique name")
  .option("--last", "use the last launch setup")
  .option("--replace", "overwrite an existing team with this name")
  .action((name: string, opts: { from?: string; last?: boolean; replace?: boolean }) => withConfig(() => {
    if (!!opts.from === !!opts.last) throw new ConfigError("Choose --from <room-id> or --last.");
    const last = opts.last ? loadLastSetup() : undefined;
    if (opts.last && !last?.seats?.length) throw new ConfigError("No last setup saved. Start a room or use --from <room-id>.");
    const source = opts.from ? teamFromRoom(opts.from) : { team: teamFromSetup(last!) };
    saveTeam(name, source.team, opts.replace);
    if (source.warning) console.error(source.warning);
    console.log(`Saved native team ${name} (${source.team.seats.join(", ")}). Start fresh with room start --team ${name}`);
  }));
teams.command("remove <name>").description("Remove only the named team, keeping all rooms")
  .action((name: string) => withConfig(() => {
    removeTeam(name);
    console.log(`Removed team ${name}.`);
  }));

roomOptions(
  program
    .command("start [seats...]")
    .option("--team <name>", "open a fresh room with a saved team")
    .description("Open a room with the named seats (nothing joins by default) and talk in a REPL")
    .option("--name <name>", "room display name (default: main, or main-2, main-3, ... if taken here); history lives in the global Room config"),
).action(async (names: string[], opts: StartOptions & { name?: string }) => {
  const cwd = resolve(opts.cwd);
  if (opts.name && managedNameExists(cwd, opts.name)) {
    console.error(`room: a room named "${opts.name}" exists here; find its ID with room → Past rooms`);
    process.exit(EXIT.CONFIG);
  }
  const name = opts.name ?? freshManagedName(cwd);
  const setup = withConfig(() => launchTeam(names, opts));
  const seats = lineup(names, opts.roomFile, setup?.seats, cwd);
  withConfig(() => profileOverrides(seats, opts.profile));
  withConfig(() => skillPinOverrides(seats, opts.pinSkill));
  if (opts.hybrid || opts.hybridAs !== undefined) checkHubBinding(opts.hybridAs ?? name, null);
  const saved = createManagedRoom(cwd, name);
  if (!opts.name && name !== "main") console.error(`room: opening a new room, "${name}" (room resume <id> continues an old one)`);
  await runRoom(name, seats, opts, setup, saved.id);
});

roomOptions(
  program
    .command("resume <id> [seats...]")
    .description("Continue a saved conversation in the current project (or --cwd); reattach this project's sessions when available"),
).action(async (ref: string, names: string[], opts: StartOptions) => runSavedRoom(ref, names, opts));

startupOptions(program.command("acp [seats...]"))
  .option("--team <name>", "use a saved team for editor rooms")
  .description("Serve the room as an ACP agent on stdio, for an editor (Zed, VS Code); each editor session is a room")
  .option("--human <name>", "your name in the transcript (default: the menu's, else Corina)")
  .option("--room-file <file>", "TOML with seats, profiles, modes, roles and policy")
  .option("--no-git", "do not branch or commit per turn")
  .option("--no-desks", "seats share one working directory instead of a worktree each")
  .option("--parallel", "new rooms start in parallel discussion mode")
  .option("--auto", "new rooms start in auto mode: tool calls run without asking, except deny and ask rules")
  .option("--wake <who>", "wake policy in new rooms (all, last or addressed)")
  .option("--cap <n>", "seat-to-seat wakes per thread in new rooms (a number, or off)")
  .option("--turn-timeout <seconds>", "per-turn timeout", "600")
  .action(async (names: string[], opts: Omit<StartOptions, "cwd">) => {
    // stdout is the wire; anything else printed there corrupts it.
    console.log = console.info = console.debug = console.warn = (...a: unknown[]) => console.error(...a);
    const saved = withConfig(() => launchTeam(names, opts) ?? loadSettings());
    const seats = lineup(names, opts.roomFile, saved.seats);
    const stream = acp.ndJsonStream(
      Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
      Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
    );
    const seatsFor = (cwd: string) => {
      const selected = lineup(names, opts.roomFile, saved.seats, cwd);
      return withSeatDefaults(withRoles(selected, settingRoles(selected, saved)), saved);
    };
    const file = opts.roomFile ? withConfig(() => loadRoomFile(opts.roomFile!)) : undefined;
    const server = serveAcp(stream, {
      seats: seatsFor(process.cwd()),
      personas: saved.personas,
      explicitRoles: Object.keys(file?.roles ?? {}),
      profileOverrides: withConfig(() => profileOverrides(seats, opts.profile, file)),
      skillPinOverrides: withConfig(() => skillPinOverrides(seats, opts.pinSkill, file)),
      resolveSeats: seatsFor,
      human: opts.human ?? saved.human ?? "Corina",
      skillLibrary: await SkillLibrary.open({ enabled: saved.shareSkills !== false, categories: saved.skillCategories }),
      shareMcp: findMcpServers().filter((m) => saved.shareMcp?.includes(m.name)),
      claudeStartup: saved.claudeStartup,
      resolveShareMcp: (cwd) => findMcpServers({ cwd }).filter((m) => saved.shareMcp?.includes(m.name)),
      git: opts.git ? undefined : false,
      desks: opts.desks,
      auto: opts.auto,
      wake: wakeOpt(opts.wake) ?? saved.wake,
      cap: opts.cap !== undefined ? capOpt(opts.cap) : saved.cap === "off" ? null : saved.cap,
      mode: opts.parallel ? "parallel" : saved.mode,
      turnTimeoutMs: Number(opts.turnTimeout) * 1000,
      log: (line) => console.error(`room: ${line}`),
    });
    console.error(`room: serving ACP with seats ${seats.map((s) => s.name).join(", ")}`);
    const shutdown = () => void server.stop().finally(() => process.exit(0));
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
    void server.connection.closed.then(() => server.stop()).finally(() => process.exit(0));
  });

async function askHuman(rl: readline.Interface, req: PermissionRequestView): Promise<string | "cancel"> {
  console.error(`\n[${req.seat}] wants: ${req.title} (${req.kind ?? "tool"})`);
  req.options.forEach((o, i) => console.error(`  ${i + 1}. ${o.name} [${o.kind}]`));
  for (;;) {
    const a = (await rl.question("  choose (number, or c to cancel): ")).trim();
    if (a === "c") return "cancel";
    const i = Number(a) - 1;
    if (Number.isInteger(i) && req.options[i]) return req.options[i].optionId;
  }
}

function renderRows(rows: DoctorRow[], deep: boolean): string {
  const head = ["seat", "start", "agent", "load", "auth", ...(deep ? ["perms", "asked", "allow→file", "deny→file"] : []), "ms", "note"];
  const body = rows.map((r) => [
    r.seat,
    r.started ? "ok" : "FAIL",
    r.agent ? `${r.agent}${r.version ? " " + r.version : ""}` : "-",
    r.loadSession === undefined ? "-" : r.loadSession ? "yes" : "no",
    r.auth,
    ...(deep
      ? [
          r.deep?.forwarding ?? "-",
          r.deep?.allow ? String(r.deep.allow.askedFor.length) : "-",
          r.deep?.allow ? (r.deep.allow.created ? "yes" : "no") : "-",
          r.deep?.deny ? (r.deep.deny.created ? "yes" : "no") : "-",
        ]
      : []),
    String(r.ms),
    r.hint ?? r.error ?? r.deep?.allow?.error ?? r.deep?.deny?.error ?? "",
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((b) => b[i].length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i])).join("  ").trimEnd();
  return [line(head), line(widths.map((w) => "-".repeat(w))), ...body.map(line)].join("\n");
}

function withConfig<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`room: ${err.message}`);
      process.exit(EXIT.CONFIG);
    }
    throw err;
  }
}

program.parseAsync(process.argv).catch((err) => {
  console.error(`room: ${(err as Error).stack ?? err}`);
  process.exit(EXIT.PROTOCOL);
});
