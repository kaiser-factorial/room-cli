/**
 * Reaching a hosted room from outside: finding it, calling it, and the
 * membership file that lets a harness's hooks find the room its `room mcp`
 * server joined.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { request } from "node:http";
import { basename, join } from "node:path";
import { alive, hubsDir, probeHub, readHubFile, type HubInfo } from "./hub.js";
import { processOwnerStatus, processStamp } from "../process-lock.js";

/** Rooms hosted on this machine right now. */
export async function openHubs(env: NodeJS.ProcessEnv = process.env): Promise<HubInfo[]> {
  const dir = hubsDir(env);
  if (!existsSync(dir)) return [];
  const saved = readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => readHubFile(basename(f, ".json"), env))
    .filter((h): h is HubInfo => !!h);
  const checked = await Promise.all(saved.map(async (h) => await probeHub(h) ? h : undefined));
  return checked.filter((h): h is HubInfo => !!h);
}

export class HubError extends Error {}
export class RetiredConnection extends HubError {}

export function callHub<T = Record<string, unknown>>(hub: Pick<HubInfo, "port" | "key">, op: string, args: Record<string, unknown> = {}, timeoutMs = 10_000, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port: hub.port, path: "/api", method: "POST", headers: { "Content-Type": "application/json" }, timeout: timeoutMs, signal },
      (res) => {
        let t = "";
        res.on("error", reject);
        res.setEncoding("utf8");
        res.on("data", (c: string) => (t += c));
        res.on("end", () => {
          try {
            const body = JSON.parse(t) as T & { error?: string; retired?: boolean };
            if (res.statusCode === 409 && body.retired) reject(new RetiredConnection(body.error));
            else if ((res.statusCode ?? 500) >= 400) reject(new HubError(body.error ?? `room answered ${res.statusCode}`));
            else resolve(body);
          } catch {
            reject(new HubError(`room answered ${res.statusCode} with no JSON`));
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new HubError("the room did not answer in time")));
    req.on("error", (err) => reject(err instanceof HubError ? err : new HubError(`the room is not reachable (${(err as Error).message}); is it still hosted?`)));
    req.end(JSON.stringify({ ...args, op, key: hub.key }));
  });
}

// ---- membership: which harness process is in which room ----

export interface Membership {
  room: string;
  name: string;
  token: string;
  port: number;
  key: string;
  /** The harness process (the `room mcp` server's parent, past any wrapping shell). */
  harnessPid: number;
  /** The `room mcp` server's own pid, to clean up after it. */
  pid: number;
  /** Start identity of the MCP process, to distinguish a later reuse of its PID. */
  stamp?: string;
  /** The last message id a hook pinged about, and the last one a Stop hook held the turn for. */
  pinged?: number;
  held?: number;
  /** Last shared entry actually delivered to this MCP session. */
  lastReadId?: number;
  /** Operator may attach a wake-only listener to this CLI session. */
  externalWake?: boolean;
  /** Host generation for which the hook already requested an MCP rejoin. */
  reopenedNotifiedKey?: string;
  connection?: Connection;
  role?: string;
}

export const membersDir = (env: NodeJS.ProcessEnv = process.env) => env.ROOM_MEMBERS_DIR || join(hubsDir(env), "members");
const memberFile = (pid: number, env: NodeJS.ProcessEnv) => join(membersDir(env), `${pid}.json`);

/** Local only. Neither the chat locator nor the local profile is sent to the hub. */
export interface Connection {
  transport: "cli" | "mcp";
  chatId?: string;
  source?: string;
  seat?: string;
  client?: string;
}

export function connectionInfo(env: NodeJS.ProcessEnv, transport: Connection["transport"], options: {
  chatId?: string; seat?: string; client?: string; metadataId?: string;
}): Connection {
  const sources = [
    ["provided", options.chatId], ["ROOM_CHAT_ID", env.ROOM_CHAT_ID],
    ["MCP metadata", options.metadataId],
    ["CODEX_THREAD_ID", env.CODEX_THREAD_ID], ["CLAUDE_CODE_SESSION_ID", env.CLAUDE_CODE_SESSION_ID],
  ] as const;
  const [source, chatId] = sources.find(([, id]) => id !== undefined) ?? [];
  const seat = options.seat ?? env.ROOM_SEAT;
  for (const [label, value] of [["chat ID", chatId], ["seat", seat]] as const) {
    if (value !== undefined && !/^[\w.:@-]{1,200}$/.test(value)) throw new Error(`Invalid ${label}. Use 1–200 letters, digits or . _ : @ -`);
  }
  return { transport, chatId, source, seat, client: options.client?.slice(0, 80) };
}

const journal = (env: NodeJS.ProcessEnv) => join(membersDir(env), "connections.jsonl");

function* connectionRecords(env: NodeJS.ProcessEnv): Generator<Connection & { room: string; at: string; name: string; event: string }> {
  if (!existsSync(journal(env))) return;
  for (const line of readFileSync(journal(env), "utf8").split("\n")) {
    if (!line) continue;
    try {
      const record = JSON.parse(line);
      if (typeof record?.room === "string") yield record;
    } catch { /* incomplete line */ }
  }
}

/** Compatibility with the old SSH helper's explicit --chat-id. Restrict the
 * lookup to a recorded profile in this room with an existing credential. */
export function savedCliChat(room: string, matches: (chatId: string) => boolean, env = process.env): string | undefined {
  for (const r of connectionRecords(env)) {
    if (r.room !== room || r.transport !== "cli" || r.seat || typeof r.chatId !== "string" || !matches(r.chatId)) continue;
    if (existsSync(seatFile(room, r, env))) return r.chatId;
  }
}

function seatFile(room: string, c: Connection, env: NodeJS.ProcessEnv): string {
  const key = createHash("sha256").update(JSON.stringify([room, c.chatId, c.seat])).digest("hex");
  return join(membersDir(env), key + ".seat");
}

/** Check the actual write locations before registering presence. Only the random
 * credential resumes a seat. Chat IDs are lookup keys on the local machine. */
export function prepareMembership(room: string, c: Connection, env: NodeJS.ProcessEnv): string {
  const dir = membersDir(env);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const probe = join(dir, randomBytes(12).toString("hex") + ".tmp");
    writeFileSync(probe, "", { mode: 0o600, flag: "wx" });
    rmSync(probe);
    appendFileSync(journal(env), "", { mode: 0o600 });
    if (!c.chatId && !c.seat) return randomBytes(32).toString("hex");
    const path = seatFile(room, c, env);
    if (!existsSync(path)) writeFileSync(path, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
    const saved = readFileSync(path, "utf8");
    if (!/^[a-f0-9]{64}$/.test(saved)) throw new Error("Invalid local seat credential");
    return saved;
  } catch (err) {
    throw new Error(`Cannot prepare membership in ${dir}. Set ROOM_MEMBERS_DIR to a private writable directory. ${(err as Error).message}`);
  }
}

export function recordConnection(m: Membership, event: "join" | "resume" | "rejoin" | "leave", env = process.env): void {
  // Deliberately exclude the hub key, token, private credential and message contents.
  const entry = { at: new Date().toISOString(), event, room: m.room, name: m.name, ...m.connection };
  appendFileSync(journal(env), JSON.stringify(entry) + "\n", { mode: 0o600 });
}

export function connections(room?: string, env = process.env): string {
  const out: string[] = [];
  for (const r of connectionRecords(env)) {
    if (room && r.room !== room) continue;
    out.push(`${r.at}  ${r.room}  ${r.event}  ${r.name}  ${r.transport}${r.client ? "/" + r.client : ""}  chat ${r.chatId ? r.chatId + " (" + r.source + ")" : "unknown"}${r.seat ? "  seat " + r.seat : ""}`);
  }
  return out.join("\n") || "No recorded connections.";
}

export function saveMembership(m: Membership, env: NodeJS.ProcessEnv = process.env): void {
  mkdirSync(membersDir(env), { recursive: true, mode: 0o700 });
  const file = memberFile(m.pid, env);
  const temp = file + "." + randomBytes(8).toString("hex") + ".tmp";
  writeFileSync(temp, JSON.stringify({ ...m, stamp: m.stamp ?? processStamp(m.pid) }), { mode: 0o600, flag: "wx" });
  try { renameSync(temp, file); }
  finally { rmSync(temp, { force: true }); }
}

export function dropMembership(pid: number, env: NodeJS.ProcessEnv = process.env): void {
  rmSync(memberFile(pid, env), { force: true });
}

export function memberships(env: NodeJS.ProcessEnv = process.env, prune = true): Membership[] {
  const dir = membersDir(env);
  if (!existsSync(dir)) return [];
  const out: Membership[] = [];
  for (const f of readdirSync(dir)) {
    if (!/^[1-9]\d*\.json$/.test(f)) continue;
    try {
      const m = JSON.parse(readFileSync(join(dir, f), "utf8")) as Membership;
      if (f !== `${m.pid}.json` || typeof m.token !== "string" || typeof m.room !== "string" || !Number.isSafeInteger(m.pid)) continue;
      // Hooks may run where `ps` is unavailable. Keep an uncertain but still
      // running MCP member; the keyed host endpoint validates its token later.
      if (alive(m.pid) && (!m.stamp || processOwnerStatus(m) !== "dead")) out.push(m);
      else if (prune) rmSync(join(dir, f), { force: true });
    } catch {
      /* half written */
    }
  }
  return out;
}

const WRAPPERS = new Set(["sh", "bash", "zsh", "dash", "fish", "env", "npx", "npm", "pnpm", "pnpx", "bunx", "uvx", "cmd", "cmd.exe"]);

/** A process's parent and command name. */
export type ProcInfo = (pid: number) => { ppid: number; comm: string } | undefined;

export const procInfo: ProcInfo = (pid) => {
  try {
    const out = execFileSync("ps", ["-o", "ppid=,comm=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 }).trim();
    const m = /^(\d+)\s+(.*)$/.exec(out);
    return m ? { ppid: Number(m[1]), comm: basename(m[2].trim()) } : undefined;
  } catch {
    return undefined;
  }
};

/** The harness that started this process: its parent, or past a shell or npx wrapping it. */
export function harnessPid(self: number = process.pid, info: ProcInfo = procInfo): number {
  let pid = info(self)?.ppid ?? process.ppid;
  for (let i = 0; i < 4; i++) {
    const p = info(pid);
    if (!p || !WRAPPERS.has(p.comm.replace(/^-/, ""))) break;
    pid = p.ppid;
  }
  return pid;
}

/** This process and its ancestors, nearest first. */
export function ancestors(self: number = process.pid, info: ProcInfo = procInfo, depth = 10): number[] {
  const out: number[] = [];
  let pid = self;
  for (let i = 0; i < depth && pid > 1; i++) {
    out.push(pid);
    const p = info(pid);
    if (!p) break;
    pid = p.ppid;
  }
  return out;
}
