/**
 * The Room: seats, transcript, scheduler, policy, and git, wired together.
 * The UI is injected so the REPL, tests, and a later TUI share this code.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { ConfigError, parseSkillPins, validateSeatName } from "./config.js";
import { resolveSkillPins, type SkillPins } from "./skill-pins.js";
import {
  midMerge,
  runCheck,
  commitsAhead,
  commitTurn,
  currentBranch,
  diffText,
  dirtyFiles,
  ensureRoomBranch,
  ensureWorktree,
  fastForward,
  headSha,
  headSubject,
  isAncestor,
  isRepo,
  linkIgnored,
  MidMergeError,
  logRange,
  mergeRef,
  revParse,
  topLevel,
} from "./git.js";
import { actionMessage, directDelivery, HOST, rosterLine, statusText, type Person, type SharedMessage } from "./coordination/model.js";
import { annotated, continuation, historyPage, receipt, render, type HistoryOptions } from "./coordination/history.js";
import { managedRosterEntry, managedSeat, pendingFor, pinDetails, reminders, sharedEntries, sharedEntry } from "./coordination/managed.js";
import { addressedWake, checkIn, directedPlan, replyAudience, untaggedAudience, type WakeMode } from "./coordination/wake.js";
import { buildStamp } from "./build-info.js";
import { finalActions } from "./coordination/commands.js";
import { assertManagedWorktreePath, assertManagedWorktreeRoot } from "./managed-worktrees.js";
import { emptyPolicy, makeDecider, type Action, type HumanChoice, type Policy, type SeatPolicy } from "./permissions.js";
import { BACKGROUND, buildPreamble, LAND, PASS, roleList, rolePrompt } from "./preamble.js";
import { humanTags, parseAddress } from "./scheduler.js";
import { describeError, withTimeout } from "./seat/acp.js";
import { createSeat } from "./seat/index.js";
import { managedServer, managedStartup } from "./seat/startup.js";
import { CLAUDE_ACP, type ClaudeStartup } from "./seat/claude-startup.js";
import { PROFILES, type StartupProfile } from "./profiles.js";
import { pickAskMode } from "./seat/modes.js";
import type { PermissionDecider, PermissionRequestView, Seat, SeatConfig, SeatEvent } from "./seat/types.js";
import { historyExcerpt, neutralizeLabels, renderDelta, Transcript, type Entry } from "./transcript.js";
import { Activity } from "./activity.js";
import { replyId, resolveReply, type WakeEvent } from "@kaiser-factorial/room-protocol";
import { RoomMcp, type RoomTools } from "./server/mcp.js";
import { Hub, checkHubBinding } from "./hub/hub.js";
import { processStart, recordRoom } from "./history.js";
import { describeSkills, resolveTopicSkill, topicOf, topicSummary } from "./skill-tree.js";
import { readSkillBody } from "./skills.js";
import { harnessOf, readSkill, searchSkills, type McpServerEntry, type Skill } from "./discover.js";
import { SkillLibrary } from "./skill-library.js";
import { moderatorFor, type LimitCase, type Moderator, type Verdict } from "./moderator.js";
import { managedRoomDir, prepareManagedEpisode, type ManagedLease } from "./managed-store.js";

export interface RoomUI {
  seatEvent(seat: string, ev: SeatEvent): void;
  /** A background turn's events, live. Without it they go to `seatEvent`. */
  backgroundEvent?(seat: string, ev: SeatEvent): void;
  /** A turn answering alongside another one, so the two do not split each other. Without it: `seatEvent`. */
  sideEvent?(seat: string, ev: SeatEvent): void;
  /** A turn answered alongside others is over, stopped or not: nothing of it may stay held. */
  sideEnd?(seat: string): void;
  askHuman(req: PermissionRequestView): Promise<HumanChoice>;
  status(line: string): void;
  /** A completed pass, displayed as room activity rather than seat reply text. */
  pass?(seat: string): void;
  /** A seat posted mid-turn with the room's `post` tool. Without it: `status`. */
  posted?(seat: string, text: string): void;
  /** A limit tripped and the moderator is the human: let it through? Without it, it holds. */
  askLimit?(question: string): Promise<boolean>;
}

export type RoomMode = "sequential" | "parallel";

export interface RoomOptions {
  name: string;
  /** Local join name, explicitly enabled per run. Never stored in defaults. */
  hybrid?: string;
  cwd: string;
  seats: SeatConfig[];
  /** Explicit per-launch choices (CLI or room file), including on resume. */
  profileOverrides?: Record<string, StartupProfile>;
  skillPinOverrides?: SkillPins;
  /** Only the user's extra persona text, separate from the roster's prompts. */
  personas?: Record<string, string>;
  explicitRoles?: string[];
  human: string;
  ui: RoomUI;
  /** Where the transcript and state live. Default: `<cwd>/.room/<name>`. */
  stateDir?: string;
  /** Global managed conversation. Omit for the legacy local storage contract. */
  managed?: { id: string };
  turnTimeoutMs?: number;
  /** Background turns are long by design. Default: an hour. */
  backgroundTimeoutMs?: number;
  /** Commit after edit turns on a `room/<name>` branch. Default: true when cwd is a repo. */
  git?: boolean;
  /**
   * Give each seat its own desk: a git worktree on `desk/<room>/<seat>`,
   * merged into the room's branch after each turn. Default: on with git.
   */
  desks?: boolean;
  /** Initial mode for a new room. A resumed room keeps its saved mode. */
  mode?: RoomMode;
  /** Start in auto mode: tool calls no rule matches run without asking. A resumed room keeps its setting. */
  auto?: boolean;
  /** Native wake policy for a new room. Defaults to all. */
  wake?: WakeMode;
  /** Seat-to-seat wakes per thread for a new room; null for no limit. */
  cap?: number | null;
  /** Posts a seat may make with the `post` tool in one turn. Default 3. */
  postLimit?: number;
  /** Least time between two posts from one seat, in ms. Default 5000. */
  postGapMs?: number;
  /** Decides when a limit trips (cap, echo, post limit). Without one, limits just hold. */
  moderator?: Moderator;
  /** Skills found in the harnesses' configs, offered to every seat through the `skills` tool. */
  skills?: Skill[];
  skillLibrary?: SkillLibrary;
  /** Extra MCP servers to share with coding seats, skipping servers they already load. */
  shareMcp?: McpServerEntry[];
  claudeStartup?: ClaudeStartup;
  /** Ignored paths a desk links from the main checkout (globs by name). Default: DEFAULT_DESK_LINKS; [] for none. */
  deskLinks?: string[];
  /** For a new room: the landing check (see RoomState.landCheck). */
  landCheck?: string;
  /** Serve the room's MCP tools (inbox, post, status, show, diff) to seats that take them. Default: true. */
  tools?: boolean;
  /** Seat factory, for tests. */
  makeSeat?: (config: SeatConfig, decide: PermissionDecider, notice: (text: string) => void) => Seat;
}

export interface RoomState {
  name: string;
  started: string;
  branch?: string;
  mode: RoomMode;
  /** Auto mode: tool calls no rule matches run without asking the human. */
  auto?: boolean;
  /** A shell command that must pass in a seat's desk before its work lands (typecheck, tests). */
  landCheck?: string | null;
  /** Saved native wake policy. The pause and queued turns are process-local. */
  wake?: WakeMode;
  /** Seat-to-seat wakes per thread; null for no limit. Default MAX_HANDOFFS. */
  cap?: number | null;
  /** Roles set with `/role`, over the roster's. `null`: no role. */
  roles?: Record<string, string | null>;
  /** Per-seat startup choices before /role changes. No roster prompt or promptFile. */
  startup?: Record<string, { role?: string; persona?: string }>;
  profiles?: Record<string, StartupProfile>;
  skillPins?: SkillPins;
  /** The lineup, in roster order, as last opened. `room resume` reopens it. */
  seats?: string[];
  cursors: Record<string, number>;
  sessions: Record<string, string>;
  /** Each seat's desk, when the room has them. */
  desks?: Record<string, { path: string; branch: string }>;
  /**
   * With desks: the branch your checkout was on when the room opened (and its
   * sha then), brought into the trunk as it moves; \`seen\` is its tip the room
   * last looked at. The trunk has its own worktree; your checkout stays yours.
   */
  base?: { branch?: string; sha: string; seen?: string; conflict?: string };
  /** A hash of the instructions each seat was last given, so a resumed seat is told when they change. */
  preambles?: Record<string, string>;
  modes: Record<string, string>;
  policy: Policy;
  /** Internal native context identity for each seat, separate from its display name. */
  contextIds?: Record<string, string>;
}

/** Errors that retrying cannot fix before something outside the room changes. */
const BENCH_NOW = /rate.?limit|session limit|usage limit|quota|auth(entication)? required|log ?in/i;
const PASS_REPLY = /^\[pass\]$/i;

/** The task in a reply whose first or last line is `[background] <task>`, else undefined. */
export function backgroundTask(text: string): string | undefined {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  for (const l of [lines.at(-1), lines[0]]) {
    if (l?.startsWith(BACKGROUND)) return l.slice(BACKGROUND.length).trim();
  }
  return undefined;
}

/** A reply whose first or last line is `[land]`. */
export function wantsLand(text: string): boolean {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.length > 0 && (lines[0] === LAND || lines[lines.length - 1] === LAND);
}

/** `a.py, b.py` for a commit note; the first few files, then a count. */
function fileList(files: string[], max = 5): string {
  return files.length <= max ? files.join(", ") : `${files.slice(0, max).join(", ")} and ${files.length - max} more`;
}

/** One conversation: the seats queued to answer, in order, and who is answering now. */
interface Thread {
  id: number;
  /** Human entry that started this thread, if any. */
  requestId?: number;
  queue: string[];
  /** Directed work backing a queued turn. Explicit rounds have no events. */
  triggers: Map<string, WakeEvent[]>;
  answering: Set<string>;
  /** Seat-to-seat wakes so far, against the cap. */
  wakes: number;
  /** Seats tagged past the cap or paused as a volley; `/cap +n` lets them go on. */
  held: string[];
  hops: Array<{ from: string; to: string; length: number }>;
  /** Extra wakes the moderator granted past the cap. */
  bonus: number;
  /** Moderator decisions still out: the thread is not over until they are in. */
  pending: number;
  cancelled: boolean;
  resolve: (r: RoundResult) => void;
}

/** A reply shorter than this, bouncing between two seats, counts toward a volley. */
const VOLLEY_SHORT = 300;

/** Seat-to-seat wakes allowed per thread before the room pauses it (`/cap` changes it). */
export const MAX_HANDOFFS = 6;

/** A moderator can let a thread run to this many times the cap, and no further. */
const CEILING = 3;

/** Tool kinds refused during a parallel round: every seat is writing at once. */
const MUTATING_KINDS = new Set(["edit", "delete", "move", "execute"]);

/** How a round ended. `cancelled` when `cancel()` stopped it. */
export interface RoundResult {
  cancelled: boolean;
}

interface TurnResult {
  text: string;
  stopReason: string;
  failure?: string;
  activity: Activity;
}

function displayPass(entry: Entry, result: TurnResult): boolean {
  if (entry.kind !== "pass" || result.failure || result.stopReason !== "end_turn") return false;
  const reply = result.text.trim();
  // A cancelled turn may have emitted the marker before it was cut short.
  return PASS_REPLY.test(reply) || !reply;
}

export class Room {
  /** Stable global id when this is a managed conversation. */
  readonly id: string;
  readonly transcript: Transcript;
  readonly seats = new Map<string, Seat>();
  readonly state: RoomState;
  private readonly statePath: string;
  private readonly stateDir: string;
  private readonly worktreeDir: string;
  private readonly lease?: ManagedLease;
  private readonly freshEpisode: boolean;
  private readonly freshSessions = new Set<string>();
  private useGit = false;
  private useDesks = false;
  /** Trunk merges run one at a time, whichever seat finishes first. */
  private trunkLock: Promise<unknown> = Promise.resolve();
  /** Seats working in the background, out of the rotation, and their running turn. */
  readonly background = new Map<string, Promise<void>>();
  /** Background work asked to stop, possibly before its turn has started. */
  private readonly stopRequests = new Set<string>();
  /** What happened to a seat's desk since its last turn, told to it on its next. */
  private readonly deskNotes = new Map<string, string>();
  private stopped = false;
  private stopPromise?: Promise<void>;
  private busy = false;
  private handoffs = 0;
  /**
   * Seats sitting out after failing in a way retrying will not fix: a rate
   * limit or a login at once, anything else after the same error twice.
   * Addressing one with `@name`, or `unbench`, brings it back.
   */
  readonly benched = new Set<string>();
  private readonly lastFailure = new Map<string, { error: string; count: number }>();
  /** Seats whose turn is running now: one in sequential mode, several in a parallel batch. */
  private readonly active = new Set<string>();
  /** Conversations in flight: each human message starts one, and seats' tags extend it. */
  private readonly threads: Thread[] = [];
  private threadCount = 0;
  private wakesPaused = false;
  private readonly parked: Thread[] = [];
  private readonly lastWake = new Map<string, { id: number; outcome: string }>();
  /** A resumed harness needs a short orientation once, even with an unchanged preamble. */
  private readonly prompted = new Set<string>();
  /** Seats whose turn is being set up (git work before the prompt), so nothing else starts them. */
  private readonly starting = new Set<string>();
  /** The room's MCP server, when seats get its tools. */
  private mcp?: RoomMcp;
  private hub?: Hub;
  /** Seats given the room's tools, told about them in their preamble. */
  private readonly withTools = new Map<string, "room" | "roomseat">();
  /** How far a seat mid-turn has read, its prompt plus what `inbox` showed it. */
  private readonly reading = new Map<string, number>();
  /** A seat's posts this turn: how many, when the last was, and what it said. */
  private readonly posts = new Map<string, { count: number; at: number; text: string }>();
  /** Seats whose turn the human cut short with `@seat!`, and who did. */
  private readonly interrupted = new Map<string, string>();
  /** Told to an interrupted seat at the top of its next turn. */
  private readonly cutNotes = new Map<string, string>();
  /** A moderator's nudge, told to the seat at the top of its next turn. */
  private readonly modNotes = new Map<string, string>();
  private mod?: Moderator;
  /** Ignored paths (node_modules, .env) linked from the main checkout into every desk. */
  private linked: string[] = [];
  /** The uncommitted files last reported, so the note is not repeated. */
  private lastDirty = "";
  /** Seats whose landing found the trunk busy; they land once it is free. */
  private readonly pendingLands = new Set<string>();
  /** Seats untagged messages and @all leave alone for now; @seat still wakes them. */
  readonly muted = new Set<string>();

  private constructor(readonly opts: RoomOptions, lease?: ManagedLease) {
    this.lease = lease;
    this.id = lease?.record.id ?? opts.name;
    this.freshEpisode = Boolean(lease?.newEpisode);
    for (const s of opts.seats) {
      validateSeatName(s.name, "room");
      if (s.name.toLowerCase() === opts.human.toLowerCase()) {
        throw new ConfigError(`seat "${s.name}" has the same name as the human; pick another --human or seat name`);
      }
    }
    this.stateDir = lease?.episode.stateDir ?? opts.stateDir ?? join(opts.cwd, ".room", opts.name);
    this.worktreeDir = lease?.episode.worktreeDir ?? this.stateDir;
    mkdirSync(this.stateDir, { recursive: true, mode: lease ? 0o700 : undefined });
    // The default state dir lives inside the shared working directory; keep it out of git.
    const ignore = join(opts.cwd, ".room", ".gitignore");
    if (!lease && !opts.stateDir && !existsSync(ignore)) {
      mkdirSync(join(opts.cwd, ".room"), { recursive: true });
      writeFileSync(ignore, "*\n");
    }
    this.statePath = join(this.stateDir, "state.json");
    this.transcript = Transcript.open(lease?.transcriptPath ?? join(this.stateDir, "transcript.jsonl"));
    const previous = lease?.newEpisode && lease.previousEpisode && existsSync(join(lease.previousEpisode.stateDir, "state.json"))
      ? JSON.parse(readFileSync(join(lease.previousEpisode.stateDir, "state.json"), "utf8")) as RoomState
      : undefined;
    this.state = existsSync(this.statePath)
      ? (JSON.parse(readFileSync(this.statePath, "utf8")) as RoomState)
      : {
          name: opts.name,
          started: lease?.record.started ?? new Date().toISOString(),
          mode: previous?.mode ?? opts.mode ?? "sequential",
          wake: previous?.wake,
          cap: previous?.cap,
          roles: previous?.roles,
          startup: previous?.startup,
          profiles: previous?.profiles,
          skillPins: previous?.skillPins,
          seats: previous?.seats,
          cursors: {},
          sessions: {},
          modes: {},
          policy: {},
          contextIds: {},
        };
    this.state.contextIds ??= {};
    const profiles = new Map(Object.entries(this.state.profiles ?? {}));
    const overrides = new Map(Object.entries(opts.profileOverrides ?? {}));
    const savedPins = new Map(Object.entries(this.state.skillPins ?? {}));
    const explicitPins = new Map(Object.entries(opts.skillPinOverrides ?? {}));
    const startup = new Map(Object.entries(this.state.startup ?? {}));
    const seats = opts.seats.map(seat => {
      const profile = overrides.get(seat.name) ?? profiles.get(seat.name) ?? seat.profile ?? "coding";
      if (!PROFILES.includes(profile)) throw new ConfigError(`Unknown startup profile for ${seat.name}`);
      profiles.set(seat.name, profile);
      const skillPins = parseSkillPins(explicitPins.get(seat.name) ?? savedPins.get(seat.name) ?? seat.skillPins ?? [], `${seat.name} skill pins`);
      savedPins.set(seat.name, skillPins);
      const prior = startup.get(seat.name);
      const role = prior && !opts.explicitRoles?.includes(seat.name) ? prior.role : seat.role;
      const persona = prior ? prior.persona : opts.personas?.[seat.name];
      startup.set(seat.name, { role, persona });
      const prompt = persona ? [seat.prompt, persona].filter(Boolean).join("\n\n") : seat.prompt;
      return { ...seat, profile, skillPins, role, prompt };
    });
    this.state.profiles = Object.fromEntries(profiles);
    this.state.skillPins = Object.fromEntries(savedPins);
    if (lease) this.state.startup = Object.fromEntries(startup);
    this.opts = { ...opts, seats };
    this.state.mode ??= "sequential";
    if (opts.auto) this.state.auto = true;
    this.mod = opts.moderator;
    // A resumed room keeps what was set in it, including a deliberate off (null).
    if (opts.landCheck && this.state.landCheck === undefined) this.state.landCheck = opts.landCheck;
    if (opts.wake) this.state.wake ??= opts.wake;
    if (opts.cap !== undefined && this.state.cap === undefined) this.state.cap = opts.cap;
    for (const s of opts.seats) {
      const p = (this.state.policy[s.name] ??= emptyPolicy());
      for (const r of s.allow ?? []) if (!p.allow.includes(r)) p.allow.push(r);
      for (const r of s.ask ?? []) if (!p.ask.includes(r)) p.ask.push(r);
      for (const r of s.deny ?? []) if (!p.deny.includes(r)) p.deny.push(r);
    }
  }

  /** Whether a room with this name has saved state, i.e. can be resumed. */
  static exists(cwd: string, name: string, stateDir?: string): boolean {
    return existsSync(join(stateDir ?? join(cwd, ".room", name), "state.json"));
  }

  /** `base` if no room has that name in `cwd`, else `base-2`, `base-3`, ...: `start` always opens a new room. */
  static freshName(cwd: string, base = "main"): string {
    if (!Room.exists(cwd, base)) return base;
    for (let i = 2; ; i++) if (!Room.exists(cwd, `${base}-${i}`)) return `${base}-${i}`;
  }

  /** The seats a saved room last had, in order; older state files only know their sessions. */
  static savedSeats(cwd: string, name: string, stateDir?: string): string[] {
    const path = join(stateDir ?? join(cwd, ".room", name), "state.json");
    if (!existsSync(path)) return [];
    const state = JSON.parse(readFileSync(path, "utf8")) as RoomState;
    return state.seats ?? Object.keys(state.sessions ?? {});
  }

  static async open(opts: RoomOptions): Promise<Room> {
    if (opts.hybrid !== undefined) {
      if (!opts.managed) throw new ConfigError("Hybrid access needs a saved native room");
      checkHubBinding(opts.hybrid, opts.managed.id);
      const names = [opts.human, ...opts.seats.map(s => s.name)].map(n => n.toLowerCase());
      if (new Set([...names, "room", "all"]).size !== names.length + 2)
        throw new ConfigError("Hybrid participants need distinct names. Room and all are reserved.");
    }
    const lease = opts.managed ? prepareManagedEpisode(opts.managed.id, opts.cwd) : undefined;
    try {
      if (lease?.record.hosted && opts.hybrid !== lease.record.name) checkHubBinding(lease.record.name, lease.record.id);
      const room = new Room(lease ? { ...opts, cwd: lease.episode.cwd } : opts, lease);
      room.useGit = opts.git ?? (await isRepo(room.opts.cwd));
      room.useDesks = room.useGit && opts.desks !== false;
      if (room.useDesks && lease) assertManagedWorktreeRoot(lease.record, lease.episode);
      return room;
    } catch (err) { lease?.release(); throw err; }
  }

  /** A seat as system lines name it: with its harness when that differs, e.g. `claude (claude-agent-acp)`. */
  label(seat: string): string {
    const config = this.opts.seats.find((s) => s.name === seat);
    const harness = config ? basename(config.command) : undefined;
    return harness && harness !== seat ? `${seat} (${harness})` : seat;
  }

  /** Where a seat works: its desk, or the shared directory. */
  seatCwd(seat: string): string {
    if (!this.useDesks) return this.opts.cwd;
    const path = this.state.desks?.[seat]?.path;
    if (!path) return this.opts.cwd;
    if (this.lease) {
      assertManagedWorktreePath(this.lease.record, this.lease.episode, path, seat);
    }
    return path;
  }

  get seatNames(): string[] {
    return this.opts.seats.map((s) => s.name);
  }

  /** Joined chats can be addressed, but never own a desk or enter the native turn queue. */
  get joinedNames(): string[] {
    return this.hub?.connected().map(p => p.name) ?? [];
  }

  get mode(): RoomMode {
    return this.state.mode;
  }

  setRoomMode(mode: RoomMode): void {
    this.state.mode = mode;
    this.saveState();
  }

  get auto(): boolean {
    return Boolean(this.state.auto);
  }

  private get pinPath(): string { return join(this.lease ? managedRoomDir(this.id) : this.stateDir, "pins.json"); }

  listPins(): Array<{ id: number; text: string }> {
    if (!existsSync(this.pinPath)) return [];
    try {
      const pins = JSON.parse(readFileSync(this.pinPath, "utf8")) as Array<{ id: number; text: string }>;
      return Array.isArray(pins) ? pins.filter((p) => Number.isInteger(p.id) && typeof p.text === "string") : [];
    } catch { return []; }
  }

  private savePins(pins: Array<{ id: number; text: string }>): void {
    writeFileSync(this.pinPath, JSON.stringify(pins, null, 2) + "\n", { mode: 0o600 });
    chmodSync(this.pinPath, 0o600);
  }

  addPin(text: string): { id: number; text: string } {
    const note = text.trim();
    if (!note || note.length > 1000) throw new Error("a pin needs 1–1000 characters");
    const pins = this.listPins();
    if (pins.length >= 20) throw new Error("the room has 20 pins; remove one before adding another");
    const entry = this.transcript.append("room", "system", `${this.opts.human} pinned: ${note}`);
    const pin = { id: entry.id, text: note };
    this.savePins([...pins, pin]);
    return pin;
  }

  removePin(id: number): boolean {
    const pins = this.listPins();
    if (!pins.some((p) => p.id === id)) return false;
    this.savePins(pins.filter((p) => p.id !== id));
    this.transcript.append("room", "system", `${this.opts.human} removed pin #${id}.`);
    return true;
  }

  private get branchToken(): string {
    return this.lease?.episode.legacyDir ? this.opts.name : this.lease ? `${this.id}/${this.lease.episode.id}` : this.opts.name;
  }

  /** A seat's config with any role set in the room over the roster's. */
  configOf(name: string): SeatConfig {
    const config = this.opts.seats.find((s) => s.name === name)!;
    const set = this.state.roles?.[name];
    return set === undefined ? config : { ...config, role: set ?? undefined };
  }

  roleOf(name: string): string | undefined {
    return this.configOf(name).role;
  }

  /**
   * Give a seat a role mid-session (`/role`), or none. The seat's first-turn
   * instructions are long sent, so the room tells it in the transcript; a
   * fresh session later gets the role in its instructions.
   */
  setRole(seat: string, role: string | null): void {
    if (!this.seatNames.includes(seat)) throw new Error(`no such seat: ${seat}`);
    const prompt = role ? rolePrompt(role, seat) : undefined; // throws on an unknown role
    (this.state.roles ??= {})[seat] = role;
    this.saveState();
    const label = role ? roleList().find((r) => r.id === role)!.label : undefined;
    this.transcript.append(
      "room",
      "system",
      role ? `${seat}'s role is now ${label}. ${seat}, from here on: ${prompt}` : `${seat} no longer has a role; it answers as itself.`,
    );
    this.opts.ui.status(role ? `${seat} is now the ${label}` : `${seat} has no role`);
  }

  setWake(wake: WakeMode): void {
    this.state.wake = wake;
    this.saveState();
  }

  get wakeSummary(): string {
    if (this.wakesPaused) return `paused · /wake resume to continue in ${this.state.wake ?? "all"} mode`;
    return `${this.state.wake ?? "all"} · untagged messages wake ${untaggedAudience(this.state.wake)}`;
  }

  wakeSeat(name: string): Promise<RoundResult> {
    const seat = [...this.seatNames, ...this.joinedNames].find(n => n.toLowerCase() === name.replace(/^@/, "").toLowerCase());
    if (!seat || seat.toLowerCase() === "all") throw new Error("Choose a seat from /who");
    return this.say(checkIn(seat));
  }

  /** A pause belongs to this running scheduler. Do not strand an editor
   * prompt waiting for another prompt to issue /wake resume. */
  pauseWakes(paused: boolean): Promise<RoundResult> {
    this.wakesPaused = paused;
    this.hub?.pauseWakes(paused);
    const resumed = paused ? [] : this.parked.splice(0);
    const waiting = resumed.map(t => new Promise<RoundResult>(resolve => { t.resolve = resolve; }));
    this.threads.push(...resumed);
    this.pump();
    return Promise.all(waiting).then(rounds => ({ cancelled: rounds.some(r => r.cancelled) }));
  }

  private noteWake(seat: string, event: WakeEvent | undefined, state: string): void {
    if (!event || (this.lastWake.get(seat)?.id ?? 0) > event.id) return;
    this.lastWake.set(seat, { id: event.id, outcome: `${event.reason} · ${state}` });
  }

  setAuto(on: boolean): void {
    this.state.auto = on;
    this.saveState();
  }

  /** Spawn every seat, open sessions, apply modes, and note it in the transcript. */
  async start(): Promise<void> {
    const { ui } = this.opts;
    /** Seats whose saved session was opened outside a desk: they start fresh in one. */
    const movedIn = new Set<string>();
    if (this.useDesks && this.lease) {
      assertManagedWorktreeRoot(this.lease.record, this.lease.episode);
      assertManagedWorktreePath(this.lease.record, this.lease.episode, this.trunkDir);
      for (const seat of this.opts.seats) {
        assertManagedWorktreePath(this.lease.record, this.lease.episode, join(this.worktreeDir, "desks", seat.name), seat.name);
      }
      const ignore = join(this.opts.cwd, ".room", ".gitignore");
      mkdirSync(join(this.opts.cwd, ".room"), { recursive: true });
      if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
    }
    if (this.useGit) {
      if (this.useDesks) await this.openTrunk();
      else {
        this.state.branch = this.state.branch ?? await ensureRoomBranch(this.opts.cwd, this.branchToken);
        await this.commitHumanChanges("changes before the room opened");
      }
      if (this.useDesks) {
        const desks = (this.state.desks ??= {});
        for (const s of this.opts.seats) {
          if (!desks[s.name] && this.state.sessions[s.name]) movedIn.add(s.name);
          const desk = { path: join(this.worktreeDir, "desks", s.name), branch: this.state.desks?.[s.name]?.branch ?? `desk/${this.branchToken}/${s.name}` };
          if (this.lease) assertManagedWorktreePath(this.lease.record, this.lease.episode, desk.path, s.name);
          await ensureWorktree(this.opts.cwd, desk.path, desk.branch, this.state.branch!);
          desks[s.name] = desk;
          const linked = await linkIgnored(this.opts.cwd, desk.path, this.opts.deskLinks).catch(() => []);
          if (linked.length) this.linked = linked;
        }
        ui.status(
          `git: trunk ${this.state.branch} in ${this.trunkDir}, following your ${this.state.base?.branch ?? "checkout"}; ` +
            `each seat works in its own desk and lands with [land]; /sync brings landed work into your branch`,
        );
        if (this.linked.length) ui.status(`desks share the main checkout's ${this.linked.join(", ")} (linked, never committed)`);
        await this.syncBase();
        await this.checkDirty();
        await this.checkBuild();
      } else {
        ui.status(`git: on branch ${this.state.branch}, committing after every edit turn`);
      }
    }
    const decide = makeDecider({
      policyFor: (seat) => this.state.policy[seat],
      // With desks every seat edits its own copy, so a parallel round can change files too.
      override: (req) =>
        !this.useDesks && this.state.mode === "parallel" && req.kind && MUTATING_KINDS.has(req.kind) ? "deny" : undefined,
      askHuman: (req) => ui.askHuman(req),
      auto: () => Boolean(this.state.auto),
      onAllowAlways: (seat, pattern) => this.addRule(seat, "allow", pattern),
      log: (line) => ui.status(line),
    });
    if (this.opts.tools !== false) {
      this.mcp = new RoomMcp(this.toolsFor(), name => this.configOf(name).profile ?? "coding");
      await this.mcp.start();
    }
    try {
      await this.startSeats(decide, movedIn);
    } catch (err) {
      // One seat failing must not leave the others running.
      await Promise.all([...this.seats.values()].map((s) => s.stop().catch(() => undefined)));
      this.seats.clear();
      await this.mcp?.stop();
      throw err;
    }
    // A reopened room with a different lineup: say so, or seats keep addressing whoever left.
    const before = this.state.seats;
    const left = before?.filter((s) => !this.seatNames.includes(s)) ?? [];
    const joined = before ? this.seatNames.filter((s) => !before.includes(s)) : [];
    if (left.length || joined.length) {
      const parts = [
        joined.length ? `${joined.join(", ")} joined` : "",
        left.length ? `${left.join(", ")} left and cannot be addressed` : "",
      ].filter(Boolean);
      this.transcript.append(
        "room",
        "system",
        `Room reopened. ${parts.join("; ")}. Seats now: ${this.seatNames.join(", ")}, and ${this.opts.human}.`,
      );
    }
    this.state.seats = this.seatNames;
    this.saveState();
    if (this.state.auto) ui.status("auto: tool calls run without asking, except your deny and ask rules (/auto off)");
    if (!this.lease) recordRoom(this.opts.cwd, this.opts.name);
    // So prune (and the menu) know this room is open.
    writeFileSync(join(this.stateDir, "pid"), `${process.pid} ${processStart(process.pid) ?? ""}`.trim());
    if (this.freshEpisode && this.lease?.previousEpisode) {
      this.transcript.append("room", "system", `Working project changed from ${this.lease.previousEpisode.cwd} to ${this.opts.cwd}. Earlier file paths and commits belong to their original project; agents now work in ${this.opts.cwd}.`);
    }
    if (this.transcript.entries.length === 0) {
      this.transcript.append(
        "room",
        "system",
        `Room "${this.opts.name}" opened with seats ${this.seatNames.join(", ")} and ${this.opts.human}.`,
      );
    }
    this.lease?.commit();
    if (this.opts.hybrid) await this.openHybrid(this.opts.hybrid);
  }

  private async openHybrid(name: string): Promise<void> {
    const { human, ui } = this.opts;
    const hub = new Hub(name, human, process.env, "Hybrid room. Directed posts can start native agent turns.", {
      id: this.id,
      transcript: this.transcript,
      seats: () => this.seatNames.map(managedSeat),
      roster: viewer => this.roster(sharedEntries(this.transcript.entries), viewer),
      pins: () => this.pinDetails(),
      append: m => {
        if (m.from === "room") {
          const event = this.transcript.append("room", "system", m.text, undefined, undefined, undefined, { presence: true });
          ui.status(m.text);
          return event;
        }
        const entry = m.action ? this.recordAction(m)
          : this.transcript.append(m.from, "message", m.text, undefined, undefined, m.re, m);
        const display = `#${entry.id}${m.re ? ` ↳ #${m.re}` : ""} ${m.text}`;
        if (ui.posted) ui.posted(m.from, display);
        else ui.status(`${m.from} posted: ${display}`);
        this.routeEntry(m.from, entry);
        return entry;
      },
    });
    hub.pauseWakes(this.wakesPaused);
    await hub.start();
    this.hub = hub;
    ui.status(`Hybrid room open. Join with room join ${name} --as NAME or MCP join. Participants can read previous messages and wake native seats.`);
  }

  private async startSeats(decide: PermissionDecider, movedIn: Set<string>): Promise<void> {
    const { ui } = this.opts;
    await Promise.all(
      this.opts.seats.map(async (seatConfig) => {
        // In a desk the seat commits for itself: under its own name, not the human's git identity.
        const config: SeatConfig = this.useDesks
          ? {
              ...seatConfig,
              env: {
                GIT_AUTHOR_NAME: seatConfig.name,
                GIT_AUTHOR_EMAIL: `${seatConfig.name}@room`,
                GIT_COMMITTER_NAME: seatConfig.name,
                GIT_COMMITTER_EMAIL: `${seatConfig.name}@room`,
                ...seatConfig.env,
              },
            }
          : seatConfig;
        const cwd = this.seatCwd(config.name);
        const notice = (text: string) => ui.status(`${this.label(config.name)} ${text}`);
        const launch = managedStartup(config, this.mcp ? this.sharedSkills : undefined, cwd);
        const seat = this.opts.makeSeat ? this.opts.makeSeat(launch, decide, notice) : createSeat(launch, decide, notice, this.opts.claudeStartup);
        this.seats.set(config.name, seat);
        const info = await seat.start();
        const server = managedServer(config, info.agentName);
        if (this.mcp && seat.useMcp && server) {
          const mine = harnessOf(config.command);
          // With strict MCP config Claude won't load even its own servers.
          // Explicitly pass the ones the human chose to share through Room.
          const includeOwn = this.opts.claudeStartup?.roomMcpOnly && info.agentName === CLAUDE_ACP;
          const extras = config.profile === "coding" ? this.opts.shareMcp ?? [] : [];
          seat.useMcp({ ...this.mcp.endpoint(config.name), name: server },
            extras.filter(e => e.name !== server && (includeOwn || e.harness !== mine)));
          this.withTools.set(config.name, server);
        }
        if (config.skillPins?.length) {
          const { missing } = this.skillPinsFor(config.name);
          if (!this.withTools.has(config.name) || !this.sharedSkills.length)
            ui.status(`${config.name}: skill pins inactive (no shared Room skill tools)`);
          else if (missing.length)
            ui.status(`${config.name}: unavailable or ambiguous skill pins skipped: ${missing.join(", ")}. Check /skills or use an exact ID.`);
        }
        // A reopened room: reattach to the seat's saved session, or start fresh and replay.
        const saved = this.state.sessions[config.name];
        const seen = this.state.cursors[config.name];
        let resumed = false;
        if (movedIn.has(config.name)) ui.status(`${config.name}: moving into its desk; starting a fresh session`);
        // An idle seat can already have a real session ID before its first
        // message cursor. Honor an explicit --session for that unused seat.
        else if (saved && (seen !== undefined || !config.session) && !saved.startsWith("pending:") && seat.resumeSession) {
          resumed = await seat.resumeSession(saved, cwd);
          // Its first Room turn still needs the bounded handoff and pins.
          if (resumed && seen === undefined) this.freshSessions.add(config.name);
          ui.status(resumed ? `${config.name}: resumed session ${saved}` : `${config.name}: could not resume; replaying the transcript`);
        } else if (config.session) {
          // A session from outside the room (last week's work): a fork by default, so the original stays as it was.
          resumed = await this.bringIn(seat, config, cwd);
        }
        if (!resumed) {
          const sid = await seat.newSession(cwd);
          this.state.sessions[config.name] = sid;
          this.state.contextIds![config.name] = `ctx-${randomBytes(8).toString("hex")}`;
          this.freshSessions.add(config.name);
          if (seen !== undefined) delete this.state.cursors[config.name];
        } else {
          this.state.contextIds![config.name] ??= `ctx-${randomBytes(8).toString("hex")}`;
        }
        const wanted = config.mode ?? pickAskMode(seat.modes);
        if (wanted && seat.setMode && seat.modes?.current !== wanted) {
          await seat.setMode(wanted);
          this.state.modes[config.name] = wanted;
        } else if (seat.modes?.current) {
          this.state.modes[config.name] = seat.modes.current;
        }
        ui.status(
          `${config.name}: ${info.agentName ?? config.command} ready` +
            (this.state.modes[config.name] ? `, mode ${this.state.modes[config.name]}` : "") +
            `, profile ${config.profile}`,
        );
      }),
    );
  }

  /** A seat's context use as its harness last reported it. */
  usageOf(name: string): { used: number; size: number } | undefined {
    return this.seats.get(name)?.usage;
  }

  /** The slash commands a seat's harness advertises. */
  commandsOf(name: string): Array<{ name: string; description: string }> {
    return this.seats.get(name)?.commands ?? [];
  }

  /**
   * Send one of a seat's own slash commands (`compact keep the adapter
   * findings`) straight to its harness: not a room message, no preamble, and
   * nothing in the transcript but a note that it happened. Only between turns.
   */
  async seatCommand(name: string, command: string): Promise<string> {
    if (!this.seats.has(name)) throw new Error(`no seat ${name}`);
    if (this.active.has(name) || this.starting.has(name) || this.background.has(name)) throw new Error(`${name} is busy; try when it is idle`);
    const cmd = command.replace(/^\//, "").trim();
    const word = cmd.split(/\s+/)[0];
    const known = this.commandsOf(name);
    if (known.length && !known.some((c) => c.name === word)) {
      throw new Error(`${name} has no /${word}; it offers ${known.map((c) => `/${c.name}`).join(", ")}`);
    }
    try {
      const r = await this.collectTurn(name, `/${cmd}`, () => undefined);
      if (r.failure) throw new Error(`${name} /${word}: ${r.failure}`);
      this.transcript.append("room", "system", `${this.opts.human} ran /${cmd} on ${name}.`);
      return r.text.trim();
    } finally {
      // A peer may have addressed this seat during the harness command.
      this.pump();
    }
  }

  /** Open a seat on a harness session made outside the room: forked unless `fork: false`, else resumed in place. */
  private async bringIn(seat: Seat, config: SeatConfig, cwd: string): Promise<boolean> {
    const { ui } = this.opts;
    const id = config.session!;
    if (config.fork !== false) {
      const forked = await seat.forkSession?.(id, cwd);
      if (forked) {
        this.state.sessions[config.name] = forked;
        ui.status(`${config.name}: brought in session ${id} as a copy (${forked}); the original is untouched`);
        return true;
      }
      ui.status(`${config.name}: ${config.command} cannot copy a session; opening ${id} itself (close it anywhere else it is open)`);
    }
    if (seat.resumeSession && (await seat.resumeSession(id, cwd))) {
      this.state.sessions[config.name] = id;
      ui.status(`${config.name}: brought in session ${id}`);
      return true;
    }
    ui.status(`${config.name}: could not open session ${id} (${config.command} may not support resuming over ACP); starting fresh`);
    return false;
  }

  /**
   * The human speaks, and it posts at once, whatever else is going on. Who
   * wakes: the seats it tags (anywhere in it, `@all` for every idle seat),
   * else whoever spoke last. Tagged seats answer one at a time (together in
   * parallel mode), each seeing the replies before it. A tag with `!`
   * (`@grok!`) interrupts that seat if it is busy. Resolves when the thread
   * this message starts has gone quiet.
   */
  async say(text: string, re?: number): Promise<RoundResult> {
    const { ui } = this.opts;
    this.checkReply(re);
    const people = this.people();
    const names = people.filter(p => p.id !== HOST).map(p => p.name);
    const { text: body, targets: leading } = parseAddress(text, names);
    if (this.hub && /^\s*@[\w.-]/.test(text) && !leading.length)
      throw new Error("Unknown addressee. Check /who for the currently connected participants.");
    const tags = humanTags(text, names);
    const parent = re && this.transcript.entries.find(e => e.id === re);
    const to = tags.all ? ["all"] : parent && parent.kind === "message"
      ? replyAudience(parent, HOST, people, tags.seats, text) : tags.seats;
    const request = this.transcript.append(this.opts.human, "message", body, undefined, undefined, re, {
      authorId: HOST, to, recipients: tags.all ? this.activeSeats().filter(x => !this.muted.has(x)).map(n => managedSeat(n).id)
        : to.map(n => people.find(p => p.name === n)!.id),
    });
    const plan = directedPlan(sharedEntry(request), people, this.transcript.entries);
    // A post for joined chats only has already been delivered to their inboxes.
    // Never fall through to the default native round.
    if (plan.targets.length) {
      plan.targets = plan.targets.filter(n => this.seatNames.includes(n));
      if (!plan.targets.length) return { cancelled: false };
    }
    if (!plan.targets.length && (this.wakesPaused || this.state.wake === "addressed")) return { cancelled: false };
    if (this.useDesks) void this.checkDirty();
    for (const t of plan.targets) if (this.benched.has(t)) this.unbench(t);
    // `!`: interrupt a busy seat so it reads this now.
    for (const t of this.wakesPaused ? [] : tags.urgent) {
      if (this.background.has(t)) {
        ui.status(`${t} is interrupted: its background work stops here, and it reads this now`);
        await this.stopBackground(t);
      } else if (this.active.has(t)) {
        ui.status(`${t} is interrupted to read this now`);
        this.interrupted.set(t, this.opts.human);
        await this.seats.get(t)?.cancel().catch(() => undefined);
      }
    }
    let wanted: string[];
    if (tags.all) wanted = this.activeSeats().filter((x) => !this.muted.has(x));
    else if (plan.targets.length) wanted = plan.targets;
    else if (re !== undefined) return { cancelled: false };
    else if (this.state.wake !== "last" || !this.lastSpeaker()) wanted = this.activeSeats().filter((x) => !this.muted.has(x));
    else wanted = [this.lastSpeaker()!];
    for (const t of wanted.filter((x) => this.background.has(x))) {
      this.noteWake(t, plan.event, "background");
      ui.status(`${t} is working in the background; it reads this when it finishes (@${t}! to interrupt)`);
    }
    wanted = wanted.filter((x) => !this.background.has(x) && !this.benched.has(x));
    if (wanted.length === 0) {
      if (!tags.seats.length && !this.activeSeats().length) ui.status(`every seat is benched or busy; @name one to bring it back`);
      return { cancelled: false };
    }
    // An interrupt jumps the line: the seats it names answer before other threads go on.
    return this.startThread(wanted, tags.urgent.some((u) => wanted.includes(u)), request.id, plan.event);
  }

  /**
   * Wake seats with nothing new from the human. Without explicit seats,
   * every seat in the rotation except one that passed and has seen nothing
   * new since.
   */
  async continueRound(seats?: string[]): Promise<RoundResult> {
    if (this.wakesPaused) {
      this.opts.ui.status("Wakes paused. Use /wake resume to continue.");
      return { cancelled: false };
    }
    const wanted = seats && seats.length ? seats : this.activeSeats().filter((s) => !this.passedWithNothingNew(s));
    if (wanted.length === 0) {
      this.opts.ui.status("everyone passed and nothing is new; say something to continue");
      return { cancelled: false };
    }
    return this.startThread(wanted);
  }

  /** The seat that spoke most recently and can still be woken. */
  private lastSpeaker(): string | undefined {
    const entries = this.transcript.entries;
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (!e.action && (e.kind === "message" || e.kind === "pass") && !this.muted.has(e.from) && this.activeSeats().includes(e.from)) return e.from;
    }
    return undefined;
  }

  /** Seats in the rotation: not benched, not working in the background. In roster order. */
  activeSeats(): string[] {
    return this.seatNames.filter((s) => !this.benched.has(s) && !this.background.has(s));
  }

  unbench(seat: string): boolean {
    if (!this.benched.delete(seat)) return false;
    this.lastFailure.delete(seat);
    this.opts.ui.status(`${seat} is back in the rotation`);
    return true;
  }

  /** Whether any thread is still going: seats queued or answering. */
  get roundRunning(): boolean {
    return this.threads.length > 0;
  }

  /** Seats queued to answer, in the order they will, across threads. */
  get queued(): string[] {
    return [...new Set([...this.parked, ...this.threads].flatMap((t) => t.queue))];
  }

  /** Seat-to-seat wakes allowed per thread before the room pauses it; null for no limit. */
  get cap(): number | null {
    return this.state.cap === undefined ? MAX_HANDOFFS : this.state.cap;
  }

  /**
   * `/cap`: a number, `off`, or `+n`. Raising it lets paused threads go on:
   * seats held back at the old limit are queued again.
   */
  setCap(value: number | null, release = false): void {
    this.state.cap = value;
    this.saveState();
    if (!release) return;
    for (const t of [...this.parked, ...this.threads]) {
      for (const s of t.held.splice(0)) if (!t.queue.includes(s)) t.queue.push(s);
    }
    this.pump();
  }

  /**
   * Stop every thread: drop the queues and cancel the seats answering. Each
   * cancelled turn is recorded as a pass, and nothing it tagged wakes.
   * Background work goes on (`/stop` ends that).
   */
  async cancel(): Promise<void> {
    this.threads.push(...this.parked.splice(0));
    if (!this.threads.length) return;
    for (const t of this.threads) {
      t.cancelled = true;
      for (const [name, events] of t.triggers) this.noteWake(name, events.at(-1), "cancelled");
      t.queue.length = 0;
      t.held.length = 0;
    }
    const answering = [...this.active].filter((n) => !this.background.has(n));
    await Promise.all(answering.map((n) => this.seats.get(n)?.cancel().catch(() => undefined)));
    this.opts.ui.status("round cancelled");
    this.pump();
  }

  // ---- threads: who answers, in what order ----

  private startThread(queue: string[], first = false, requestId?: number, event?: WakeEvent): Promise<RoundResult> {
    const { thread, done } = this.newThread(queue, requestId);
    if (event) for (const seat of queue) {
      thread.triggers.set(seat, [event]);
      this.noteWake(seat, event, "queued");
    }
    if (first) this.threads.unshift(...this.threads.splice(this.threads.indexOf(thread), 1));
    this.pump();
    return done;
  }

  private newThread(queue: string[], requestId?: number): { thread: Thread; done: Promise<RoundResult> } {
    let resolve!: (r: RoundResult) => void;
    const done = new Promise<RoundResult>((r) => (resolve = r));
    const thread: Thread = {
      id: ++this.threadCount,
      requestId,
      queue: [...new Set(queue)],
      triggers: new Map(),
      answering: new Set(),
      wakes: 0,
      held: [],
      hops: [],
      bonus: 0,
      pending: 0,
      cancelled: false,
      resolve,
    };
    this.threads.push(thread);
    return { thread, done };
  }

  /** Recheck at the point of dispatch. Another thread or a mid-turn inbox
   * read may have covered the entire burst while this seat was busy. */
  private pendingTrigger(seat: string, events: WakeEvent[]): WakeEvent | undefined {
    const cursor = this.cursor(seat);
    const entries = this.transcript.entries;
    return events.findLast(event => {
      if (event.id <= cursor) return false;
      const post = entries.findLast(e => e.id === event.id);
      return post && addressedWake(sharedEntry(post), managedSeat(seat).id, entries);
    });
  }

  /**
   * Start whatever can start. A seat answers one turn at a time. In a
   * thread, seats go in order (all at once in parallel mode). Without desks
   * seats share one directory, so only one answers at a time in the whole
   * room, unless a parallel round refuses their edits.
   */
  private pump(): void {
    if (this.stopped) return;
    const parallel = this.state.mode === "parallel";
    for (const t of [...this.threads]) {
      if (t.cancelled) t.queue.length = 0;
      const shared = !this.useDesks && !parallel;
      const batch: string[] = [];
      // A parallel batch is recorded and landed in roster order, whoever finishes first.
      let prev: Promise<void> = Promise.resolve();
      while (!this.wakesPaused && t.queue.length && (parallel || t.answering.size === 0)) {
        if (shared && this.answeringCount() > 0) break;
        const i = t.queue.findIndex((s) => !this.active.has(s) && !this.starting.has(s) && !this.background.has(s));
        if (i < 0) break;
        const [seat] = t.queue.splice(i, 1);
        const triggers = t.triggers.get(seat);
        t.triggers.delete(seat);
        if (triggers && (this.benched.has(seat) || !this.pendingTrigger(seat, triggers))) {
          this.noteWake(seat, triggers.at(-1), this.benched.has(seat) ? "benched" : "covered");
          continue;
        }
        batch.push(seat);
        if (parallel) {
          if (batch.length === 1) this.opts.ui.status(`parallel round: ${[seat, ...t.queue.filter((s) => !this.active.has(s) && !this.background.has(s))].join(", ")}`);
          if (this.configOf(seat).adapter === "cli") this.opts.ui.status(`${seat} is a cli seat: its edits cannot be refused, only asked for in the prompt`);
        }
        let done!: () => void;
        const mine = new Promise<void>((r) => (done = r));
        this.beginTurn(t, seat, parallel, triggers, parallel ? { wait: prev, done } : undefined);
        prev = mine;
        if (!parallel) break;
      }
      if ((!t.queue.length || this.wakesPaused) && t.answering.size === 0 && t.pending === 0) {
        this.threads.splice(this.threads.indexOf(t), 1);
        if (t.queue.length && !t.cancelled) this.parked.push(t);
        t.resolve({ cancelled: t.cancelled });
      }
    }
  }

  private answeringCount(): number {
    return [...this.active, ...this.starting].filter((n) => !this.background.has(n)).length;
  }

  private beginTurn(t: Thread, seat: string, parallel: boolean, triggers?: WakeEvent[], order?: { wait: Promise<void>; done: () => void }): void {
    t.answering.add(seat);
    this.starting.add(seat);
    // Another seat is already answering: this one's output goes to the side, so neither splits the other.
    // In a parallel round every seat is alongside the others, the first included.
    const alongside = parallel || this.answeringCount() > 1;
    void (async () => {
      try {
        // Anything the human changed is theirs, not the seat's. Under the trunk lock: another seat may be merging.
        if (this.useDesks) {
          await this.syncBase();
          await this.retryLands();
        } else if (this.useGit) await this.withTrunk(() => this.commitHumanChanges(`changes before ${seat}'s turn`));
        if (t.cancelled) {
          this.noteWake(seat, triggers?.at(-1), "cancelled");
          return;
        }
        const { ui } = this.opts;
        const emit = (ev: SeatEvent) => (alongside && ui.sideEvent ? ui.sideEvent(seat, ev) : ui.seatEvent(seat, ev));
        const entry = await this.runTurn(seat, { emit, parallel, cancelled: () => t.cancelled, after: order?.wait, requestId: t.requestId, triggers });
        const cut = this.interrupted.delete(seat) && entry?.text.endsWith(`(interrupted by ${this.opts.human})`);
        if (entry?.kind === "message" && !cut && !t.cancelled && !this.stopped) {
          if (!entry.action) this.maybeBackground(seat, entry.text);
          this.routeEntry(seat, entry, t);
        }
      } catch (err) {
        this.noteWake(seat, triggers?.at(-1), "failed");
        this.opts.ui.status(`${seat}: ${(err as Error).message}`);
      } finally {
        if (alongside) this.opts.ui.sideEnd?.(seat);
        order?.done();
        this.starting.delete(seat);
        t.answering.delete(seat);
        this.pump();
      }
    })();
  }

  /** Only edge tags are requests. Keep fence boundaries intact while
   * filtering code so a tag in an unfinished example cannot launch a turn. */
  private replyRouting(seat: string, text: string, re?: number) {
    const people = this.people();
    const authorId = managedSeat(seat).id;
    const lines = text.replace(/```[\s\S]*?(?:```|$)/g, " [code] ").split("\n").filter(l => l.trim());
    const edges = lines.length <= 2 ? lines.join("\n") : `${lines[0]}\n${lines.at(-1)}`;
    const tags = humanTags(edges, people.map(p => p.name));
    const parent = re && this.transcript.entries.find(e => e.id === re);
    const targets = tags.all ? ["all"] : parent && parent.kind === "message"
      ? replyAudience(parent, authorId, people, tags.seats, edges) : tags.seats;
    const to = targets.filter(n => n !== seat);
    const names = tags.all ? this.activeSeats().filter(s => s !== seat && !this.muted.has(s)) : to;
    const recipients = names.map(n => people.find(p => p.name === n)!.id);
    return { authorId, to, recipients };
  }

  private routeEntry(from: string, entry: Entry, thread?: Thread): void {
    const people = [{ id: HOST, name: this.opts.human }, ...this.seatNames.map(managedSeat)];
    const { targets, event } = directedPlan(sharedEntry(entry), people, this.transcript.entries);
    // Native broadcast rounds are explicit scheduler requests. Never turn
    // them into a directed wake for a hosted listener or a busy peer.
    if (this.seatNames.includes(from) && !entry.action && entry.to?.includes("all") && this.state.wake !== "addressed" && !this.wakesPaused) {
      for (const p of people) if (entry.recipients?.includes(p.id)) targets.push(p.name);
    }
    if (!targets.length) return;
    const t = thread ?? this.threads.find(x => x.answering.has(from)) ?? this.newThread([]).thread;
    if (!t.cancelled) this.routeTargets(t, from, entry.text, targets, event);
    if (!thread) this.pump();
  }

  private routeTargets(t: Thread, from: string, text: string, mentions: string[], event?: WakeEvent): void {
    const { ui } = this.opts;
    for (const m of mentions) {
      if (m === this.opts.human) {
        ui.status(`${from} asked for ${m}`);
        continue;
      }
      if (this.benched.has(m)) {
        this.noteWake(m, event, "benched");
        ui.status(`${from} → ${m}, but ${m} is benched; @${m} to bring it back`);
        continue;
      }
      if (this.background.has(m)) {
        this.noteWake(m, event, "background");
        ui.status(`${from} → ${m}, but ${m} is working in the background; it reads this when it finishes`);
        continue;
      }
      const busy = this.active.has(m) || this.starting.has(m);
      if (busy && !event) continue;
      if (event && this.cursor(m) >= event.id) {
        this.noteWake(m, event, "covered");
        continue;
      }
      const held = t.held.includes(m);
      const queued = t.queue.includes(m) || held;
      if (!event) t.triggers.delete(m);
      else if (!queued) t.triggers.set(m, [event]);
      else t.triggers.get(m)?.push(event);
      this.noteWake(m, event, held ? "held" : queued && !t.triggers.has(m) ? "included in queued turn" : "queued");
      if (queued) continue;
      if (busy) ui.status(`${from} → ${m}, who is mid-turn. Will check again when idle.`);
      const cap = this.cap;
      if (cap !== null && t.wakes >= cap * CEILING) {
        this.noteWake(m, event, "held");
        t.held.push(m);
        ui.status(`${from} → ${m}, held: ${t.wakes} seat-to-seat wakes this thread, the most even a moderator can allow (/cap +10 to go on)`);
        continue;
      }
      if (cap !== null && t.wakes >= cap + t.bonus) {
        this.noteWake(m, event, "held");
        if (this.moderator) this.consult(t, { kind: "cap", from, to: m, detail: `${t.wakes} seat-to-seat wakes this thread (cap ${cap})`, recent: this.recent() }, text);
        else {
          t.held.push(m);
          ui.status(`${from} → ${m}, held: ${cap} seat-to-seat wakes this thread (/cap +10 to let them go on)`);
        }
        continue;
      }
      if (this.volleying(t, from, m, text)) {
        this.noteWake(m, event, "held");
        if (this.moderator) this.consult(t, { kind: "echo", from, to: m, detail: `${from} and ${m} have traded short replies four times running`, recent: this.recent() }, text);
        else {
          t.held.push(m);
          ui.status(`${from} and ${m} have been going back and forth; paused. @ either to continue`);
        }
        continue;
      }
      t.wakes += 1;
      t.hops.push({ from, to: m, length: text.length });
      t.queue.push(m);
      ui.status(`${from} → ${m}`);
    }
  }

  /**
   * A limit tripped and a moderator is set: hold the seat while it decides.
   * Allowed, the seat is queued with a little headroom (three more wakes, or
   * a fresh echo count) so the moderator is not asked again at once.
   */
  private consult(t: Thread, c: LimitCase & { to: string }, text: string): void {
    const { ui } = this.opts;
    const mod = this.moderator!;
    t.held.push(c.to);
    t.pending += 1;
    ui.status(`${c.from} → ${c.to}: ${c.detail}; asking the moderator (${mod.label})`);
    void mod
      .decide(c)
      .catch((err): Verdict => ({ verdict: "hold", reason: `moderator failed: ${(err as Error).message}`, by: mod.label }))
      .then((v) => {
        const line = `moderator (${v.by}): ${v.verdict} ${c.from} → ${c.to}: ${v.reason}`;
        this.transcript.append("room", "system", line);
        ui.status(v.verdict === "hold" ? `${line} (/cap +10 or @${c.to} to go on)` : line);
        if (v.verdict === "hold" || t.cancelled || this.stopped) return;
        const i = t.held.indexOf(c.to);
        if (i < 0) return; // released meanwhile (/cap)
        t.held.splice(i, 1);
        if (c.kind === "cap") t.bonus = t.wakes + 3 - (this.cap ?? 0);
        else t.hops.length = 0;
        if (v.note) for (const s of [c.from, c.to]) this.modNotes.set(s, `[room]: The moderator says: ${v.note}`);
        if (!t.queue.includes(c.to)) {
          t.wakes += 1;
          t.hops.push({ from: c.from, to: c.to, length: text.length });
          t.queue.push(c.to);
        }
      })
      .finally(() => {
        t.pending -= 1;
        this.pump();
      });
  }

  /** The last few messages, for the moderator. */
  private recent(n = 8): string {
    const entries = this.transcript.entries.filter((e) => e.kind === "message").slice(-n);
    return entries.map((e) => `[${e.from}]: ${e.text.length > 600 ? e.text.slice(0, 600) + " …" : e.text}`).join("\n\n");
  }

  /** Who decides when a limit trips: a model, the human, or nobody (limits just hold). */
  get moderator(): Moderator | undefined {
    return this.mod;
  }

  setModerator(m: Moderator | undefined): void {
    this.mod = m;
  }

  /** `/check`: the landing check, or null for none. */
  setLandCheck(command: string | null): void {
    this.state.landCheck = command;
    this.saveState();
  }

  /** `/mute`: untagged messages and @all leave the seat alone; @seat still wakes it. */
  setMuted(seat: string, on: boolean): void {
    if (on) this.muted.add(seat);
    else this.muted.delete(seat);
  }

  /** `/mod`: "off", "you", "auto", or an OpenRouter model id. */
  useModerator(spec: string): void {
    const { ui } = this.opts;
    this.mod = moderatorFor(spec, { ask: ui.askLimit?.bind(ui), status: (l) => ui.status(l) });
  }

  /** Two seats waking each other with short replies, again and again: an echo, not a discussion. */
  private volleying(t: Thread, from: string, to: string, text: string): boolean {
    const recent = [...t.hops.slice(-3), { from, to, length: text.length }];
    if (recent.length < 4) return false;
    const pair = new Set([from, to]);
    return recent.every((h, i) => pair.has(h.from) && pair.has(h.to) && h.from !== h.to && (i === 0 || h.from === recent[i - 1].to)) &&
      recent.every((h) => h.length < VOLLEY_SHORT);
  }

  /**
   * A seat works on `task` in its desk while the room goes on without it:
   * out of the rotation, its events shown live, its reply posted and its
   * work landed when it finishes. From the human (`/bg`), or from a seat
   * ending its reply with `[background] <task>`.
   */
  startBackground(name: string, task: string, from: "human" | "seat" = "human"): boolean {
    const { ui } = this.opts;
    if (!this.seats.has(name)) throw new Error(`no such seat: ${name}`);
    if (!this.useDesks) {
      ui.status(`background work needs desks (a git repo, without --no-desks): ${name} would be editing the directory everyone shares`);
      return false;
    }
    if (this.background.has(name)) {
      ui.status(`${name} is already working in the background`);
      return false;
    }
    if (this.active.has(name)) {
      ui.status(`${name} is mid-turn; send it to the background after`);
      return false;
    }
    for (const t of [...this.parked, ...this.threads]) {
      if (!t.queue.includes(name)) continue;
      t.queue = t.queue.filter(s => s !== name);
      this.noteWake(name, t.triggers.get(name)?.at(-1), "background");
      t.triggers.delete(name);
    }
    if (from === "human") this.transcript.append(this.opts.human, "message", `@${name} (in the background) ${task}`, undefined, undefined, undefined,
      { authorId: HOST, to: [name], recipients: [managedSeat(name).id] });
    else this.transcript.append("room", "system", `${name} went on working in the background: ${task}`);
    ui.status(`${name} is working in the background: ${task} (/stop ${name} to cancel)`);
    const run = this.runBackground(name, task).finally(() => this.background.delete(name));
    this.background.set(name, run);
    return true;
  }

  /** Cancel a seat's background work. Its reply so far is recorded; its desk keeps the work. */
  async stopBackground(name: string, graceMs = Infinity): Promise<boolean> {
    const run = this.background.get(name);
    if (!run) return false;
    this.stopRequests.add(name);
    // The turn may not have reached the seat yet (its desk syncs first): cancel until it ends,
    // or until the grace runs out (shutting down: the seat's process is stopped next).
    let done = false;
    void run.finally(() => (done = true));
    const deadline = Date.now() + graceMs;
    while (!done && Date.now() < deadline) {
      await this.seats.get(name)?.cancel().catch(() => undefined);
      await Promise.race([run, new Promise((r) => setTimeout(r, 250))]);
    }
    if (done) this.stopRequests.delete(name);
    return true;
  }

  private async runBackground(name: string, task: string): Promise<void> {
    const { ui } = this.opts;
    await this.syncDesk(name);
    const snapshot = this.transcript.last;
    this.reading.set(name, snapshot);
    this.posts.delete(name);
    const prompt =
      this.buildPrompt(name, false) +
      `\n\n[room]: You are working in the background on: ${task}\n` +
      `The conversation goes on without you, and ${this.opts.human} sees your progress. ` +
      `Keep going until it is done; your reply is posted when you finish.`;
    const show = (ev: SeatEvent) => (ui.backgroundEvent ? ui.backgroundEvent(name, ev) : ui.seatEvent(name, ev));
    const result = this.stopRequests.has(name)
      ? { text: "", stopReason: "cancelled", activity: new Activity() }
      : await this.collectTurn(name, prompt, show, this.opts.backgroundTimeoutMs ?? 60 * 60_000);
    const entry = this.recordTurn(name, result);
    if (displayPass(entry, result)) ui.pass?.(name);
    // It saw the room up to when it left, plus what it read with `inbox`, and not the rest said while it worked.
    this.state.cursors[name] = Math.max(snapshot, this.reading.get(name) ?? 0);
    this.reading.delete(name);
    if (result.stopReason === "cancelled" || result.failure) {
      // Half-done: committed on the desk, never landed by its reply; the human decides with /land.
      await this.closeTurn(name, entry, "");
      const line = `${name}'s background work ${result.failure ? "failed" : "was stopped"}; what it did is on its desk (/land ${name} to bring it in)`;
      ui.status(line);
      this.transcript.append("room", "system", line);
    } else {
      ui.status(`${name} finished its background work`);
      await this.closeTurn(name, entry, result.text);
    }
    this.saveState();
    if (!this.stopped && entry.kind === "message" && result.stopReason !== "cancelled") {
      if (!entry.action) this.maybeBackground(name, entry.text);
      this.routeEntry(name, entry);
    }
  }

  /**
   * How far a seat has read after a turn: what it was shown, plus its own
   * entries. Anything another seat (a background one) added during the turn
   * is still news to it.
   */
  private seenThrough(name: string, snapshot: number): number {
    let seen = snapshot;
    for (const e of this.transcript.since(snapshot)) {
      if (e.from !== name) break;
      seen = e.id;
    }
    return seen;
  }

  /** A reply ending `[background] <task>` sends its seat on working. */
  private maybeBackground(name: string, text: string): void {
    const task = backgroundTask(text);
    if (task !== undefined) this.startBackground(name, task || "the work it described", "seat");
  }

  private passedWithNothingNew(seat: string): boolean {
    const entries = this.transcript.entries;
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (e.from === seat && (e.kind === "message" || e.kind === "pass")) {
        if (e.kind === "message") return false;
        return !entries.slice(i + 1).some((x) => x.kind === "message" && x.from !== seat);
      }
    }
    return false;
  }

  private buildPrompt(name: string, parallel: boolean, requestId?: number, wake?: WakeEvent): string {
    const config = this.configOf(name);
    const first = this.state.cursors[name] === undefined;
    let delta = this.transcript.since(this.state.cursors[name] ?? 0);
    const request = requestId === undefined ? undefined :
      delta.find(e => e.id === requestId && e.kind === "message" && e.authorId === HOST);
    let handoff = "";
    if (this.lease && first && this.freshSessions.has(name) && delta.length) {
      // Preserve both the initiating request and the specific handoff that
      // woke this seat, even if more posts arrived while delivery was paused.
      const required = delta.filter(e => e.kind === "message" && (e.id === wake?.id || e === request));
      const history = delta.filter(e => !required.includes(e));
      const recent: Entry[] = [];
      let chars = 0;
      for (const entry of [...history].reverse()) {
        const excerpt = historyExcerpt(entry, this.withTools.has(name));
        const size = excerpt.size + 100;
        if (recent.length >= 20 || (recent.length && chars + size > 12_000)) break;
        recent.unshift(excerpt.entry);
        chars += size;
      }
      const omitted = history.length - recent.length;
      delta = [...recent, ...required].sort((a, b) => a.id - b.id);
      const pins = this.listPins();
      handoff = `[room]: Current project · ${this.opts.cwd}. Treat earlier project paths and commits as history.\n` +
        (omitted ? `Handoff omits ${omitted} older entries. ${this.withTools.has(name) ? "Full history is available via show." : "The room retains the full history."}\n` : "") +
        (pins.length ? `Human-pinned notes\n${pins.map((p) => `- #${p.id}: ${p.text}`).join("\n")}\n` : "");
    }
    const instructions = buildPreamble({
      seat: config,
      seats: this.opts.seats,
      joined: this.joinedNames,
      human: this.opts.human,
      promptsForwarded: config.adapter === "acp" && !(config.deny?.includes("*") || config.allow?.includes("*")),
      branch: this.state.branch,
      desk: this.state.desks?.[name],
      linked: this.linked,
      landCheck: this.state.landCheck ?? undefined,
      tools: this.withTools.has(name),
      server: this.withTools.get(name),
      wake: this.state.wake,
      skills: this.withTools.has(name) ? this.sharedSkills.length : 0,
      topics: this.withTools.has(name) ? topicSummary(this.sharedSkills) : undefined,
      skillHints: this.withTools.has(name) ? this.skillPinsFor(name).hints : undefined,
    });
    // A resumed seat keeps the instructions its session began with; when the room's have changed since, it gets the new ones.
    // Hashed without the skill count, which moves whenever a skill is installed anywhere.
    const hash = createHash("sha1").update(instructions.replace(/shares \d+ skills?/g, "shares skills")).digest("hex").slice(0, 12);
    const had = this.state.preambles?.[name];
    (this.state.preambles ??= {})[name] = hash;
    const preamble = first
      ? instructions + "\n\n---\n\n"
      : had !== hash
        ? `[room]: The room's instructions have changed since your session began. They are now:\n\n${instructions}\n\n---\n\n`
        : "";
    // Close a long startup transcript with trusted references, never a copy
    // of participant text or an inferred task from a startup hook.
    const orient = !!preamble || !this.prompted.has(name);
    this.prompted.add(name);
    const humanId = orient || wake ? request?.id : undefined;
    const numbered = handoff || (humanId && wake && humanId !== wake.id) ? true : wake?.id ?? humanId;
    const rendered = renderDelta(delta, name, [this.opts.human, "room"], this.lease ? this.state.contextIds?.[name] : undefined,
      this.freshSessions.has(name), numbered, this.transcript.entries);
    const focus = [
      wake ? `this turn follows ${wake.reason === "direct" ? "direct post" : wake.reason} #${wake.id}.` : "",
      humanId && humanId !== wake?.id ? `The human started this thread with #${humanId}.` : "",
      orient ? `Reply as ${name} within ${this.opts.human}'s current limits.` : "",
    ].filter(Boolean).join(" ");
    const note = !parallel
      ? ""
      : this.useDesks
        ? "[room]: Parallel round: every seat answers at once, each in its own desk.\n\n"
        : "[room]: Parallel discussion round: every seat answers at once and file changes are refused this round.\n\n";
    const desk = this.deskNotes.get(name);
    this.deskNotes.delete(name);
    const cut = [this.cutNotes.get(name), this.modNotes.get(name)].filter(Boolean).join("\n\n");
    this.cutNotes.delete(name);
    this.modNotes.delete(name);
    return (
      preamble +
      (handoff ? `${handoff}\n---\n\n` : "") +
      note +
      (cut ? `${cut}\n\n` : "") +
      reminders(sharedEntries(this.transcript.entries.filter(e => e.action)), name, delta) +
      (rendered || `[room]: Your turn. Reply ${PASS} if you have nothing to add.`) +
      (desk ? `\n\n${desk}` : "") +
      (focus ? `\n\n[room]: ${wake ? name + ", " : ""}${focus}` : "")
    );
  }

  private async collectTurn(
    name: string,
    prompt: string,
    emit: (ev: SeatEvent) => void,
    timeoutMs = this.opts.turnTimeoutMs ?? 10 * 60_000,
  ): Promise<TurnResult> {
    const seat = this.seats.get(name);
    if (!seat) throw new Error(`no such seat: ${name}`);
    const result: TurnResult = { text: "", stopReason: "end_turn", activity: new Activity() };
    this.active.add(name);
    // Once the turn is over (timed out included), anything its reader still yields is dropped.
    let open = true;
    // Do not paint a pass token as a seat message while it streams. A real reply
    // that starts with the same characters is released as soon as it differs.
    let pendingText = "";
    let pendingEvents: SeatEvent[] = [];
    let showingText = false;
    const couldBePass = (text: string): boolean => {
      const candidate = text.trimStart().toLowerCase();
      return !candidate || PASS.startsWith(candidate) || (candidate.startsWith(PASS) && !candidate.slice(PASS.length).trim());
    };
    const flushPending = (isPass: boolean) => {
      for (const pending of pendingEvents) {
        if (!isPass || pending.type !== "text") emit(pending);
      }
      pendingEvents = [];
      pendingText = "";
      showingText = true;
    };
    try {
      await withTimeout(
        (async () => {
          for await (const ev of seat.prompt(prompt)) {
            if (!open) return;
            result.activity.observe(ev);
            if (ev.type === "text") {
              result.text += ev.text;
              if (showingText) emit(ev);
              else {
                pendingEvents.push(ev);
                pendingText += ev.text;
                if (!couldBePass(pendingText)) flushPending(false);
              }
            } else {
              if (ev.type === "stop") {
                result.stopReason = ev.stopReason;
                if (pendingEvents.length) flushPending(PASS_REPLY.test(pendingText.trim()));
                emit(ev);
              } else if (!showingText && pendingEvents.length) {
                pendingEvents.push(ev);
              } else {
                emit(ev);
              }
            }
          }
        })(),
        timeoutMs,
        `${name}: turn timed out`,
      );
    } catch (err) {
      await seat.cancel();
      result.failure = describeError(err);
    } finally {
      open = false;
      this.active.delete(name);
    }
    if (pendingEvents.length) flushPending(PASS_REPLY.test(result.text.trim()));
    return result;
  }

  /**
   * Append the turn's outcome to the transcript and note the session id. A
   * failed turn is the room's note, not the seat's message: harnesses often
   * stream their error as reply text first ("You've hit your session
   * limit"), and the other seats must not read that as the seat speaking.
   * Text streamed before a real failure is kept in the note, quoted.
   */
  private recordTurn(name: string, r: TurnResult): Entry {
    const reply = r.text.trim();
    const steps = r.activity.used ? { seat: name, items: r.activity.steps() } : undefined;
    const sid = this.seats.get(name)?.sessionId;
    if (sid) this.state.sessions[name] = sid;
    if (r.failure) {
      const failure = r.failure.replace(/\s+/g, " ").trim();
      this.opts.ui.status(`${this.label(name)} turn failed: ${failure}`);
      this.noteFailure(name, failure);
      const partial = reply && !failure.includes(reply.replace(/\s+/g, " "))
        ? `\nWhat it wrote before failing:\n${neutralizeLabels(reply)}`
        : "";
      return this.transcript.append("room", "system", `${name}'s turn failed: ${failure}${partial}`, steps);
    }
    this.lastFailure.delete(name);
    const by = this.interrupted.get(name);
    if (by && r.stopReason === "cancelled") {
      // Cut short by the human: what it had written stays, marked, and its tags wake nobody.
      this.cutNotes.set(name, `[room]: ${by} interrupted your last turn to say something. Read it first; pick your work back up only if it still stands.`);
      if (PASS_REPLY.test(reply)) return this.transcript.append("room", "system", `${name} was interrupted by ${by}.`, steps);
      return reply
        ? this.transcript.append(name, "message", `${reply}\n\n(interrupted by ${by})`, steps, this.state.contextIds?.[name])
        : this.transcript.append("room", "system", `${name} was interrupted by ${by}.`, steps);
    }
    if (!this.withTools.has(name) && r.stopReason === "end_turn" && reply.startsWith("[coordinate] /")) {
      let messages: SharedMessage[] | undefined;
      try {
        // Validate both halves of an ack/result pair before recording either.
        messages = finalActions(reply)?.map(args => this.prepare(args, name));
      } catch (err) {
        this.opts.ui.status(`${name} coordination declined: ${(err as Error).message}`);
        return this.transcript.append(name, "message", reply, steps, this.state.contextIds?.[name]);
      }
      if (messages) {
        let entry!: Entry;
        for (const message of messages) {
          entry = this.recordAction(message, name, message === messages.at(-1) ? steps : undefined);
          this.opts.ui.status(`${name} recorded ${message.action!.kind} #${entry.id}`);
        }
        return entry;
      }
    }
    return !reply || PASS_REPLY.test(reply) || r.stopReason === "cancelled"
      ? this.transcript.append(name, "pass", "", steps, this.state.contextIds?.[name])
      : this.transcript.append(name, "message", reply, steps, this.state.contextIds?.[name], undefined, this.replyRouting(name, reply));
  }

  /** Bench a seat whose failures will not clear by themselves. */
  private noteFailure(name: string, failure: string): void {
    const prev = this.lastFailure.get(name);
    const count = prev?.error === failure ? prev.count + 1 : 1;
    this.lastFailure.set(name, { error: failure, count });
    const now = BENCH_NOW.test(failure);
    if (!now && count < 2) return;
    this.benched.add(name);
    const why = now ? "its harness says to wait or log in" : "it failed twice with the same error";
    this.opts.ui.status(`${name} is benched: ${why}. @${name} or /unbench ${name} brings it back`);
    this.transcript.append("room", "system", `${name} sits out until ${this.opts.human} brings it back.`);
    for (const t of this.threads) t.queue.splice(0, t.queue.length, ...t.queue.filter((s) => s !== name));
  }

  async runTurn(
    name: string,
    how: { emit?: (ev: SeatEvent) => void; parallel?: boolean; cancelled?: () => boolean; after?: Promise<void>; requestId?: number; triggers?: WakeEvent[] } = {},
  ): Promise<Entry | undefined> {
    const { ui } = this.opts;
    if (!this.seats.has(name)) throw new Error(`no such seat: ${name}`);
    if (this.useDesks) await this.syncDesk(name);
    const headBefore = this.useGit ? await headSha(this.opts.cwd).catch(() => undefined) : undefined;
    // A cancel that came during the git work above: the seat never starts.
    if (how.cancelled?.() || this.stopped) {
      this.noteWake(name, how.triggers?.at(-1), "cancelled");
      return undefined;
    }
    const wake = how.triggers && this.pendingTrigger(name, how.triggers);
    if (how.triggers && !wake) {
      this.noteWake(name, how.triggers.at(-1), "superseded");
      return undefined;
    }
    if (wake && this.hub && !this.hub.allowNativeTurn(managedSeat(name).id, wake)) {
      this.noteWake(name, wake, "limited");
      ui.status(`Joined participants reached the wake limit for ${name}. Post #${wake.id} stays unread. Use /wake ${name} to continue.`);
      return undefined;
    }
    this.noteWake(name, wake, "running");
    const prompt = this.buildPrompt(name, Boolean(how.parallel), how.requestId, wake);
    const snapshot = this.transcript.last;
    this.reading.set(name, snapshot);
    this.posts.delete(name);
    const result = await this.collectTurn(name, prompt, how.emit ?? ((ev) => ui.seatEvent(name, ev)));
    this.noteWake(name, wake, result.failure ? "failed" : result.stopReason === "end_turn" ? "turn finished" : result.stopReason ?? "ended");
    await how.after;
    const entry = this.recordTurn(name, result);
    if (displayPass(entry, result)) ui.pass?.(name);
    this.state.cursors[name] = this.seenThrough(name, Math.max(snapshot, this.reading.get(name) ?? 0));
    this.reading.delete(name);

    if (this.useDesks) {
      await this.closeTurn(name, entry, result.text);
    } else if (this.useGit) {
      try {
        const commit = await commitTurn(this.opts.cwd, name, `${name}: turn ${entry.id}\n\n${result.text.trim().slice(0, 400)}`);
        if (commit) {
          const line = `${name} committed ${commit.sha}: ${commit.stat} (${fileList(commit.files)})`;
          ui.status(line);
          this.transcript.append("room", "commit", line);
        }
        // The preamble says not to; note it when a seat commits anyway, so history stays explainable.
        const headAfter = await headSha(this.opts.cwd);
        if (headBefore && headAfter !== headBefore && !commit) {
          const line = `${name} committed directly: ${headAfter} ${await headSubject(this.opts.cwd)}`;
          ui.status(line);
          this.transcript.append("room", "system", line);
        }
      } catch (err) {
        ui.status(`${name}: commit failed: ${(err as Error).message}`);
      }
    }
    this.saveState();
    return entry;
  }

  private withTrunk<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.trunkLock.then(fn, fn);
    this.trunkLock = run.catch(() => undefined);
    return run;
  }

  /**
   * Before a seat's turn: bring the trunk into its desk, so it builds on
   * everyone's work. A conflict is left to the seat, which owns its desk.
   */
  private async syncDesk(name: string): Promise<void> {
    const desk = this.state.desks?.[name];
    const trunk = this.state.branch;
    if (!desk || !trunk) return;
    try {
      // Nothing merges into a desk on its own: the seat is told what is new and merges when it is ready.
      const behind = await commitsAhead(desk.path, "HEAD", trunk);
      if (behind > 0) {
        const log = await logRange(desk.path, `HEAD..${trunk}`, 5);
        this.deskNotes.set(
          name,
          `[room]: ${trunk} has ${behind} commit${behind === 1 ? "" : "s"} your branch does not:\n${log}` +
            `${behind > 5 ? `\n… and ${behind - 5} more` : ""}\n` +
            `\`git merge ${trunk}\` when you are ready to build on them (commit or stash your own work first).`,
        );
      }
    } catch (err) {
      this.opts.ui.status(`${name}: could not check its desk against ${trunk}: ${(err as Error).message}`);
    }
  }

  /**
   * After a seat's turn: its work stays on its desk as it left it,
   * committed or not. `[land]` commits what is left, as the seat, and merges
   * its branch into the trunk.
   */
  private async closeTurn(name: string, entry: Entry, text: string): Promise<void> {
    const desk = this.state.desks?.[name];
    if (!desk) return;
    if (wantsLand(text)) {
      try {
        await commitTurn(desk.path, name, `${name}: turn ${entry.id}\n\n${text.trim().slice(0, 400)}`);
      } catch (err) {
        this.opts.ui.status(`${name}: could not commit its desk: ${(err as Error).message}`);
        if (err instanceof MidMergeError) {
          this.transcript.append("room", "system", `${name}'s work did not land: ${err.message}.`);
          this.saveState();
          return;
        }
      }
      await this.mergeDesk(name);
    }
    this.saveState();
  }

  /** Merge a seat's branch into the trunk. A conflict leaves the work on its desk, and says so. */
  private async mergeDesk(name: string, o: { force?: boolean } = {}): Promise<void> {
    const desk = this.state.desks?.[name];
    const trunk = this.state.branch;
    if (!desk || !trunk) return;
    const { ui } = this.opts;
    this.pendingLands.delete(name);
    // The gate: the room's check has to pass in the desk before anything reaches the trunk.
    const check = this.state.landCheck;
    if (check && !o.force && (await commitsAhead(this.opts.cwd, trunk, desk.branch).catch(() => 0)) > 0) {
      ui.status(`${name}: running the landing check (${check})`);
      const r = await runCheck(desk.path, check);
      if (!r.ok) {
        const line = `${name}'s work did not land: the check \`${check}\` failed (${r.code ?? "error"}, ${r.seconds}s); it stays on ${desk.branch}`;
        ui.status(line);
        this.transcript.append("room", "system", `${line}\n${r.tail}`);
        this.deskNotes.set(
          name,
          `[room]: Your landing was refused: \`${check}\` failed in your desk:\n\`\`\`\n${r.tail}\n\`\`\`\nFix it and land again.`,
        );
        return;
      }
      ui.status(`${name}: the check passed (${r.seconds}s)`);
    }
    try {
      await this.withTrunk(async () => {
        const r = await mergeRef(this.trunkDir, desk.branch, name);
        if (r.status === "merged") {
          const line = `${name} landed ${r.commits} commit${r.commits === 1 ? "" : "s"} on ${trunk} (${r.sha}): ${r.stat} (${fileList(r.files)})`;
          ui.status(line);
          this.transcript.append("room", "commit", line);
          await this.noteAhead();
        } else if (r.status === "busy") {
          // Queued: it lands by itself once the trunk is free.
          this.pendingLands.add(name);
          const why = r.merging ? `the trunk is mid-merge (${fileList(r.files)})` : `the trunk has uncommitted changes (${fileList(r.files)})`;
          const line = `${name}'s work is waiting to land: ${why}; it lands by itself once that is finished`;
          ui.status(line);
          this.transcript.append("room", "system", line);
        } else if (r.status === "conflict") {
          const line = `${name}'s work conflicts with ${trunk} in ${fileList(r.files)}; it stays on ${desk.branch} until ${name} merges ${trunk} into it`;
          ui.status(line);
          this.transcript.append("room", "system", line);
        } else {
          ui.status(`${name} has nothing to land: ${trunk} already has its work`);
        }
      });
    } catch (err) {
      ui.status(`${name}: could not land its work: ${(err as Error).message}`);
    }
  }

  /** Landings that found the trunk busy, tried again once it is free. */
  private async retryLands(): Promise<void> {
    // One retry at a time: seats starting together must not land the same desk twice.
    if (this.retrying) return this.retrying;
    this.retrying = (async () => {
      if (!this.pendingLands.size || (await midMerge(this.trunkDir))) return;
      for (const name of [...this.pendingLands]) {
        if (this.active.has(name) || !this.pendingLands.has(name)) continue;
        await this.mergeDesk(name);
      }
    })().finally(() => (this.retrying = undefined));
    return this.retrying;
  }
  private retrying?: Promise<void>;

  /** The human's `/land`: commit what the seat left on its desk, as the seat, and merge it now. */
  async land(name: string, o: { force?: boolean } = {}): Promise<boolean> {
    const desk = this.state.desks?.[name];
    if (!desk) return false;
    if (this.active.has(name)) throw new Error(`${name} is mid-turn; land it after`);
    await commitTurn(desk.path, name, `${name}: uncommitted work`).catch((err: unknown) => {
      if (err instanceof MidMergeError) throw new Error(`${name}'s desk: ${err.message}`);
    });
    this.transcript.append("room", "system", `${this.opts.human} landed ${name}'s work${o.force ? " (skipping the check)" : ""}.`);
    await this.mergeDesk(name, o);
    this.saveState();
    return true;
  }

  /** Commits on a seat's desk that the trunk does not have yet. */
  async unlanded(name: string): Promise<number> {
    const desk = this.state.desks?.[name];
    const trunk = this.state.branch;
    if (!desk || !trunk) return 0;
    return commitsAhead(this.opts.cwd, trunk, desk.branch).catch(() => 0);
  }

  // ---- the trunk and your branch ----

  /** Where the trunk is checked out: its own worktree with desks, else your directory. */
  get trunkDir(): string {
    return this.useDesks ? join(this.worktreeDir, "trunk") : this.opts.cwd;
  }

  /**
   * The trunk gets its own worktree, cut from the branch your checkout is on,
   * which the room remembers as its base. Your checkout is never switched.
   */
  private async openTrunk(): Promise<void> {
    const cwd = this.opts.cwd;
    const branch = this.state.branch ?? `room/${this.branchToken}`;
    const head = await revParse(cwd, "HEAD");
    if (!head) {
      throw new ConfigError(
        `this repository has no commits yet, and desks branch from one. Make a first commit (git commit --allow-empty -m init) and open the room again, or use --no-desks.`,
      );
    }
    const current = await currentBranch(cwd);
    if (current === branch) {
      throw new ConfigError(
        `your checkout is on ${branch}, the room's trunk (rooms before this version checked it out in your directory). ` +
          `Check out your own branch (git checkout ${this.state.base?.branch ?? "<your branch>"}) and open the room again.`,
      );
    }
    this.state.base ??= { branch: current === "HEAD" ? undefined : current, sha: head };
    this.state.branch = branch;
    if (this.lease) assertManagedWorktreePath(this.lease.record, this.lease.episode, this.trunkDir);
    await ensureWorktree(cwd, this.trunkDir, branch, this.state.base.sha);
  }

  /**
   * Bring your branch into the trunk when it has moved: fast-forward, or a
   * clean merge. A conflict, or a branch that was rewritten, is left to you,
   * and said once. Desks are never touched: their seats are told.
   */
  private async syncBase(): Promise<void> {
    const base = this.state.base;
    if (!this.useDesks || !base?.branch) return;
    const { ui } = this.opts;
    const tip = await revParse(this.opts.cwd, base.branch);
    if (!tip) {
      if (base.seen !== "gone") ui.status(`your branch ${base.branch} is gone; the trunk carries on from where it was`);
      base.seen = "gone";
      this.saveState();
      return;
    }
    // Up to date, unless a merge is still owed: a conflict is retried every turn until it goes in.
    if (tip === base.seen && !base.conflict) return;
    const known = base.seen && base.seen !== "gone" ? base.seen : base.sha;
    const settle = (conflict?: string) => {
      base.seen = tip;
      base.conflict = conflict;
      this.saveState();
    };
    if (await isAncestor(this.trunkDir, tip, "HEAD")) return settle();
    if (tip !== base.conflict && !(await isAncestor(this.opts.cwd, known, tip))) {
      const line = `your branch ${base.branch} was rewritten (rebased or reset) since the room last saw it; the room will not merge it. To bring it in: cd ${this.trunkDir} && git merge ${base.branch}`;
      ui.status(line);
      this.transcript.append("room", "system", line);
      return settle();
    }
    await this.withTrunk(async () => {
      const r = await mergeRef(this.trunkDir, base.branch!, this.opts.human);
      if (r.status === "busy") {
        // You are resolving something in the trunk: leave it, and try again next turn.
        if (base.conflict !== `busy:${tip}`) {
          ui.status(
            r.merging
              ? `the trunk is mid-merge (${fileList(r.files)}); your ${base.branch} comes in once you finish there`
              : `the trunk has uncommitted changes (${fileList(r.files)}); your ${base.branch} comes in once they are committed or undone (in ${this.trunkDir})`,
          );
        }
        base.conflict = `busy:${tip}`;
        this.saveState();
        return;
      }
      if (r.status === "conflict") {
        // Said once per tip of your branch; retried quietly until it merges.
        if (base.conflict !== tip) {
          const line =
            `${this.opts.human}'s ${base.branch} conflicts with ${this.state.branch} in ${fileList(r.files)}, so the room did not bring it in. ` +
            `To resolve: cd ${this.trunkDir} && git merge ${base.branch}`;
          ui.status(line);
          this.transcript.append("room", "system", line);
        }
        return settle(tip);
      }
      if (r.status === "merged") {
        const line = `${this.opts.human}'s ${base.branch} came into ${this.state.branch}: ${r.commits} commit${r.commits === 1 ? "" : "s"}, ${r.stat} (${fileList(r.files)})`;
        ui.status(line);
        this.transcript.append("room", "commit", line);
      }
      settle();
    });
  }

  /** Say when your checkout has uncommitted changes, which seats cannot see; once per set of files. */
  private async checkDirty(): Promise<void> {
    const files = await dirtyFiles(this.opts.cwd);
    const key = files.join("\n");
    if (key === this.lastDirty) return;
    this.lastDirty = key;
    if (files.length) this.opts.ui.status(`your checkout has uncommitted changes (${fileList(files)}); seats see only what you commit`);
  }

  /** After a landing: how far the trunk is ahead of your branch. */
  private async noteAhead(): Promise<void> {
    const base = this.state.base?.branch;
    if (!base || !this.state.branch) return;
    const ahead = await commitsAhead(this.opts.cwd, base, this.state.branch).catch(() => 0);
    if (ahead > 0) this.opts.ui.status(`${this.state.branch} is ${ahead} commit${ahead === 1 ? "" : "s"} ahead of your ${base}; /sync brings them into it`);
  }

  /** `/sync`: fast-forward your branch to the trunk, when it is checked out and nothing is in the way. */
  async syncOut(): Promise<string> {
    const base = this.state.base?.branch;
    const trunk = this.state.branch;
    if (!this.useDesks || !base || !trunk) return "sync needs a room with desks, opened from a branch";
    await this.syncBase();
    const current = await currentBranch(this.opts.cwd);
    if (current !== base) return `your checkout is on ${current}, not ${base}; check out ${base}, or merge ${trunk} yourself`;
    const ahead = await commitsAhead(this.opts.cwd, base, trunk);
    if (ahead === 0) return `${base} already has everything on ${trunk}`;
    if (await fastForward(this.opts.cwd, trunk)) {
      this.state.base!.seen = await revParse(this.opts.cwd, base);
      this.saveState();
      return `${base} now has the room's work: ${ahead} commit${ahead === 1 ? "" : "s"} from ${trunk}`;
    }
    const dirty = await dirtyFiles(this.opts.cwd);
    return dirty.length
      ? `your uncommitted changes are in the way (${fileList(dirty)}); commit or stash them and /sync again`
      : `${base} and ${trunk} have both moved; merge it yourself: git merge ${trunk}`;
  }

  /**
   * Running the room from a build of this very repo? Say when the trunk lacks
   * the commit it was built from: seats would be editing older source than
   * the code that runs them.
   */
  private async checkBuild(): Promise<void> {
    const stamp = buildStamp();
    if (!stamp?.sha || !this.state.branch) return;
    const top = await topLevel(this.opts.cwd);
    if (!top || top !== stamp.toplevel) return;
    if (await isAncestor(this.opts.cwd, stamp.sha, this.state.branch)) return;
    this.opts.ui.status(
      `this room runs a build from ${stamp.sha.slice(0, 7)}${stamp.branch ? ` (${stamp.branch})` : ""}, which ${this.state.branch} does not have: ` +
        `seats editing the room's own code would edit older source`,
    );
  }

  /** Commit the working tree as the human, if dirty, so seat commits contain only seat changes. */
  private async commitHumanChanges(why: string): Promise<void> {
    try {
      const commit = await commitTurn(this.opts.cwd, this.opts.human, `${this.opts.human}: ${why}`);
      if (commit) {
        const line = `${this.opts.human} committed ${commit.sha}: ${commit.stat} (${fileList(commit.files)})`;
        this.opts.ui.status(line);
        this.transcript.append("room", "commit", line);
      }
    } catch (err) {
      this.opts.ui.status(`commit of ${this.opts.human}'s changes failed: ${(err as Error).message}`);
    }
  }

  get skillLibrary(): SkillLibrary {
    return this.opts.skillLibrary ??= new SkillLibrary({ cwd: this.opts.cwd, active: this.opts.skills ?? [] });
  }

  get sharedSkills(): Skill[] { return this.opts.skillLibrary?.active ?? this.opts.skills ?? []; }

  private skillPinsFor(name: string) {
    return resolveSkillPins(this.sharedSkills, this.configOf(name).skillPins ?? []);
  }

  // ---- shared coordination, backed by the native transcript ----

  private people(): Person[] {
    return [{ id: HOST, name: this.opts.human }, ...this.seatNames.map(managedSeat), ...(this.hub?.connected() ?? [])];
  }

  private prepare(args: Record<string, unknown>, seat?: string) {
    const actor = seat ? managedSeat(seat) : { id: HOST, name: this.opts.human };
    return actionMessage(this.transcript.last + 1, args, actor, this.people(), sharedEntries(this.transcript.entries), this.listPins());
  }

  private recordAction(m: SharedMessage, seat?: string, steps?: Entry["steps"]) {
    const entry = this.transcript.append(m.from, "message", m.text, steps, seat ? this.state.contextIds?.[seat] : undefined, m.re, m);
    if (m.re && (m.action?.kind === "replace" || m.action?.kind === "release")) {
      const pins = this.listPins();
      if (pins.some(p => p.id === m.re)) this.savePins(pins.filter(p => p.id !== m.re));
    }
    if (m.re && (m.action?.kind === "cancel" || m.action?.kind === "assign")) {
      for (const t of [...this.parked, ...this.threads]) {
        for (const [target, events] of t.triggers) {
          const kept = events.filter(e => e.id !== m.re &&
            !(e.reason === "result" && this.transcript.entries.findLast(p => p.id === e.id)?.re === m.re));
          if (kept.length === events.length) continue;
          this.noteWake(target, events.findLast(e => !kept.includes(e)), "superseded");
          if (kept.length) t.triggers.set(target, kept);
          else {
            t.triggers.delete(target);
            t.queue = t.queue.filter(n => n !== target);
            t.held = t.held.filter(n => n !== target);
          }
        }
      }
    }
    return entry;
  }

  /** Only the operator command path calls this. Agent calls always use the
   * endpoint's own identity and the existing seat-to-seat scheduler. */
  coordinate(args: Record<string, unknown>): { message: SharedMessage; done: Promise<RoundResult> } {
    const message = this.prepare(args);
    this.recordAction(message);
    const { targets, event } = directedPlan(message, this.seatNames.map(managedSeat), this.transcript.entries);
    for (const seat of targets) {
      if (this.benched.has(seat)) this.unbench(seat);
      if (this.background.has(seat)) {
        this.noteWake(seat, event, "background");
        this.opts.ui.status(`${seat} is in the background. @${seat}! to interrupt.`);
      }
    }
    const wanted = targets.filter(s => !this.background.has(s));
    if (wanted.length) {
      if (this.useDesks) void this.checkDirty();
      return { message, done: this.startThread(wanted, false, message.id, event) };
    }
    return { message, done: Promise.resolve({ cancelled: false }) };
  }

  // ---- the room's MCP tools, called by a seat mid-turn ----

  private checkReply(re?: number): void {
    if (re !== undefined && !resolveReply(replyId(re), id => this.transcript.entries.find(e => e.id === id)))
      throw new Error(`no transcript entry #${re} to reply to`);
  }

  private toolsFor(): RoomTools {
    return {
      inbox: (seat) => this.inbox(seat),
      preview: (seat) => this.preview(seat),
      pins: () => this.listPins().map(p => `#${p.id} ${p.text}`).join("\n") || "No pinned notes.",
      who: (seat) => this.who(seat),
      history: (_seat, args) => this.history(args),
      coordinate: (seat, args) => this.post(seat, args),
      post: (seat, text, re) => this.post(seat, text, re),
      status: (seat) => this.status(seat),
      show: (seat, args) => this.show(args),
      diff: (seat, args) => this.diffFor(seat, args.seat ?? seat),
      skills: (seat, args) => {
        const pins = this.skillPinsFor(seat);
        const listing = describeSkills(this.sharedSkills, args, pins.skills);
        if (args.path || args.query || args.summary || args.harness || args.marketplace || args.offset) return listing;
        const hints = pins.hints;
        return hints.length ? `${hints.join("\n")}\n${listing}` : listing;
      },
      skill: (_seat, name, source, details) => {
        const skill = resolveTopicSkill(this.sharedSkills, name, source);
        return details ? readSkill(skill) : `${skill.name} · ${topicOf(skill)} (${skill.harness})\n\n${readSkillBody(skill)}`;
      },
      skillMarket: (_seat, args) => {
        const found = this.skillLibrary.market(args);
        const packages = this.skillLibrary.packages(args).slice(args.offset ?? 0, (args.offset ?? 0) + 20);
        const packageText = packages.length ? "\nRemote packages (human: /skill-market fetch <id> to inspect their skills):\n" + packages.map(p => `${p.name}: ${p.description.slice(0,160)}; id=${p.id}; source=${p.harness}:${p.marketplace}`).join("\n") : "";
        // Marketplace descriptions are search data, not activated skill instructions.
        return "Marketplace catalog (not imported). Ask the human to add a result with /skill-market add <id>.\n<marketplace_data>\n" +
          (searchSkills(found, args.query, 40, args) + packageText).replace(/</g, "&lt;").replace(/>/g, "&gt;") + "\n</marketplace_data>";
      },
    };
  }

  private cursor(seat: string): number {
    return this.reading.get(seat) ?? this.state.cursors[seat] ?? 0;
  }

  history(args: HistoryOptions): string {
    const page = historyPage(sharedEntries(this.transcript.entries), args);
    return (render(page.messages) || "No entries in that range.") + continuation(page, args);
  }

  preview(name?: string): string {
    const messages = sharedEntries(this.transcript.entries);
    const names = [...this.seatNames, ...this.joinedNames];
    const seats = name ? names.filter(n => n.toLowerCase() === name.replace(/^@/, "").toLowerCase()) : names;
    if (!seats.length) throw new Error("Choose a seat from /who");
    return seats.map(s => {
      const pending = this.hub && !this.seatNames.includes(s) ? this.hub.pendingForGuest(s) : pendingFor(messages, managedSeat(s), this.cursor(s));
      const more = pending.length > 20 ? ` (first 20, continue with /history after ${pending[19].id})` : "";
      return `${s} · ${pending.length} pending${more}\n` + (render(annotated(messages, pending.slice(0, 20))) || "Nothing new.");
    }).join("\n\n");
  }

  /** What others said since the seat last read; marks it read, so its next turn does not repeat it. */
  private inbox(seat: string): string {
    const from = this.cursor(seat);
    const news = this.transcript.since(from).filter((e) => e.from !== seat);
    if (this.reading.has(seat)) this.reading.set(seat, this.transcript.last);
    const text = renderDelta(news, seat, [this.opts.human, "room"], undefined, undefined, undefined, this.transcript.entries);
    return text || "Nothing new.";
  }

  /** Post now, mid-turn. Tags on its first or last line wake seats as a reply's would. */
  private async post(seat: string, input: string | Record<string, unknown>, re?: number): Promise<string> {
    if (!this.active.has(seat)) throw new Error("post works during your turn only; reply normally instead");
    let message = typeof input === "string" ? undefined : this.prepare(input, seat);
    const text = typeof input === "string" ? input : message!.text;
    if (message) re = message.re;
    this.checkReply(re);
    if (PASS_REPLY.test(text.trim())) return "Not posted: passing is for your final reply.";
    const limit = this.opts.postLimit ?? 3;
    const gap = this.opts.postGapMs ?? 5000;
    const prior = this.posts.get(seat);
    const mine = prior ?? { count: 0, at: 0, text: "" };
    const key = message ? JSON.stringify([re, text]) : text;
    if (key === mine.text) throw new Error("Not posted: you just posted that.");
    if (mine.count >= limit) {
      const refused = `Not posted: ${limit} posts a turn is the limit. Put the rest in your final reply.`;
      if (!this.moderator) throw new Error(refused);
      const v = await this.moderator.decide({ kind: "post", from: seat, detail: `${mine.count} posts this turn (limit ${limit})`, recent: this.recent(), text });
      const line = `moderator (${v.by}): ${v.verdict} a post from ${seat} past its limit: ${v.reason}`;
      this.transcript.append("room", "system", line);
      this.opts.ui.status(line);
      if (v.verdict === "hold") throw new Error(`${refused} (The moderator held it: ${v.reason})`);
      if (!this.active.has(seat) || this.posts.get(seat) !== prior) throw new Error("Turn or post changed while waiting. Check status first.");
      // IDs, ownership and supersession can change during moderation.
      if (typeof input !== "string") message = this.prepare(input, seat);
    }
    const wait = mine.at + gap - Date.now();
    if (wait > 0) throw new Error(`Not posted: one post every ${Math.round(gap / 1000)}s; try again in ${Math.ceil(wait / 1000)}s, or keep working.`);
    const entry = message ? this.recordAction(message, seat)
      : this.transcript.append(seat, "message", text, undefined, this.state.contextIds?.[seat], re, this.replyRouting(seat, text, re));
    this.posts.set(seat, { count: mine.count + 1, at: Date.now(), text: key });
    const { ui } = this.opts;
    const display = re !== undefined ? `#${entry.id} ↳ #${re} ${text}` : message ? `#${entry.id} ${text}` : text;
    if (ui.posted) ui.posted(seat, display);
    else ui.status(`${seat} posted: ${display}`);
    this.routeEntry(seat, entry);
    if (message) return receipt(message);
    return re === undefined ? "Posted." : `Posted (#${entry.id}, re #${re}).`;
  }

  pickerRoster() {
    return this.hub?.pickerRoster() ?? this.roster(sharedEntries(this.transcript.entries), HOST);
  }

  private roster(messages: SharedMessage[], viewer?: string) {
    const queued = this.queued;
    return this.seatNames.map((s) => {
      const state = this.background.has(s)
        ? "working in the background"
        : this.active.has(s) || this.starting.has(s)
          ? "answering"
          : this.benched.has(s)
            ? "benched"
            : queued.includes(s)
              ? `queued (${queued.indexOf(s) + 1})`
              : "idle";
      const row = managedRosterEntry(messages, s, this.cursor(s), state + (this.muted.has(s) ? ", muted" : ""), this.roleOf(s));
      if (viewer) row.delivery = directDelivery(messages, viewer, managedSeat(s).id, this.cursor(s));
      row.wake = {
        adapter: this.configOf(s).adapter,
        state: this.wakesPaused ? "paused" : this.benched.has(s) ? "benched" : this.background.has(s) ? "background" : "ready",
        last: this.lastWake.get(s),
      };
      return row;
    });
  }

  who(seat?: string): string {
    const roster = this.hub?.who(true) ?? this.roster(sharedEntries(this.transcript.entries));
    return [`- ${this.opts.human} (human)`, ...roster.map(m => rosterLine(m, seat))].join("\n");
  }

  private pinDetails() {
    return pinDetails(this.listPins(), this.transcript.entries, this.opts.human);
  }

  status(seat?: string): string {
    const messages = sharedEntries(this.transcript.entries);
    const cap = this.cap;
    const heading = [
      `Room "${this.opts.name}", ${this.opts.human} is the human.`,
      ...(this.hub ? [`Hybrid access open as ${this.hub.name} · room join ${this.hub.name} --as NAME`] : []),
      `mode ${this.state.mode}; wake ${this.wakeSummary}; ` +
        `seat-to-seat wakes per thread: ${cap === null ? "no limit" : cap}` +
        (this.useDesks ? `; trunk ${this.state.branch}` : "") +
        (this.state.landCheck ? `; landing check: ${this.state.landCheck}` : "") +
        (this.muted.size ? `; muted (untagged messages skip them): ${[...this.muted].join(", ")}` : "") +
        (this.state.base?.conflict
          ? this.state.base.conflict.startsWith("busy:")
            ? `\nthe trunk is mid-merge; ${this.opts.human}'s ${this.state.base.branch} comes in once they finish`
            : `\n${this.opts.human}'s ${this.state.base.branch} conflicts with the trunk and has not come in yet`
          : ""),
    ].join("\n");
    return statusText(heading, messages, this.people(), this.hub?.who(true) ?? this.roster(messages), this.pinDetails(), seat);
  }

  private show(args: { id?: number; from?: string; last?: number; before?: number; after?: number; limit?: number }): string {
    const all = this.transcript.entries;
    let picked: Entry[];
    if (args.id !== undefined) {
      const e = all.find((x) => x.id === args.id);
      if (!e) throw new Error(`no entry ${args.id} (last is ${this.transcript.last})`);
      picked = [e];
    } else {
      const requested = args.limit ?? args.last ?? 5;
      const n = Number.isFinite(requested) ? Math.min(Math.max(1, Math.floor(requested)), 50) : 5;
      const from = args.from?.toLowerCase();
      const filtered = all.filter((e) => (!from || e.from.toLowerCase() === from) && (args.before === undefined || e.id < args.before) && (args.after === undefined || e.id > args.after));
      picked = args.after !== undefined ? filtered.slice(0, n) : filtered.slice(-n);
    }
    if (!picked.length) return "No entries.";
    return picked
      .map((e) => {
        const steps = e.steps?.items.filter((i) => "tool" in i).map((i) => `  tool: ${(i as { tool: string }).tool}`) ?? [];
        const body = e.kind === "pass" ? "(passed)" : neutralizeLabels(e.text);
        return [`#${e.id} [${e.from}]${e.re === undefined ? "" : ` ↳ #${e.re}`} ${e.kind} ${e.ts}`, body, ...steps].join("\n");
      })
      .join("\n\n");
  }

  private async diffFor(caller: string, target: string): Promise<string> {
    const seat = this.seatNames.find((s) => s.toLowerCase() === target.toLowerCase());
    if (!seat) throw new Error(`no seat ${target} (have: ${this.seatNames.join(", ")})`);
    if (!this.useGit) return "The room is not in a git repo; there is nothing to diff against.";
    const cap = (text: string) => (text.length > 30_000 ? `${text.slice(0, 30_000)}\n… (cut at 30000 characters)` : text);
    const desk = this.state.desks?.[seat];
    const trunk = this.state.branch;
    if (desk && trunk) {
      const landed = await diffText(this.opts.cwd, [`${trunk}...${desk.branch}`]);
      const loose = await diffText(desk.path, ["HEAD"]).catch(() => "");
      const parts = [
        landed ? `Committed on ${desk.branch}, not on ${trunk} yet:\n${landed}` : `${seat} has no commits that ${trunk} lacks.`,
        loose ? `Uncommitted in ${seat === caller ? "your" : `${seat}'s`} desk:\n${loose}` : "",
      ].filter(Boolean);
      return cap(parts.join("\n\n"));
    }
    const loose = await diffText(this.opts.cwd, ["HEAD"]);
    return cap(loose ? `Uncommitted in the shared directory (all seats):\n${loose}` : "No uncommitted changes.");
  }

  // ---- permissions and modes, for the REPL ----

  policyOf(seat: string): SeatPolicy {
    return (this.state.policy[seat] ??= emptyPolicy());
  }

  addRule(seat: string, action: Action, pattern: string): void {
    const p = this.policyOf(seat);
    for (const list of [p.allow, p.ask, p.deny]) {
      const i = list.indexOf(pattern);
      if (i >= 0) list.splice(i, 1);
    }
    p[action].push(pattern);
    this.saveState();
  }

  removeRule(seat: string, pattern: string): boolean {
    const p = this.policyOf(seat);
    let removed = false;
    for (const list of [p.allow, p.ask, p.deny]) {
      const i = list.indexOf(pattern);
      if (i >= 0) {
        list.splice(i, 1);
        removed = true;
      }
    }
    this.saveState();
    return removed;
  }

  modesOf(seat: string): Seat["modes"] {
    return this.seats.get(seat)?.modes;
  }

  async setMode(seat: string, modeId: string): Promise<void> {
    const s = this.seats.get(seat);
    if (!s) throw new Error(`no such seat: ${seat}`);
    if (!s.setMode) throw new Error(`${seat} does not support modes`);
    await s.setMode(modeId);
    this.state.modes[seat] = modeId;
    this.saveState();
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = this.stopNow();
    try { await this.stopPromise; }
    finally { this.stopPromise = undefined; }
  }

  private async stopNow(): Promise<void> {
    this.stopped = true;
    try {
      await this.hub?.stop();
      this.hub = undefined;
      const running = [...this.background.values()];
      // A harness that ignores cancel must not hold the room open: a short grace, then stop its process.
      await Promise.all([...this.background.keys()].map((n) => this.stopBackground(n, 3000)));
      const closed = await Promise.allSettled([...this.seats.values()].map((s) => s.stop()));
      await Promise.race([Promise.allSettled(running), new Promise((r) => setTimeout(r, 2000))]);
      await this.mcp?.stop();
      rmSync(join(this.stateDir, "pid"), { force: true });
      this.saveState();
      const failed = closed.find((r): r is PromiseRejectedResult => r.status === "rejected");
      if (failed) throw failed.reason;
      this.lease?.release();
    } catch (err) { this.stopped = false; throw err; }
  }

  private saveState(): void {
    writeFileSync(this.statePath, JSON.stringify(this.state, null, 2) + "\n", { mode: this.lease ? 0o600 : undefined });
    if (this.lease) chmodSync(this.statePath, 0o600);
  }
}
