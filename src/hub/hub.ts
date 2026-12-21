/**
 * A hosted room: sessions already running elsewhere (a Claude Code session,
 * a Grok session) join it through `room mcp`, talk, and go back to their
 * work. Nothing is spawned and nobody's context is copied: members read
 * what is posted and post what they choose to share.
 *
 * The host is one process on 127.0.0.1 with a key in a 0600 file under
 * `~/.config/room/hubs/`; members find it there. Messages are kept in a
 * transcript beside it, so a host restarted under the same name picks up
 * where it left off.
 */
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { acquireProcessClaim, activeProcessClaim, processOwnerStatus, processStamp, type ProcessClaimRelease } from "../process-lock.js";
import { configDir } from "../settings.js";
import { claimWake, finishWake, pendingWake, subscribe, type Subscription, type WakeLog } from "./wake.js";
import type { WakeEvent } from "@kaiser-factorial/room-protocol";

import { HOST, actionMessage, activeHolds, directDelivery, statusText, storedMessage, type Person, type RosterEntry, type SharedMessage as HubMessage } from "../coordination/model.js";
import { replyAudience } from "../coordination/wake.js";
import { hostedEntry, pinDetails, sharedEntry } from "../coordination/managed.js";
import { Transcript, type Entry } from "../transcript.js";
import { acquireManagedRoomLock, hostedBindingPath, managedRoomDir, managedTranscriptPath, readManagedRoom } from "../managed-store.js";
import { readManagedTranscript } from "../history.js";
import { addressedTo, createMessage, tagsIn, readMessage, replyId } from "@kaiser-factorial/room-protocol";
import { annotated, historyPage, short, type HistoryPage as HubHistoryPage } from "../coordination/history.js";
export type { HubMessage, HubHistoryPage };
export { addressedTo, tagsIn } from "@kaiser-factorial/room-protocol";

/** A note pinned by the human, backed by an entry in the shared transcript. */
export interface HubPin {
  id: number;
  text: string;
  at: string;
  author: string;
}

export interface HostedSummary {
  name: string;
  human?: string;
  live: boolean;
  updated: Date;
  bytes: number;
  count: number;
  last?: string;
}

export interface HubInfo {
  managedId?: string;
  name: string;
  port: number;
  key: string;
  pid: number;
  human: string;
  /** Start identity and ownership token of the process that wrote this descriptor. */
  stamp?: string;
  ownerToken?: string;
  /** Optional room purpose shown to sessions on join. */
  topic?: string;
}

export interface JoinReply {
  wakeVersion?: 1;
  token: string; name: string; history: HubMessage[]; pins: HubPin[]; topic?: string;
  cursor?: number; lastId?: number; resumed?: boolean; holds?: HubMessage[]; lease?: string;
}

export interface Batch {
  messages: HubMessage[];
  presence?: number;
  cursor?: number;
  more?: boolean;
  reason?: "post" | "timeout" | "disconnected";
}

interface Member extends Person {
  subscription?: Subscription;
  wakeLog?: WakeLog;
  durable?: boolean;
  role?: string;
  /** Reject a retired process even if it notices another host restart first. */
  lease: string;
  contact: string;
  lastPost?: number;
  name: string;
  harness?: string;
  /** Last message id this member has read. */
  cursor: number;
  joined: string;
}

export interface Peek {
  unread: number;
  /** Unread messages that tag this member (or @all). */
  addressed: number;
  from: string[];
  lastId: number;
  /** The newest unread message, short. */
  preview?: string;
}

export const hubsDir = (env: NodeJS.ProcessEnv = process.env) => join(configDir(env), "hubs");
export const hubFile = (name: string, env: NodeJS.ProcessEnv = process.env) => join(hubsDir(env), `${name}.json`);
export const safeName = (name: string) => /^[\w.-]+$/.test(name) && name !== "." && name !== ".." && name !== "members";
const hubLog = (name: string, env: NodeJS.ProcessEnv) => join(hubsDir(env), name, "transcript.jsonl");
const pinsFile = (name: string, env: NodeJS.ProcessEnv) => join(hubsDir(env), name, "pins.json");
const metaFile = (name: string, env: NodeJS.ProcessEnv) => join(hubsDir(env), name, "meta.json");
const ownerFile = (name: string, env: NodeJS.ProcessEnv) => join(hubsDir(env), name, "owner.json");
const reclaimFile = (name: string, env: NodeJS.ProcessEnv) => join(hubsDir(env), name, "owner.reclaim.json");
const MAX_PINS = 20;
const MAX_PIN_CHARS = 500;

/** The native scheduler owns writes, IDs, permissions and project state.
 * The hub owns only connections and its in-memory view of public entries. */
export interface NativeSource {
  id: string;
  transcript: Transcript;
  seats(): Person[];
  roster(viewer?: string): RosterEntry[];
  pins(): HubPin[];
  append(message: HubMessage): Entry;
}

const visible = (entry: Entry) => entry.kind === "message" || entry.presence === true;

/** Never let credentials or cursors for one conversation address another.
 * Check again under the host ownership lock, even after a CLI preflight. */
export function checkHubBinding(name: string, managedId?: string | null, env = process.env): string | undefined {
  if (!safeName(name)) throw new Error(`Invalid join name "${name}". Use letters, digits, . _ or -`);
  const migrated = migratedRoomId(name, env);
  if (migrated) {
    if (managedId !== undefined && managedId !== migrated)
      throw new Error(`Join name "${name}" belongs to a migrated room. Use room resume ${migrated} --hybrid or choose another name.`);
    return migrated;
  }
  const meta = metaFile(name, env);
  const saved = existsSync(meta) ? JSON.parse(readFileSync(meta, "utf8")) as { managedId?: string } : undefined;
  if (saved?.managedId && saved.managedId !== managedId) {
    throw new Error(`Join name "${name}" belongs to a hybrid room. Use room resume ${saved.managedId} --hybrid-as ${name} or choose another name.`);
  }
  if (managedId !== undefined && (existsSync(hubLog(name, env)) || existsSync(pinsFile(name, env)) ||
      (!saved?.managedId && (saved || existsSync(join(hubsDir(env), name, "seats.json")) || existsSync(hubFile(name, env)))))) {
    throw new Error(`"${name}" already belongs to a hosted room. Choose --hybrid-as with a different name.`);
  }
}

interface Owner { pid: number; stamp?: string; token: string; lockKind?: "sqlite" }

function readOwner(path: string): Owner | undefined {
  try {
    const o = JSON.parse(readFileSync(path, "utf8")) as Owner;
    return Number.isSafeInteger(o.pid) && typeof o.token === "string" ? o : undefined;
  } catch { return undefined; }
}

/** Older hosts use the same hardlink publication for owner and reclaim files. */
function createExclusive(path: string, owner: Owner): boolean {
  const temporary = `${path}.${owner.token}.tmp`;
  writeFileSync(temporary, JSON.stringify(owner), { flag: "wx", mode: 0o600 });
  try {
    try { linkSync(temporary, path); return true; }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw err;
    }
  } finally { rmSync(temporary, { force: true }); }
}

/** A saved PID alone is not evidence that the same room process still owns it. */
export function liveHub(info: HubInfo, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!safeName(info.name) || !info.stamp || !info.ownerToken || processOwnerStatus(info) !== "live") return false;
  const owner = readOwner(ownerFile(info.name, env));
  return owner?.pid === info.pid && owner.stamp === info.stamp && owner.token === info.ownerToken
    && activeProcessClaim(join(hubsDir(env), info.name), "host");
}

/** Challenge the endpoint with its saved key, including older hosts without stamped descriptors. */
export function probeHub(info: Pick<HubInfo, "port" | "key">, timeoutMs = 1200): Promise<boolean> {
  return new Promise((resolve) => {
    if (!Number.isSafeInteger(info.port) || info.port < 1 || info.port > 65535 || typeof info.key !== "string") return resolve(false);
    const req = request({ host: "127.0.0.1", port: info.port, path: "/api", method: "POST", timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      res.on("error", () => resolve(false));
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        try {
          const answer = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { human?: string; members?: unknown };
          resolve(res.statusCode === 200 && typeof answer.human === "string" && Array.isArray(answer.members));
        } catch { resolve(false); }
      });
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(false));
    req.end(JSON.stringify({ op: "who", key: info.key }));
  });
}

/** Saved hosts remain visible after the process hosting one has exited. */
export function listSavedHubs(env: NodeJS.ProcessEnv = process.env): HostedSummary[] {
  const dir = hubsDir(env);
  if (!existsSync(dir)) return [];
  const names = new Set<string>();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && safeName(entry.name) && entry.name !== "members") names.add(entry.name);
    if (entry.isFile() && entry.name.endsWith(".json") && safeName(entry.name.slice(0, -5))) names.add(entry.name.slice(0, -5));
  }
  return [...names].map((name) => {
    if (existsSync(hostedBindingPath(name, env))) return undefined;
    const info = readHubFile(name, env);
    let savedHuman: string | undefined;
    try {
      const meta = JSON.parse(readFileSync(metaFile(name, env), "utf8"));
      if (meta.managedId) return undefined; // Already listed with its native conversation.
      savedHuman = meta.human;
    }
    catch { /* older rooms have no metadata */ }
    const live = Boolean(info && liveHub(info, env));
    const log = hubLog(name, env);
    const messages = readHostedTranscript(name, env);
    const file = existsSync(log) ? statSync(log) : undefined;
    const meta = metaFile(name, env);
    return {
      name,
      human: info?.human ?? savedHuman,
      live,
      updated: file?.mtime ?? (existsSync(meta) ? statSync(meta).mtime : new Date(0)),
      bytes: file?.size ?? 0,
      count: messages.length,
      last: messages.filter((m) => m.from !== "room").at(-1)?.text.replace(/\s+/g, " ").slice(0, 120),
    };
  }).filter(x => x !== undefined).sort((a, b) => b.updated.getTime() - a.updated.getTime());
}

/** Past rooms checks the keyed endpoint, so PID reuse or unavailable `ps` cannot mislabel a live host. */
export async function listVerifiedHubs(env: NodeJS.ProcessEnv = process.env): Promise<HostedSummary[]> {
  const saved = listSavedHubs(env);
  return Promise.all(saved.map(async (summary) => {
    const info = readHubFile(summary.name, env);
    return { ...summary, live: info ? await probeHub(info) : false };
  }));
}

export function readHostedTranscript(name: string, env: NodeJS.ProcessEnv = process.env): HubMessage[] {
  if (!safeName(name)) throw new Error(`invalid hosted room name "${name}"`);
  const migrated = migratedRoomId(name, env);
  if (migrated) return readManagedTranscript(migrated, env).filter(visible).map(sharedEntry);
  const log = hubLog(name, env);
  if (!existsSync(log)) return [];
  const out: HubMessage[] = [];
  for (const line of readFileSync(log, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const raw = JSON.parse(line);
      const m = readMessage(raw);
      if (m) out.push(storedMessage(m, raw));
    } catch { /* a torn last line */ }
  }
  return out;
}

export function readHostedPins(name: string, env: NodeJS.ProcessEnv = process.env): HubPin[] {
  if (!safeName(name)) throw new Error(`invalid hosted room name "${name}"`);
  const migrated = migratedRoomId(name, env);
  if (migrated) return managedPins(migrated, readManagedTranscript(migrated, env), env);
  try {
    const raw = JSON.parse(readFileSync(pinsFile(name, env), "utf8"));
    if (!Array.isArray(raw)) return [];
    // Older pins lacked an author. Their transcript entry records who pinned
    // them, even if a later host starts the room under a different name.
    const authors = new Map(readHostedTranscript(name, env).map((m) => [m.id, m.from]));
    let savedHuman: string | undefined;
    try { savedHuman = (JSON.parse(readFileSync(metaFile(name, env), "utf8")) as { human?: string }).human; }
    catch { /* old rooms may also lack metadata */ }
    return raw.filter((p) => Number.isSafeInteger(p?.id) && typeof p?.text === "string" && typeof p?.at === "string")
      .slice(-MAX_PINS)
      .map((p) => ({ id: p.id, text: p.text, at: p.at, author: typeof p.author === "string" && p.author ? p.author : authors.get(p.id) ?? savedHuman ?? "human" }));
  } catch { return []; }
}

export function migratedRoomId(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const binding = hostedBindingPath(name, env);
  if (!existsSync(binding)) return;
  const { managedId } = JSON.parse(readFileSync(binding, "utf8"));
  const record = typeof managedId === "string" && readManagedRoom(managedId, env);
  if (!record || !record.hosted || record.name !== name) throw new Error(`Missing managed conversation for ${name}. Check the migration backup.`);
  const dir = managedRoomDir(record.id, env);
  const path = managedTranscriptPath(record.id, env);
  if (!existsSync(path) && !existsSync(path + ".gz")) throw new Error(`Missing managed transcript for ${name}`);
  // An older binary might have appended to the pre-migration log.
  for (const file of ["transcript.jsonl", "pins.json"]) {
    const old = join(hubsDir(env), name, file);
    const backup = join(dir, "hosted-backup", file);
    if (existsSync(old) !== existsSync(backup) || (existsSync(old) && !readFileSync(old).equals(readFileSync(backup))))
      throw new Error(`The original hosted ${file} changed after migration. Compare it with ${backup} before continuing.`);
  }
  return record.id;
}

function managedPins(id: string, entries: Entry[], env: NodeJS.ProcessEnv): HubPin[] {
  const path = join(managedRoomDir(id, env), "pins.json");
  return existsSync(path) ? pinDetails(JSON.parse(readFileSync(path, "utf8")), entries, "human") : [];
}

export class Hub {
  readonly messages: HubMessage[] = [];
  private readonly hostedPins: HubPin[] = [];
  get pins(): HubPin[] { return this.native?.pins() ?? this.hostedPins; }
  private unobserve?: () => void;
  /** Hosted-only mode for a migrated room. No native seats or project writes. */
  private migrated?: { id: string; transcript: Transcript };
  private releaseManaged?: () => void;
  private readonly members = new Map<string, Member>();
  private readonly seats = new Map<string, Member>();
  private readonly waiters = new Set<() => void>();
  private readonly activeWaiters = new Set<string>();
  private readonly watching = new Set<string>();
  private readonly nativeClaims = new Map<string, WakeLog>();
  private wakesPaused = false;
  private readonly listeners = new Set<(m: HubMessage) => void>();
  private server?: Server;
  private readonly dir: string;
  private ownerToken?: string;
  private releaseClaim?: ProcessClaimRelease;
  info?: HubInfo;

  constructor(
    readonly name: string,
    readonly human: string,
    private readonly env: NodeJS.ProcessEnv = process.env,
    readonly topic?: string,
    private readonly native?: NativeSource,
  ) {
    if (!safeName(name)) throw new Error(`a room name is letters, digits, . _ -, except . or .. (got "${name}")`);
    this.dir = join(hubsDir(env), name);
    if (!native) {
      this.messages.push(...readHostedTranscript(name, env));
      this.pins.push(...readHostedPins(name, env));
    }
  }

  get lastId(): number {
    return this.native?.transcript.last ?? this.migrated?.transcript.last ?? this.messages.at(-1)?.id ?? 0;
  }

  onMessage(f: (m: HubMessage) => void): () => void {
    this.listeners.add(f);
    return () => this.listeners.delete(f);
  }

  private people(): Person[] {
    return [{ id: HOST, name: this.human }, ...(this.native?.seats() ?? []), ...this.connected()];
  }

  connected(): Person[] {
    return [...this.members.values()].map(({ id, name }) => ({ id, name }));
  }

  pendingForGuest(name: string): HubMessage[] {
    const member = [...this.members.values()].find(m => m.name === name);
    return member ? this.after(member).filter(m => m.from !== "room") : [];
  }

  /** A peer can come back via a new HTTP post after the native round has
   * finished. Keep the hosted anti-loop limits across those round boundaries.
   * Charge only a turn that survived coalescing and cursor checks. */
  allowNativeTurn(recipient: string, event: WakeEvent): boolean {
    const author = this.messages.findLast(m => m.id === event.id)?.authorId;
    if (!author || author === HOST || author.startsWith("managed:")) return true;
    const claim = claimWake({ id: recipient, cursor: 0, wakeLog: this.nativeClaims.get(recipient) }, this.messages, event);
    this.nativeClaims.set(recipient, claim);
    return claim.outcome === "claimed";
  }

  private saveSeats(): void {
    this.assertOwned();
    const path = join(this.dir, "seats.json");
    const temp = path + "." + randomBytes(8).toString("hex");
    writeFileSync(temp, JSON.stringify([...this.seats.values()]), { mode: 0o600, flag: "wx" });
    try { renameSync(temp, path); }
    finally { rmSync(temp, { force: true }); }
  }

  private counts(m: Member): Peek {
    const unread = this.after(m).filter(x => x.from !== "room");
    const last = unread.at(-1);
    return {
      unread: unread.length,
      addressed: unread.filter(x => x.to.includes("all") || (x.recipients ? x.recipients.includes(m.id) : addressedTo(x, m.name))).length,
      from: [...new Set(unread.map(x => x.from))],
      lastId: last?.id ?? m.cursor,
      preview: last ? `${last.from}: ${short(last.text, 140)}` : undefined,
    };
  }

  pickerRoster(token?: string): RosterEntry[] {
    return this.who(true, token ? this.member(token, false).id : HOST);
  }

  who(includeOffline = false, viewer?: string): RosterEntry[] {
    const roster = (m: Member, token?: string): RosterEntry => {
      const { unread, addressed } = this.counts(m);
      const ack = this.messages.findLast(x => x.authorId === m.id && x.action?.kind === "ack");
      const lastAck = ack && { id: ack.id, revision: this.messages.find(x => x.id === ack.re)?.action?.revision };
      return { name: m.name, harness: m.harness, unread, addressed, waiting: !!token && this.activeWaiters.has(token),
        disconnected: !token, contact: m.contact, lastPost: m.lastPost, role: m.role, lastAck,
        delivery: viewer ? directDelivery(this.messages, viewer, m.id, m.cursor) : undefined,
        wake: token && m.subscription ? {
          adapter: m.subscription.adapter,
          acceptsSender: viewer ? !m.subscription.allowed || m.subscription.allowed.includes(viewer) : undefined,
          state: this.wakesPaused ? "paused" : this.watching.has(token) ? "listening" : "registered",
          last: m.wakeLog && { id: m.wakeLog.id, outcome: m.wakeLog.outcome, read: m.cursor >= m.wakeLog.id },
        } : undefined };
    };
    const out = [...this.members].map(([token, m]) => roster(m, token));
    if (includeOffline) for (const m of this.seats.values()) {
      if (m.durable && ![...this.members.values()].includes(m)) out.push(roster(m));
    }
    return this.native ? [...this.native.roster(viewer), ...out] : out;
  }

  join(as: string, o: { harness?: string; role?: string; history?: number; credential?: string; takeover?: boolean; durable?: boolean; after?: number; lease?: string; wake?: unknown } = {}): JoinReply {
    this.assertOwned();
    const requested = o.history ?? 10;
    if (!Number.isSafeInteger(requested) || requested < 0) throw new Error("join history must be a nonnegative integer");
    if (o.credential !== undefined && !/^[0-9a-f]{64}$/.test(o.credential)) throw new Error("Invalid seat credential");
    if (o.role !== undefined && (!o.role.trim() || o.role.length > 80 || /[\n\r]/.test(o.role))) throw new Error("Provide a short, single-line role");
    const id = createHash("sha256").update(o.credential ?? randomBytes(32)).digest("hex");
    const saved = this.seats.get(id);
    if (o.lease && saved && saved.lease !== o.lease) throw new Error("This connection was retired. Use the newer session.");
    const active = [...this.members].find(([, m]) => m.id === id);
    if (active && !o.takeover) throw new Error("Seat already connected. Use --takeover (MCP takeover=true) to retire the old connection, or choose another seat.");
    const history = Math.min(requested, 50);
    const base = as.trim().replace(/[^\w.-]/g, "") || "guest";
    const taken = new Set(this.people().filter(p => p.id !== id).map(p => p.name.toLowerCase()).concat("room", "all"));
    let name = base;
    for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${base}${i}`;
    const token = randomBytes(12).toString("hex");
    const resumed = !!saved || o.after !== undefined;
    const cursor = o.after ?? saved?.cursor ?? this.lastId;
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > this.lastId) throw new Error("The saved read position is outside this transcript. Check the room and history.");
    const recent = resumed ? [] : this.recent(history);
    const now = new Date().toISOString();
    const lease = o.lease ?? randomBytes(16).toString("hex");
    const lastPost = this.messages.findLast(x => x.authorId === id)?.id;
    const subscription = subscribe(o.wake, this.people(), this.lastId, o.lease ? saved?.subscription : undefined);
    const m: Member = { id, name, role: o.role ?? saved?.role, harness: o.harness, cursor, joined: now, contact: now, lastPost, durable: o.durable, lease,
      subscription, wakeLog: saved?.wakeLog };
    if (o.credential && m.durable) {
      this.seats.set(id, m);
      try { this.saveSeats(); }
      catch (error) {
        if (saved) this.seats.set(id, saved);
        else this.seats.delete(id);
        throw error;
      }
    }
    if (active) this.members.delete(active[0]);
    // A harness label is user input. Never embed it in a trusted native system line.
    this.system(`${name} ${resumed ? "resumed" : "joined"}${!this.native && !this.migrated && o.harness && o.harness !== name && o.harness !== base ? ` (${o.harness})` : ""}.`);
    if (!resumed) m.cursor = this.lastId;
    this.members.set(token, m);
    return { token, name, history: recent, pins: [...this.pins], topic: this.topic, cursor: m.cursor, lastId: this.lastId, resumed, holds: this.activeHolds(), lease, wakeVersion: 1 };
  }

  activeHolds(): HubMessage[] {
    return activeHolds(this.messages);
  }

  recent(count: number): HubMessage[] {
    const shown = new Set([...this.activeHolds(), ...this.pins].map(m => m.id));
    return count ? annotated(this.messages, this.messages.filter(m => m.from !== "room" && !shown.has(m.id)).slice(-count)) : [];
  }

  leave(token: string): void {
    const m = this.member(token);
    this.members.delete(token);
    if (this.seats.has(m.id)) this.saveSeats();
    this.system(`${m.name} left.`);
  }

  private publish(msg: HubMessage): HubMessage {
    this.assertOwned();
    if (this.native) return sharedEntry(this.native.append(msg));
    if (this.migrated) {
      const e = hostedEntry(msg);
      const written = this.migrated.transcript.append(e.from, e.kind, e.text, undefined, undefined, e.re, e);
      const saved = sharedEntry(written);
      this.accept(saved);
      return saved;
    }
    this.ensurePrivateDir();
    appendFileSync(join(this.dir, "transcript.jsonl"), JSON.stringify(msg) + "\n", { mode: 0o600 });
    this.accept(msg);
    return msg;
  }

  private accept(msg: HubMessage): void {
    this.messages.push(msg);
    for (const f of this.listeners) f(msg);
    for (const w of [...this.waiters]) w();
  }

  post(from: string, text: string, re?: number): HubMessage {
    const people = this.people();
    const names = people.map(p => p.name);
    const actor = people.find(p => p.name === from);
    const parent = this.messages.find(m => m.id === re);
    const msg: HubMessage = createMessage({ id: this.lastId + 1, from, text, at: new Date().toISOString(), re },
      names, () => parent);
    msg.authorId = actor?.id;
    if (from !== "room" && re !== undefined && parent && parent.from !== "room") {
      const explicit = tagsIn(text, names.filter(n => n !== from));
      msg.to = replyAudience(parent, actor?.id, people, explicit, text);
    }
    msg.recipients = people.filter(p => msg.to.includes(p.name)).map(p => p.id);
    return this.publish(msg);
  }

  coordinate(args: Record<string, unknown>, token?: string): HubMessage {
    const actor = token === undefined ? { id: HOST, name: this.human } : this.member(token);
    // Native pins originate as local system entries. Only the operator
    // may reference those records to release or replace an active pin.
    const pin = token === undefined && this.migrated && this.pins.some(p => p.id === args.id)
      ? this.migrated.transcript.entries.find(e => e.id === args.id && e.kind === "system") : undefined;
    const history = pin ? [...this.messages, sharedEntry(pin)] : this.messages;
    const sent = this.publish(actionMessage(this.lastId + 1, args, actor, this.people(), history, this.pins));
    const { re, action } = sent;
    if (token !== undefined) this.member(token).lastPost = sent.id;
    if (re && (action?.kind === "release" || action?.kind === "replace")) this.unpin(re);
    return sent;
  }

  status(): string {
    return statusText(`ROOM  ${this.name}`, this.messages, this.people(), this.who(true), this.pins);
  }

  /** Human-owned context notes. Removing a pin does not erase its transcript entry. */
  pin(text: string): HubPin {
    if (this.native) throw new Error("Use the native terminal to pin notes");
    if (!text.trim()) throw new Error("nothing to pin");
    if (text.trim().length > MAX_PIN_CHARS) throw new Error(`pin text is limited to ${MAX_PIN_CHARS} characters`);
    if (this.pins.length >= MAX_PINS) throw new Error(`a room has at most ${MAX_PINS} active pins; remove one first`);
    const m = this.post(this.human, text.trim());
    const pin = { id: m.id, text: m.text, at: m.at, author: this.human };
    this.pins.push(pin);
    this.savePins();
    return pin;
  }

  unpin(id: number): boolean {
    if (this.native) throw new Error("Use the native terminal to remove pins");
    this.assertOwned();
    const at = this.pins.findIndex((p) => p.id === id);
    if (at < 0) return false;
    this.pins.splice(at, 1);
    this.savePins();
    return true;
  }

  history(o: { before?: number; after?: number; limit?: number; thread?: number; reader?: Member; through?: number } = {}): HubHistoryPage {
    const unread = o.reader && this.after(o.reader).filter(m => m.from !== "room" && m.id <= (o.through ?? this.lastId));
    return { ...historyPage(this.messages, o, unread), lastId: this.lastId };
  }

  private ensurePrivateDir(): void {
    mkdirSync(hubsDir(this.env), { recursive: true, mode: 0o700 });
    chmodSync(hubsDir(this.env), 0o700);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.dir, 0o700);
    for (const file of [hubLog(this.name, this.env), pinsFile(this.name, this.env), metaFile(this.name, this.env), ownerFile(this.name, this.env), reclaimFile(this.name, this.env)]) {
      if (existsSync(file)) chmodSync(file, 0o600);
    }
  }

  private assertOwned(): void {
    if (!this.info || !this.ownerToken || readOwner(ownerFile(this.name, this.env))?.token !== this.ownerToken) {
      throw new Error(`room ${this.name} is not hosted by this process`);
    }
  }

  private savePins(): void {
    this.ensurePrivateDir();
    const path = this.migrated ? join(managedRoomDir(this.migrated.id, this.env), "pins.json") : pinsFile(this.name, this.env);
    writeFileSync(path, JSON.stringify(this.pins, null, 2) + "\n", { mode: 0o600 });
  }

  postAs(token: string, text: string, re?: number): HubMessage {
    const m = this.member(token);
    if (!text.trim()) throw new Error("nothing to post");
    const sent = this.post(m.name, text, re);
    m.lastPost = sent.id;
    return sent;
  }

  /** Count posts, not presence events, toward the page size. Freeze the upper
   * bound at join during recovery, leaving live traffic in the normal inbox. */
  batch(token: string, through = this.lastId, preview = false, max = 50): Batch {
    const m = this.member(token);
    if (!Number.isSafeInteger(through) || through < m.cursor || through > this.lastId) throw new Error("Invalid inbox bound");
    const page = this.history({ reader: m, through, limit: max });
    const cursor = page.hasMore ? page.messages.at(-1)!.id : through;
    const presence = this.after(m).filter(x => x.id <= cursor && x.from === "room").length;
    if (!preview && cursor > m.cursor) {
      const previous = m.cursor;
      m.cursor = cursor;
      try { if (this.seats.has(m.id)) this.saveSeats(); }
      catch (err) { m.cursor = previous; throw err; }
      for (const w of [...this.waiters]) w();
    }
    return { messages: page.messages, cursor, presence, more: page.hasMore };
  }

  read(token: string, max = 50): HubMessage[] {
    return this.batch(token, undefined, false, max).messages;
  }

  peek(token: string): Peek { return this.counts(this.member(token, false)); }

  async wait(token: string, timeoutMs: number): Promise<HubMessage[]> {
    return (await this.waitBatch(token, timeoutMs)).messages;
  }

  /** Shared wait lifecycle. Only a foreground wait may advance the cursor. */
  private async untilReady(token: string, ready: () => boolean, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (ready() || signal?.aborted) return;
    await new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(check);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const check = () => { if (!this.members.has(token) || ready()) done(); };
      const timer = setTimeout(done, timeoutMs);
      this.waiters.add(check);
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  private async waitBatch(token: string, timeoutMs: number, addressed = false, re?: number, signal?: AbortSignal): Promise<Batch> {
    const m = this.member(token);
    if (this.activeWaiters.has(token)) throw new Error("A wait is already active for this connection");
    const ready = () => this.after(m).some(x => x.from !== "room" && (re === undefined || x.re === re)
      && (!addressed || x.to.includes("all") || (x.recipients ? x.recipients.includes(m.id) : addressedTo(x, m.name))));
    this.activeWaiters.add(token);
    try {
      await this.untilReady(token, ready, timeoutMs, signal);
      if (signal?.aborted || !this.members.has(token)) return { messages: [], reason: "disconnected" };
      const reason = ready() ? "post" : "timeout";
      return { ...this.batch(token), reason };
    } finally {
      this.activeWaiters.delete(token);
      for (const w of [...this.waiters]) w();
    }
  }

  /** Human terminal control only. A pause leaves every inbox intact. */
  pauseWakes(paused: boolean): void {
    this.wakesPaused = paused;
    for (const w of [...this.waiters]) w();
  }

  private saveWake(m: Member, next: WakeLog): void {
    const old = m.wakeLog;
    m.wakeLog = next;
    try { if (this.seats.has(m.id)) this.saveSeats(); }
    catch (err) { m.wakeLog = old; throw err; }
  }

  /** Long poll for a reference. A separate claim rechecks eligibility after
   * coalescing and before delivery. Neither operation touches contact or cursor. */
  private async nextWake(token: string, signal: AbortSignal): Promise<{ event?: WakeEvent }> {
    const m = this.member(token, false);
    if (!m.subscription) throw new Error("Wake is disabled for this participant");
    if (this.watching.has(token)) throw new Error("Already watching for wakes");
    const pending = () => this.wakesPaused || this.activeWaiters.has(token) ? undefined : pendingWake(m, this.messages);
    this.watching.add(token);
    try {
      await this.untilReady(token, () => !!pending(), 25_000, signal);
      return signal.aborted || !this.members.has(token) ? {} : { event: pending() };
    } finally { this.watching.delete(token); }
  }

  private reserveWake(token: string): { event?: WakeEvent } {
    const m = this.member(token, false);
    if (this.wakesPaused || this.activeWaiters.has(token)) return {};
    const event = pendingWake(m, this.messages);
    if (!event) return {};
    const log = claimWake(m, this.messages, event);
    this.saveWake(m, log);
    return log.outcome === "claimed" ? { event } : {};
  }

  private after(m: Member): HubMessage[] {
    return this.messages.filter(x => x.id > m.cursor && (x.authorId ? x.authorId !== m.id : x.from !== m.name));
  }

  private member(token: string, touch = true): Member {
    const m = this.members.get(token);
    if (!m) throw new Error("not in this room (it may have restarted): join again");
    if (touch) m.contact = new Date().toISOString();
    return m;
  }

  private system(text: string): void {
    this.post("room", text);
  }

  // ---- over HTTP ----

  private acquireOwner(): void {
    try { this.releaseClaim = acquireProcessClaim(this.dir, "host"); }
    catch (err) {
      if (/already owned|database is locked/.test((err as Error).message)) throw new Error(`room ${this.name} is already hosted`);
      throw err;
    }
    this.ownerToken = randomBytes(16).toString("hex");
  }

  private releaseOwner(): void {
    this.releaseManaged?.();
    this.releaseManaged = undefined;
    this.migrated = undefined;
    const token = this.ownerToken;
    if (token && readOwner(ownerFile(this.name, this.env))?.token === token) rmSync(ownerFile(this.name, this.env), { force: true });
    this.ownerToken = undefined;
    this.releaseClaim?.();
    this.releaseClaim = undefined;
  }

  /** Participate in the older host's ownership protocol during an upgrade. */
  private publishOwner(owner: Owner): void {
    const path = ownerFile(this.name, this.env);
    const reclaim = reclaimFile(this.name, this.env);
    if (existsSync(reclaim)) {
      const held = readOwner(reclaim);
      const closedSQLiteOwner = held?.lockKind === "sqlite" && this.releaseClaim?.kind === "sqlite";
      if (!held || (!closedSQLiteOwner && processOwnerStatus(held) !== "dead")) {
        throw new Error(`room ${this.name} has an active or unverifiable legacy reclaim guard at ${reclaim}`);
      }
      if (readOwner(reclaim)?.token === held.token) rmSync(reclaim, { force: true });
    }

    const guard: Owner = { pid: process.pid, stamp: processStamp(process.pid), token: randomBytes(16).toString("hex"), lockKind: this.releaseClaim?.kind === "sqlite" ? "sqlite" : undefined };
    let guarded = false;
    try {
      if (existsSync(path)) {
        if (!createExclusive(reclaim, guard)) throw new Error(`room ${this.name} is being reopened; try again`);
        guarded = true;
        const previous = readOwner(path);
        if (existsSync(path) && !previous) throw new Error(`room ${this.name} has an unreadable owner record at ${path}`);
        const closedSQLiteOwner = previous?.lockKind === "sqlite" && this.releaseClaim?.kind === "sqlite";
        if (previous && !previous.stamp && !closedSQLiteOwner && processOwnerStatus(previous) !== "dead") {
          throw new Error(`room ${this.name} has an active or unverifiable legacy owner (pid ${previous.pid})`);
        }
        if (previous && readOwner(path)?.token === previous.token) rmSync(path, { force: true });
      }
      if (!createExclusive(path, owner)) throw new Error(`room ${this.name} is already hosted`);
      // An older process may have acquired its guard before we published.
      // Do not start serving until its guard is gone and our owner still wins.
      if ((existsSync(reclaim) && (!guarded || readOwner(reclaim)?.token !== guard.token)) || readOwner(path)?.token !== owner.token) {
        throw new Error(`room ${this.name} ownership changed during startup; try again`);
      }
    } finally {
      if (guarded && readOwner(reclaim)?.token === guard.token) rmSync(reclaim, { force: true });
    }
  }

  /** Apply an offline conversion under exactly the same claim as room host,
   * including the legacy owner file. Never publish a network endpoint. */
  static async offline<T>(name: string, env: NodeJS.ProcessEnv, convert: () => T): Promise<T> {
    const hub = new Hub(name, "offline", env);
    await hub.claimHost();
    try { return convert(); }
    finally { hub.releaseOwner(); }
  }

  private async claimHost(): Promise<void> {
    this.acquireOwner();
    try {
      const existing = readHubFile(this.name, this.env);
      // Covers an older host without process claims, and rejects a reused PID
      // whose descriptor points at a dead or unrelated endpoint.
      if (existing && await probeHub(existing)) throw new Error(`room ${this.name} is already hosted (pid ${existing.pid})`);
      const owner: Owner = { pid: process.pid, stamp: processStamp(process.pid), token: this.ownerToken!, lockKind: this.releaseClaim?.kind === "sqlite" ? "sqlite" : undefined };
      this.publishOwner(owner);
    } catch (err) {
      this.releaseOwner();
      throw err;
    }
  }

  async start(): Promise<HubInfo> {
    this.ensurePrivateDir();
    await this.claimHost();
    try {
      // The constructor may have run before the previous host finished. State
      // is authoritative only once this process owns the room.
      const managedId = this.native?.id;
      const migrated = checkHubBinding(this.name, managedId, this.env);
      this.messages.length = 0;
      if (this.native) {
        for (const e of this.native.transcript.entries) if (visible(e)) this.messages.push(sharedEntry(e));
        this.unobserve = this.native.transcript.onAppend(e => {
          if (visible(e)) this.accept(sharedEntry(e));
        });
      } else if (migrated) {
        this.releaseManaged = acquireManagedRoomLock(migrated, this.env);
        const transcript = Transcript.open(managedTranscriptPath(migrated, this.env));
        if (transcript.skipped) throw new Error("Unreadable managed transcript. Inspect it before hosting.");
        this.migrated = { id: migrated, transcript };
        for (const entry of transcript.entries) if (visible(entry)) this.messages.push(sharedEntry(entry));
        this.hostedPins.splice(0, this.hostedPins.length, ...managedPins(migrated, transcript.entries, this.env));
      } else {
        this.messages.push(...readHostedTranscript(this.name, this.env));
        this.pins.splice(0, this.pins.length, ...readHostedPins(this.name, this.env));
      }
      this.seats.clear();
      const saved = join(this.dir, "seats.json");
      if (existsSync(saved)) for (const seat of JSON.parse(readFileSync(saved, "utf8")) as Member[]) {
        this.seats.set(seat.id, seat);
      }
      if (!migrated) writeFileSync(metaFile(this.name, this.env), JSON.stringify({ human: this.human, managedId }), { mode: 0o600 });
      const key = randomBytes(16).toString("hex");
      this.server = createServer((req, res) => void this.handle(req, res, key).catch(() => res.headersSent ? res.end() : send(res, 500, { error: "internal error" })));
      await new Promise<void>((resolve, reject) => {
        this.server!.once("error", reject);
        this.server!.listen(0, "127.0.0.1", () => resolve());
      });
      const addr = this.server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      this.info = { name: this.name, port, key, pid: process.pid, human: this.human, stamp: processStamp(process.pid), ownerToken: this.ownerToken, topic: this.topic, managedId };
      writeFileSync(hubFile(this.name, this.env), JSON.stringify(this.info), { mode: 0o600 });
      return this.info;
    } catch (err) {
      this.unobserve?.();
      if (this.server?.listening) await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = undefined;
      this.info = undefined;
      this.releaseOwner();
      throw err;
    }
  }

  async stop(): Promise<void> {
    this.unobserve?.();
    this.members.clear();
    for (const w of [...this.waiters]) w();
    const current = readHubFile(this.name, this.env);
    if (this.info && current?.key === this.info.key) rmSync(hubFile(this.name, this.env), { force: true });
    if (this.server?.listening) {
      this.server.closeAllConnections?.();
      await new Promise<void>((r) => this.server!.close(() => r()));
    }
    this.server = undefined;
    this.info = undefined;
    this.releaseOwner();
  }

  private async handle(req: IncomingMessage, res: ServerResponse, key: string): Promise<void> {
    if (req.method !== "POST" || req.url !== "/api") return send(res, 404, { error: "not found" });
    let body: Record<string, unknown>;
    try {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      if (!body || typeof body !== "object") throw new Error();
    } catch {
      return send(res, 400, { error: "bad request" });
    }
    if (body.key !== key) return send(res, 403, { error: "wrong key" });
    const token = String(body.token ?? "");
    try {
      if (typeof body.op === "string" && body.op.startsWith("wake/") && !this.members.has(token))
        return send(res, 409, { error: "Wake connection retired. You are not in this room.", retired: true });
      if (token && ["pins", "history", "status"].includes(String(body.op))) this.member(token);
      if (body.confirmDraft === true && (body.op === "post" || body.op === "coordinate") && this.peek(token).unread)
        throw new Error("New posts arrived before confirmation. Read /inbox first. Nothing sent.");
      switch (body.op) {
        case "join":
          return send(res, 200, this.join(String(body.as ?? ""), { harness: body.harness ? String(body.harness) : undefined, history: Number(body.history ?? 10),
            credential: body.credential === undefined ? undefined : String(body.credential), durable: body.durable === true,
            takeover: body.takeover === true, after: body.after === undefined ? undefined : Number(body.after),
            lease: typeof body.lease === "string" ? body.lease : undefined,
            role: typeof body.role === "string" ? body.role : undefined, wake: body.wake }));
        case "wake/subscribe": {
          // A fixed SSH login has already joined when its companion starts.
          // Bind the existing token without creating or replacing a seat.
          const m = this.member(token, false);
          if (m.subscription) throw new Error("A wake adapter is already registered");
          const sub = subscribe(body.wake, this.people(), m.cursor);
          if (!sub) throw new Error("Missing wake registration");
          m.subscription = sub;
          try { if (this.seats.has(m.id)) this.saveSeats(); }
          catch (err) { m.subscription = undefined; throw err; }
          return send(res, 200, { wakeVersion: 1 });
        }
        case "wake/next": {
          const abort = new AbortController();
          res.once("close", () => abort.abort());
          return send(res, 200, await this.nextWake(token, abort.signal));
        }
        case "wake/claim":
          return send(res, 200, this.reserveWake(token));
        case "wake/receipt": {
          const m = this.member(token, false);
          this.saveWake(m, finishWake(m, { id: replyId(body.id), outcome: body.outcome }));
          return send(res, 200, {});
        }
        case "post": {
          const re = body.re === undefined ? undefined : replyId(body.re);
          return send(res, 200, this.postAs(token, String(body.text ?? ""), re));
        }
        case "read":
          return send(res, 200, this.batch(token, body.through === undefined ? undefined : Number(body.through), body.preview === true));
        case "coordinate":
          return send(res, 200, this.coordinate(body, token));
        case "status":
          return send(res, 200, { text: this.status() });
        case "peek":
          return send(res, 200, this.peek(token));
        case "wait": {
          const abort = new AbortController();
          res.once("close", () => abort.abort());
          return send(res, 200, await this.waitBatch(token, Math.min(Math.max(Number(body.timeoutMs) || 0, 0), 600_000),
            body.addressed === true, body.re === undefined ? undefined : replyId(body.re), abort.signal));
        }
        case "who":
          if (token && body.picker === true) return send(res, 200, { human: this.human, members: this.pickerRoster(token) });
          if (token) this.member(token);
          return send(res, 200, { human: this.human, members: this.who(body.offline === true) });
        case "history":
          return send(res, 200, this.history({ thread: body.thread === undefined ? undefined : replyId(body.thread), before: body.before === undefined ? undefined : Number(body.before), after: body.after === undefined ? undefined : Number(body.after), limit: body.limit === undefined ? undefined : Number(body.limit) }));
        case "pins":
          return send(res, 200, { pins: this.pins });
        case "leave":
          this.leave(token);
          return send(res, 200, {});
        default:
          return send(res, 400, { error: `unknown op ${String(body.op)}` });
      }
    } catch (err) {
      return send(res, 409, { error: (err as Error).message });
    }
  }
}

export function readHubFile(name: string, env: NodeJS.ProcessEnv = process.env): HubInfo | undefined {
  if (!safeName(name)) return undefined;
  try {
    const info = JSON.parse(readFileSync(hubFile(name, env), "utf8")) as HubInfo;
    return info.name === name && Number.isSafeInteger(info.pid) && info.pid > 0
      && Number.isSafeInteger(info.port) && info.port > 0 && info.port < 65536
      && typeof info.key === "string" && typeof info.human === "string" ? info : undefined;
  } catch {
    return undefined;
  }
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) });
  res.end(text);
}
