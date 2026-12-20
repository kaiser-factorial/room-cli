/** Offline, one-way promotion of a hosted conversation. The join name,
 * membership directory and durable seat file never move. */
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readMessage } from "@kaiser-factorial/room-protocol";
import { hostedEntry, sharedEntry } from "../coordination/managed.js";
import { storedMessage, type SharedMessage } from "../coordination/model.js";
import { hostedBindingPath, hostedRecord, managedRoomDir, managedRoomsDir, readManagedRoom } from "../managed-store.js";
import { Hub, hubFile, hubsDir, migratedRoomId, safeName, type HubPin } from "./hub.js";

const files = ["transcript.jsonl", "meta.json", "pins.json", "seats.json"] as const;
type Snapshot = Map<typeof files[number], Buffer>;

function requireDirectory(path: string) {
  if (!existsSync(path) || !lstatSync(path).isDirectory()) throw new Error(`Expected a real directory at ${path}`);
}

/** Inspect raw input. Interactive history tolerates torn lines but migrating
 * a partial transcript would silently change the meaning of an inbox. */
function snapshot(dir: string): Snapshot {
  const result: Snapshot = new Map();
  for (const file of files) {
    const path = join(dir, file);
    try {
      if (!lstatSync(path).isFile()) throw new Error(`Unsafe hosted file: ${file}`);
      result.set(file, readFileSync(path));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  return result;
}

function decode(data: Buffer): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(data);
}

function parse(data: Buffer | undefined, label: string, fallback: unknown) {
  if (!data) return fallback;
  try { return JSON.parse(decode(data)); }
  catch { throw new Error(`Cannot migrate unreadable ${label}. Check the original file.`); }
}

function validate(source: Snapshot) {
  const data = source.get("transcript.jsonl");
  if (!data) throw new Error("No saved hosted transcript to migrate");
  const messages: SharedMessage[] = [];
  const byId = new Map<number, SharedMessage>();
  for (const [i, line] of decode(data).split("\n").entries()) {
    if (!line.trim()) continue;
    try {
      const raw = JSON.parse(line);
      const m = readMessage(raw);
      if (!m || !m.from || m.id <= (messages.at(-1)?.id ?? 0) || !Number.isFinite(Date.parse(m.at)) ||
        (m.re !== undefined && !byId.has(m.re))) throw new Error();
      const msg = storedMessage(m, raw);
      // Never silently drop routing or coordination fields on import.
      if (!isDeepStrictEqual(JSON.parse(JSON.stringify(msg)), raw) ||
          (msg.action?.ref !== undefined && !byId.has(msg.action.ref))) throw new Error();
      byId.set(m.id, msg);
      messages.push(msg);
    } catch {
      throw new Error(`Invalid hosted entry on line ${i + 1}. Check its ID, links and fields before migrating.`);
    }
  }
  if (!messages.length) throw new Error("Empty hosted transcript");
  const rawPins = parse(source.get("pins.json"), "pins.json", []);
  if (!Array.isArray(rawPins) || rawPins.length > 20) throw new Error("Invalid hosted pins");
  const pins: HubPin[] = rawPins.map(p => {
    const author = byId.get(p?.id)?.from;
    if (!author || typeof p.text !== "string" || typeof p.at !== "string" ||
        !Number.isFinite(Date.parse(p.at)) || (p.author !== undefined && typeof p.author !== "string"))
      throw new Error("Invalid pin or missing source post");
    return { id: p.id, text: p.text, at: p.at, author: p.author || author };
  });
  const seats = parse(source.get("seats.json"), "seats.json", []);
  const lastId = messages.at(-1)!.id;
  const position = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= lastId;
  if (!Array.isArray(seats) || seats.some(s => !s || !/^[0-9a-f]{64}$/.test(s.id) || !s.name || typeof s.name !== "string" ||
      !position(s.cursor) || (s.subscription && !position(s.subscription.since)) ||
      (s.wakeLog && !byId.has(s.wakeLog.id)) || (s.lastPost !== undefined && !byId.has(s.lastPost))) ||
      new Set(seats.map(s => s.id)).size !== seats.length)
    throw new Error("Invalid saved participant or read position. Check seats.json before migrating.");
  return { messages, pins, lastId, seats: seats.length };
}

function writeVerified(path: string, data: Buffer | string) {
  writeFileSync(path, data, { flag: "wx", mode: 0o600, flush: true });
  if (!readFileSync(path).equals(Buffer.from(data))) throw new Error(`Write verification failed at ${path}`);
}

export interface MigrationOptions {
  cwd: string;
  apply?: boolean;
  human?: string;
  env?: NodeJS.ProcessEnv;
}

export async function migrateHosted(name: string, options: MigrationOptions) {
  const env = options.env ?? process.env;
  if (!safeName(name)) throw new Error("Invalid hosted room name");
  const root = hubsDir(env);
  const dir = join(root, name);
  requireDirectory(root);
  requireDirectory(dir);
  const inspect = (apply: boolean) => {
    const existing = migratedRoomId(name, env);
    if (existing) {
      const record = readManagedRoom(existing, env)!;
      return { state: "already migrated" as const, name, id: existing, cwd: record.episodes[0].cwd,
        entries: record.hosted!.entries, backup: join(managedRoomDir(existing, env), "hosted-backup") };
    }
    const source = snapshot(dir);
    const meta = parse(source.get("meta.json"), "meta.json", {});
    if (!meta || typeof meta !== "object" || Array.isArray(meta)) throw new Error("Invalid hosted metadata");
    if (meta.managedId) throw new Error("This name already belongs to a native hybrid room");
    const human = options.human ?? meta.human;
    if (typeof human !== "string" || !human.trim() || /[\r\n\0]/.test(human))
      throw new Error("Supply --human for an older room without a saved host name");
    const { messages, pins, seats, lastId } = validate(source);
    const record = hostedRecord(options.cwd, name, human, messages[0].at, messages.length, env);
    const summary = { name, cwd: record.episodes[0].cwd, entries: messages.length, lastId, pins: pins.length, seats,
      actions: messages.filter(m => m.action).length, replies: messages.filter(m => m.re).length,
      withoutAuthorId: messages.filter(m => m.from !== "room" && !m.authorId).length };
    if (!apply) return { state: "preview" as const, ...summary };

    const rooms = managedRoomsDir(env);
    mkdirSync(rooms, { recursive: true, mode: 0o700 });
    requireDirectory(rooms);
    const id = record.id;
    const target = managedRoomDir(id, env);
    const backup = join(target, "hosted-backup");
    const next = join(dir, `.migration-${id}.tmp`);
    let published = false;
    mkdirSync(target, { mode: 0o700 });
    try {
      mkdirSync(backup, { mode: 0o700 });
      for (const [file, data] of source) writeVerified(join(backup, file), data);
      const entries = messages.map(hostedEntry);
      const log = entries.map(e => JSON.stringify(e)).join("\n") + "\n";
      if (!isDeepStrictEqual(entries.map(sharedEntry), messages)) throw new Error("Conversion did not preserve the source messages");
      writeVerified(join(target, "transcript.jsonl"), log);
      if (pins.length) writeVerified(join(target, "pins.json"), JSON.stringify(pins) + "\n");
      mkdirSync(record.episodes[0].stateDir, { recursive: true, mode: 0o700 });
      writeVerified(join(target, "manifest.json"), JSON.stringify(record, null, 2) + "\n");
      writeVerified(next, JSON.stringify({ managedId: id }) + "\n");
      if (!isDeepStrictEqual(source, snapshot(dir))) throw new Error("Hosted files changed during migration");
      // All readers use this atomic switch. Original log and pins remain
      // intact. The existing seat database and connection journal stay live.
      linkSync(next, hostedBindingPath(name, env));
      published = true;
      return { state: "migrated" as const, ...summary, id, backup };
    } finally {
      if (!published) rmSync(target, { recursive: true, force: true });
      rmSync(next, { force: true });
    }
  };
  if (existsSync(hubFile(name, env)) || existsSync(join(dir, "owner.json")) || existsSync(join(dir, "owner.reclaim.json")))
    throw new Error("Close the hosted room before migrating. For a stale descriptor, reopen it and quit cleanly.");
  const preview = inspect(false);
  if (!options.apply || preview.state === "already migrated") return preview;
  return Hub.offline(name, env, () => inspect(true));
}
