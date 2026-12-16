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
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { acquireProcessClaim, activeProcessClaim, processOwnerStatus, processStamp, type ProcessClaimRelease } from "../process-lock.js";
import { configDir } from "../settings.js";

export interface HubMessage {
  id: number;
  from: string;
  text: string;
  at: string;
  /** Members tagged (@name), or ["all"]; empty when untagged. */
  to: string[];
  /** Id of the message this is a reply to, when given with the `re` post param. */
  re?: number;
  /** Populated on read (not stored): the parent's author and text for display. */
  reSnippet?: { from: string; text: string };
}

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

export interface HubHistoryPage {
  messages: HubMessage[];
  hasMore: boolean;
  lastId: number;
}

export interface HubInfo {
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

interface Member {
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
const safeName = (name: string) => /^[\w.-]+$/.test(name) && name !== "." && name !== ".." && name !== "members";
const hubLog = (name: string, env: NodeJS.ProcessEnv) => join(hubsDir(env), name, "transcript.jsonl");
const pinsFile = (name: string, env: NodeJS.ProcessEnv) => join(hubsDir(env), name, "pins.json");
const metaFile = (name: string, env: NodeJS.ProcessEnv) => join(hubsDir(env), name, "meta.json");
const ownerFile = (name: string, env: NodeJS.ProcessEnv) => join(hubsDir(env), name, "owner.json");
const reclaimFile = (name: string, env: NodeJS.ProcessEnv) => join(hubsDir(env), name, "owner.reclaim.json");
const MAX_PINS = 20;
const MAX_PIN_CHARS = 500;
const MAX_POST_CHARS = 4000;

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
    const info = readHubFile(name, env);
    let savedHuman: string | undefined;
    try { savedHuman = (JSON.parse(readFileSync(metaFile(name, env), "utf8")) as { human?: string }).human; }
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
  }).sort((a, b) => b.updated.getTime() - a.updated.getTime());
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
  const log = hubLog(name, env);
  if (!existsSync(log)) return [];
  const out: HubMessage[] = [];
  for (const line of readFileSync(log, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const m = JSON.parse(line) as HubMessage;
      if (Number.isSafeInteger(m.id) && typeof m.from === "string" && typeof m.text === "string" && Array.isArray(m.to)) out.push(m);
    } catch { /* a torn last line */ }
  }
  return out;
}

export function readHostedPins(name: string, env: NodeJS.ProcessEnv = process.env): HubPin[] {
  if (!safeName(name)) throw new Error(`invalid hosted room name "${name}"`);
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

/** Who a message tags: `@name` anywhere outside code, among the names given. */
export function tagsIn(text: string, names: string[]): string[] {
  const plain = text.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ");
  if (/(?:^|[^\w@])@all\b/i.test(plain)) return ["all"];
  return names.filter((n) => new RegExp(`(?:^|[^\\w@])@${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(plain));
}

export class Hub {
  readonly messages: HubMessage[] = [];
  readonly pins: HubPin[] = [];
  private readonly members = new Map<string, Member>();
  private readonly waiters = new Set<() => void>();
  private readonly activeWaiters = new Set<string>();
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
  ) {
    if (!safeName(name)) throw new Error(`a room name is letters, digits, . _ -, except . or .. (got "${name}")`);
    this.dir = join(hubsDir(env), name);
    this.messages.push(...readHostedTranscript(name, env));
    this.pins.push(...readHostedPins(name, env));
  }

  get lastId(): number {
    return this.messages.at(-1)?.id ?? 0;
  }

  onMessage(f: (m: HubMessage) => void): () => void {
    this.listeners.add(f);
    return () => this.listeners.delete(f);
  }

  who(): Array<{ name: string; harness?: string; unread: number; waiting: boolean }> {
    return [...this.members.entries()].map(([token, m]) => ({ name: m.name, harness: m.harness, unread: this.after(m).filter((x) => x.from !== "room").length, waiting: this.activeWaiters.has(token) }));
  }

  /** A new member, named as asked (a taken name gets a suffix). Joining sees only what is posted from now on, unless `history`. */
  join(as: string, o: { harness?: string; history?: number } = {}): { token: string; name: string; history: HubMessage[]; pins: HubPin[]; topic?: string } {
    const requested = o.history ?? 10;
    if (!Number.isSafeInteger(requested) || requested < 0) throw new Error("join history must be a nonnegative integer");
    const history = Math.min(requested, 50);
    const base = as.trim().replace(/[^\w.-]/g, "") || "guest";
    const taken = new Set([...this.members.values()].map((m) => m.name.toLowerCase()).concat(this.human.toLowerCase()));
    let name = base;
    for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${base}${i}`;
    const token = randomBytes(12).toString("hex");
    this.system(`${name} joined${o.harness && o.harness !== name && o.harness !== base ? ` (${o.harness})` : ""}.`);
    this.members.set(token, { name, harness: o.harness, cursor: this.lastId, joined: new Date().toISOString() });
    return { token, name, history: history ? this.annotated(this.messages.slice(-history)) : [], pins: [...this.pins], topic: this.topic };
  }

  leave(token: string): void {
    const m = this.member(token);
    this.members.delete(token);
    this.system(`${m.name} left.`);
  }

  post(from: string, text: string, re?: number): HubMessage {
    this.assertOwned();
    if (text.trim().length > MAX_POST_CHARS) throw new Error(`a room post is limited to ${MAX_POST_CHARS} characters`);
    if (re !== undefined && !this.messages.some((m) => m.id === re)) throw new Error(`no message #${re} to reply to`);
    const names = [...this.members.values()].map((m) => m.name).concat(this.human);
    const msg: HubMessage = { id: this.lastId + 1, from, text: text.trim(), at: new Date().toISOString(), to: tagsIn(text, names.filter((n) => n !== from)) };
    if (re !== undefined) {
      msg.re = re;
      if (!msg.to.length) {
        const parent = this.messages.find((p) => p.id === re);
        if (parent && parent.from !== from) msg.to = [parent.from];
      }
    }
    this.messages.push(msg);
    this.ensurePrivateDir();
    appendFileSync(join(this.dir, "transcript.jsonl"), JSON.stringify(msg) + "\n", { mode: 0o600 });
    for (const f of this.listeners) f(msg);
    for (const w of [...this.waiters]) w();
    return msg;
  }

  /** Human-owned context notes. Removing a pin does not erase its transcript entry. */
  pin(text: string): HubPin {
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
    this.assertOwned();
    const at = this.pins.findIndex((p) => p.id === id);
    if (at < 0) return false;
    this.pins.splice(at, 1);
    this.savePins();
    return true;
  }

  history(o: { before?: number; after?: number; limit?: number } = {}): HubHistoryPage {
    if (o.before !== undefined && o.after !== undefined) throw new Error("use before or after, not both");
    for (const n of [o.before, o.after]) if (n !== undefined && (!Number.isSafeInteger(n) || n < 0)) throw new Error("history cursor must be a nonnegative integer");
    if (o.limit !== undefined && (!Number.isSafeInteger(o.limit) || o.limit < 1)) throw new Error("history limit must be a positive integer");
    const limit = Math.min(o.limit ?? 20, 50);
    const after = o.after;
    const before = o.before;
    const picked = after !== undefined
      ? this.messages.filter((m) => m.id > after)
      : before !== undefined
        ? this.messages.filter((m) => m.id < before)
        : this.messages;
    const messages = after !== undefined ? picked.slice(0, limit) : picked.slice(-limit);
    return { messages: this.annotated(messages), hasMore: picked.length > messages.length, lastId: this.lastId };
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
    writeFileSync(pinsFile(this.name, this.env), JSON.stringify(this.pins, null, 2) + "\n", { mode: 0o600 });
  }

  postAs(token: string, text: string, re?: number): HubMessage {
    const m = this.member(token);
    if (!text.trim()) throw new Error("nothing to post");
    return this.post(m.name, text, re);
  }

  /** Unread messages for a member, and they count as read. */
  read(token: string, max = 50): HubMessage[] {
    const m = this.member(token);
    const unread = this.after(m);
    const out = unread.slice(0, max);
    if (out.length) m.cursor = out.at(-1)!.id;
    return this.annotated(out);
  }

  /** What is waiting for a member, without reading it. */
  peek(token: string): Peek {
    const m = this.member(token);
    // "x joined" is not worth a ping.
    const unread = this.after(m).filter((x) => x.from !== "room");
    const last = unread.at(-1);
    return {
      unread: unread.length,
      addressed: unread.filter((x) => addressedTo(x, m.name)).length,
      from: [...new Set(unread.map((x) => x.from))],
      lastId: last?.id ?? m.cursor,
      preview: last ? `${last.from}: ${short(last.text, 140)}` : undefined,
    };
  }

  /** Until something arrives for a member (from someone else), or the time is up. */
  async wait(token: string, timeoutMs: number): Promise<HubMessage[]> {
    const m = this.member(token);
    this.activeWaiters.add(token);
    try {
      if (!this.after(m).some((x) => x.from !== "room")) {
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            this.waiters.delete(check);
            resolve();
          };
          const check = () => {
            if (!this.members.has(token) || this.after(m).some((x) => x.from !== "room")) done();
          };
          const timer = setTimeout(done, timeoutMs);
          this.waiters.add(check);
        });
      }
      return this.members.has(token) ? this.read(token) : [];
    } finally {
      this.activeWaiters.delete(token);
    }
  }

  private after(m: Member): HubMessage[] {
    return this.messages.filter((x) => x.id > m.cursor && x.from !== m.name);
  }

  private annotated(messages: HubMessage[]): HubMessage[] {
    return messages.map((m) => {
      if (m.re === undefined) return m;
      const parent = this.messages.find((p) => p.id === m.re);
      return parent ? { ...m, reSnippet: { from: parent.from, text: parent.text } } : m;
    });
  }

  private member(token: string): Member {
    const m = this.members.get(token);
    if (!m) throw new Error("not in this room (it may have restarted): join again");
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

  async start(): Promise<HubInfo> {
    this.ensurePrivateDir();
    this.acquireOwner();
    try {
      const existing = readHubFile(this.name, this.env);
      // Covers an older host without process claims, and rejects a reused PID
      // whose descriptor points at a dead or unrelated endpoint.
      if (existing && await probeHub(existing)) throw new Error(`room ${this.name} is already hosted (pid ${existing.pid})`);
      const owner: Owner = { pid: process.pid, stamp: processStamp(process.pid), token: this.ownerToken!, lockKind: this.releaseClaim?.kind === "sqlite" ? "sqlite" : undefined };
      this.publishOwner(owner);
      // The constructor may have run before the previous host finished. State
      // is authoritative only once this process owns the room.
      this.messages.splice(0, this.messages.length, ...readHostedTranscript(this.name, this.env));
      this.pins.splice(0, this.pins.length, ...readHostedPins(this.name, this.env));
      writeFileSync(metaFile(this.name, this.env), JSON.stringify({ human: this.human }), { mode: 0o600 });
      const key = randomBytes(16).toString("hex");
      this.server = createServer((req, res) => void this.handle(req, res, key).catch(() => res.headersSent ? res.end() : send(res, 500, { error: "internal error" })));
      await new Promise<void>((resolve, reject) => {
        this.server!.once("error", reject);
        this.server!.listen(0, "127.0.0.1", () => resolve());
      });
      const addr = this.server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      this.info = { name: this.name, port, key, pid: process.pid, human: this.human, stamp: owner.stamp, ownerToken: owner.token, topic: this.topic };
      writeFileSync(hubFile(this.name, this.env), JSON.stringify(this.info), { mode: 0o600 });
      return this.info;
    } catch (err) {
      if (this.server?.listening) await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = undefined;
      this.info = undefined;
      this.releaseOwner();
      throw err;
    }
  }

  async stop(): Promise<void> {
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
      switch (body.op) {
        case "join":
          return send(res, 200, this.join(String(body.as ?? ""), { harness: body.harness ? String(body.harness) : undefined, history: Number(body.history ?? 10) }));
        case "post": {
          const re = body.re !== undefined ? Number(body.re) : undefined;
          return send(res, 200, this.postAs(token, String(body.text ?? ""), Number.isSafeInteger(re) ? re : undefined));
        }
        case "read":
          return send(res, 200, { messages: this.read(token) });
        case "peek":
          return send(res, 200, this.peek(token));
        case "wait":
          return send(res, 200, { messages: await this.wait(token, Math.min(Math.max(Number(body.timeoutMs) || 0, 0), 600_000)) });
        case "who":
          return send(res, 200, { human: this.human, members: this.who() });
        case "history":
          return send(res, 200, this.history({ before: body.before === undefined ? undefined : Number(body.before), after: body.after === undefined ? undefined : Number(body.after), limit: body.limit === undefined ? undefined : Number(body.limit) }));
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

export function addressedTo(m: HubMessage, name: string): boolean {
  return m.to.includes("all") || m.to.some((t) => t.toLowerCase() === name.toLowerCase());
}

export function short(text: string, n: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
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
