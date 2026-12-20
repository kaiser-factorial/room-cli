/** Global identity and per-workspace state for managed conversations. */
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmodSync, closeSync, copyFileSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, realpathSync,
  readdirSync, renameSync, unlinkSync, writeFileSync, lstatSync,
} from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { configDir } from "./settings.js";
import { acquireProcessClaim, activeProcessClaim, processOwnerStatus, processStamp, sqliteClaimIdle } from "./process-lock.js";

export interface ManagedEpisode {
  id: string;
  cwd: string;
  stateDir: string;
  worktreeDir: string;
  started: string;
  updated: string;
  /** The local source of a migrated room; retained for diagnostics. */
  legacyDir?: string;
  repoIdentity?: string;
  /** Becomes true only after the room has started and saved successfully. */
  ready?: boolean;
}

export interface ManagedRoomRecord {
  id: string;
  name: string;
  started: string;
  updated: string;
  activeEpisodeId?: string;
  episodes: ManagedEpisode[];
  /** Set only by the explicit conversion of an existing hosted conversation. */
  hosted?: { human: string; entries: number; migratedAt: string };
}

export interface ManagedLease {
  record: ManagedRoomRecord;
  episode: ManagedEpisode;
  previousEpisode?: ManagedEpisode;
  newEpisode: boolean;
  transcriptPath: string;
  commit(): void;
  release(): void;
}

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,100}$/;
const readable = (path: string) => existsSync(path) ? readFileSync(path, "utf8") : "";
const hash = (v: Buffer | string) => createHash("sha256").update(v).digest("hex");
const randomId = (prefix: string) => `${prefix}-${randomBytes(8).toString("hex")}`;

export function managedRoomsDir(env: NodeJS.ProcessEnv = process.env): string { return join(configDir(env), "rooms"); }
/** Kept separate from meta.json, which old hosts overwrite on startup. */
export function hostedBindingPath(name: string, env: NodeJS.ProcessEnv): string {
  if (!/^[\w.-]+$/.test(name) || name === "." || name === ".." || name === "members") throw new Error("Invalid source room name");
  return join(configDir(env), "hubs", name, "migration.json");
}
export function managedRoomDir(id: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!ID.test(id) || id === "." || id === "..") throw new Error(`invalid managed room id: ${id}`);
  return join(managedRoomsDir(env), id);
}
export function managedTranscriptPath(id: string, env: NodeJS.ProcessEnv = process.env): string { return join(managedRoomDir(id, env), "transcript.jsonl"); }
const manifestPath = (id: string, env: NodeJS.ProcessEnv) => join(managedRoomDir(id, env), "manifest.json");
const canonical = (cwd: string): string => realpathSync(resolve(cwd));
const repoIdentity = (cwd: string): string | undefined => {
  try { return realpathSync(resolve(cwd, execFileSync("git", ["-C", cwd, "rev-parse", "--git-common-dir"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim())); }
  catch { return undefined; }
};
const privateDir = (path: string) => { mkdirSync(path, { recursive: true, mode: 0o700 }); chmodSync(path, 0o700); };
const privateCopy = (from: string, to: string) => { copyFileSync(from, to); chmodSync(to, 0o600); if (hash(readFileSync(from)) !== hash(readFileSync(to))) throw new Error(`copy verification failed: ${basename(from)}`); };

function writeManifest(record: ManagedRoomRecord, env: NodeJS.ProcessEnv): void {
  const path = manifestPath(record.id, env);
  privateDir(managedRoomDir(record.id, env));
  const temp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temp, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
  renameSync(temp, path);
}

export function readManagedRoom(id: string, env: NodeJS.ProcessEnv = process.env): ManagedRoomRecord | undefined {
  const path = manifestPath(id, env);
  if (!existsSync(path)) return undefined;
  const parsed = JSON.parse(readFileSync(path, "utf8")) as ManagedRoomRecord;
  if (parsed.id !== id || !Array.isArray(parsed.episodes)) throw new Error(`invalid managed room manifest: ${path}`);
  // Publishing the source binding is the single commit point. A crash
  // between writing the manifest and switching the binding leaves no
  // second resumable conversation in the room list.
  if (parsed.hosted) {
    const path = hostedBindingPath(parsed.name, env);
    if (!existsSync(path) || JSON.parse(readFileSync(path, "utf8")).managedId !== id) return;
  }
  return parsed;
}

/** Reserve a conversation for an offline import. No seat, session, worktree,
 * permission or previous Git state is created by the migration. */
export function hostedRecord(cwd: string, name: string, human: string, started: string, entries: number, env: NodeJS.ProcessEnv): ManagedRoomRecord {
  const here = canonical(cwd);
  if (!lstatSync(here).isDirectory()) throw new Error("The migration project must be a directory");
  if (rawManagedRooms(env).some(r => r.name === name && r.episodes.some(e => e.cwd === here)) ||
      existsSync(join(here, ".room", name, "state.json"))) {
    throw new Error(`A native room named "${name}" already exists here. Choose another project or resolve the collision first.`);
  }
  const id = randomId("room");
  const episodeId = randomId("ep");
  const now = new Date().toISOString();
  return {
    id, name, started, updated: now, hosted: { human, entries, migratedAt: now },
    episodes: [{
      id: episodeId, cwd: here, started: now, updated: now, ready: false, repoIdentity: repoIdentity(here),
      stateDir: join(managedRoomDir(id, env), "episodes", episodeId),
      worktreeDir: join(here, ".room", id, episodeId),
    }],
  };
}

/** List canonical global records. Legacy records are imported lazily first. */
export function listManagedRooms(env: NodeJS.ProcessEnv = process.env): ManagedRoomRecord[] {
  migrateLegacyRooms(env);
  const dir = managedRoomsDir(env);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((id) => {
    if (!ID.test(id) || !existsSync(join(dir, id, "manifest.json"))) return [];
    try { const room = readManagedRoom(id, env); return room ? [room] : []; }
    catch { return []; }
  }).sort((a, b) => b.updated.localeCompare(a.updated));
}

/** Id wins. A display name is accepted only when unambiguous. */
export function resolveManagedRoom(ref: string, env: NodeJS.ProcessEnv = process.env): ManagedRoomRecord | undefined {
  const all = listManagedRooms(env);
  const exact = all.find((r) => r.id === ref);
  if (exact) return exact;
  const matches = all.filter((r) => r.name === ref);
  if (matches.length > 1) throw new Error(`several rooms are named "${ref}": ${matches.map((r) => `${r.id} (${r.episodes.at(-1)?.cwd ?? "?"})`).join(", ")}; resume by id`);
  return matches[0];
}

export function managedNameExists(cwd: string, name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const target = canonical(cwd);
  return listManagedRooms(env).some((r) => r.name === name && r.episodes.some((e) => e.cwd === target)) || existsSync(join(target, ".room", name, "state.json"));
}
export function freshManagedName(cwd: string, base = "main", env: NodeJS.ProcessEnv = process.env): string {
  if (!managedNameExists(cwd, base, env)) return base;
  for (let i = 2; ; i++) if (!managedNameExists(cwd, `${base}-${i}`, env)) return `${base}-${i}`;
}

export function createManagedRoom(cwd: string, name: string, env: NodeJS.ProcessEnv = process.env, requestedId?: string): ManagedRoomRecord {
  if (!name.trim() || /[\x00-\x1f/\\]/.test(name)) throw new Error(`invalid room name: ${JSON.stringify(name)}`);
  const id = requestedId ?? randomId("room");
  const dir = managedRoomDir(id, env);
  if (existsSync(dir)) throw new Error(`room id already exists: ${id}`);
  canonical(cwd); // Fail before creating a global entry for a missing directory.
  privateDir(managedRoomsDir(env));
  privateDir(dir);
  const now = new Date().toISOString();
  const record: ManagedRoomRecord = { id, name, started: now, updated: now, episodes: [] };
  writeManifest(record, env);
  return record;
}

/** An exclusive global writer claim; dead claims never block the next session. */
export function acquireManagedRoomLock(id: string, env: NodeJS.ProcessEnv = process.env): () => void {
  const dir = managedRoomDir(id, env);
  const oldLock = join(dir, "lock");
  const guard = join(dir, "lock.reclaim");
  let release: ReturnType<typeof acquireProcessClaim>;
  try { release = acquireProcessClaim(dir, "lock"); }
  catch (err) { throw new Error(`room ${id} is already open or its lock needs inspection: ${(err as Error).message}`); }
  const mine = { pid: process.pid, stamp: processStamp(process.pid), nonce: randomBytes(16).toString("hex"), lockKind: release.kind };
  let ownsGuard = false;
  let ownsLegacy = false;
  const clearGuard = () => {
    if (!ownsGuard) return;
    try {
      const held = JSON.parse(readFileSync(guard, "utf8")) as typeof mine;
      if (held.nonce === mine.nonce) unlinkSync(guard);
    } catch { /* already gone */ }
    ownsGuard = false;
  };
  try {
    // The old Room binary uses this exact guard while replacing `lock`.
    // New guards carry an owner and SQLite marker, so their crash can be
    // recovered. An ownerless old guard remains ambiguous and fails closed.
    let priorGuard: { pid?: number; stamp?: string; nonce?: string; lockKind?: string } | undefined;
    try {
      const stat = lstatSync(guard);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`room ${id} has an unsafe legacy reclaim guard at ${guard}`);
      try { priorGuard = JSON.parse(readFileSync(guard, "utf8")) as typeof priorGuard; }
      catch { /* ownerless legacy guard */ }
      if (!(mine.lockKind === "sqlite" && priorGuard?.lockKind === "sqlite") && processOwnerStatus(priorGuard) !== "dead") {
        throw new Error(`room ${id} has a legacy reclaim guard at ${guard}; verify no older Room process is running before removing it`);
      }
      unlinkSync(guard);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    const tempGuard = `${guard}.${mine.nonce}.tmp`;
    writeFileSync(tempGuard, JSON.stringify(mine), { flag: "wx", mode: 0o600 });
    try { linkSync(tempGuard, guard); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`room ${id} has a legacy reclaim guard at ${guard}; try again`);
      throw err;
    } finally { unlinkSync(tempGuard); }
    ownsGuard = true;
    if (existsSync(oldLock)) {
      if (!lstatSync(oldLock).isFile()) throw new Error(`room ${id} has an unsafe legacy lock at ${oldLock}`);
      let held: { pid?: number; stamp?: string; lockKind?: string } | undefined;
      try { held = JSON.parse(readFileSync(oldLock, "utf8")) as { pid?: number; stamp?: string; lockKind?: string }; }
      catch { throw new Error(`room ${id} has an unreadable legacy lock at ${oldLock}`); }
      // A new SQLite lease proves an earlier SQLite owner released its OS
      // lock even if that owner's PID has since been reused.
      if (!(mine.lockKind === "sqlite" && held.lockKind === "sqlite") && processOwnerStatus(held) !== "dead") {
        throw new Error(`room ${id} is already open in process ${held.pid ?? "unknown"}`);
      }
      unlinkSync(oldLock);
    }
    const fd = openSync(oldLock, "wx", 0o600);
    try { writeFileSync(fd, JSON.stringify(mine)); }
    catch (err) { unlinkSync(oldLock); throw err; }
    finally { closeSync(fd); }
    ownsLegacy = true;
    return () => {
      try {
        const held = JSON.parse(readFileSync(oldLock, "utf8")) as typeof mine;
        if (held.nonce === mine.nonce) unlinkSync(oldLock);
      } catch { /* already gone */ }
      release();
    };
  } catch (err) {
    if (ownsLegacy) {
      try {
        const held = JSON.parse(readFileSync(oldLock, "utf8")) as typeof mine;
        if (held.nonce === mine.nonce) unlinkSync(oldLock);
      } catch { /* already gone */ }
    }
    // Keep the SQLite lease until our guard is gone. Releasing it first lets
    // another claimant mistake this still-live guard for a crashed one.
    clearGuard();
    release();
    throw err;
  } finally {
    clearGuard();
  }
}

export function managedRoomRunning(id: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const dir = managedRoomDir(id, env);
  if (activeProcessClaim(dir, "lock")) return true;
  const sqliteIdle = sqliteClaimIdle(dir, "lock");
  const guard = join(dir, "lock.reclaim");
  try {
    const stat = lstatSync(guard);
    if (!stat.isFile() || stat.isSymbolicLink()) return true;
    const held = JSON.parse(readFileSync(guard, "utf8")) as { pid?: number; stamp?: string; lockKind?: string };
    if (!(held.lockKind === "sqlite" && sqliteIdle === true) && processOwnerStatus(held) !== "dead") return true;
  } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") return true; }
  const path = join(dir, "lock");
  if (!existsSync(path)) return false;
  try {
    const held = JSON.parse(readFileSync(path, "utf8")) as { pid?: number; stamp?: string; lockKind?: string };
    if (held.lockKind === "sqlite" && sqliteIdle === true) return false;
    return processOwnerStatus(held) !== "dead";
  } catch { return true; }
}

export function prepareManagedEpisode(id: string, cwd: string, env: NodeJS.ProcessEnv = process.env): ManagedLease {
  const release = acquireManagedRoomLock(id, env);
  try {
    const record = readManagedRoom(id, env);
    if (!record) throw new Error(`no saved room ${id}`);
    const here = canonical(cwd);
    const previousEpisode = record.episodes.find((e) => e.id === record.activeEpisodeId);
    const repo = repoIdentity(here);
    let episode = [...record.episodes].reverse().find((e) => e.cwd === here && e.repoIdentity === repo);
    const newEpisode = !episode || episode.ready === false;
    if (!episode) {
      const episodeId = randomId("ep");
      const stateDir = join(managedRoomDir(id, env), "episodes", episodeId);
      const worktreeDir = join(here, ".room", id, episodeId);
      privateDir(stateDir);
      episode = { id: episodeId, cwd: here, stateDir, worktreeDir, started: new Date().toISOString(), updated: new Date().toISOString(), ready: false, repoIdentity: repo };
      record.episodes.push(episode);
    }
    if (newEpisode) writeManifest(record, env);
    const commit = () => {
      episode!.updated = new Date().toISOString();
      episode!.ready = true;
      record.activeEpisodeId = episode!.id;
      record.updated = episode!.updated;
      writeManifest(record, env);
    };
    return { record, episode, previousEpisode, newEpisode, transcriptPath: managedTranscriptPath(id, env), commit, release };
  } catch (err) { release(); throw err; }
}

/** The last saved lineup, independent of the caller's current project. */
export function savedManagedSeats(record: ManagedRoomRecord): string[] {
  const episode = record.episodes.find((e) => e.id === record.activeEpisodeId) ?? record.episodes.at(-1);
  if (!episode) return [];
  try {
    const s = JSON.parse(readFileSync(join(episode.stateDir, "state.json"), "utf8")) as { seats?: string[]; sessions?: Record<string, string> };
    return s.seats ?? Object.keys(s.sessions ?? {});
  } catch { return []; }
}

/**
 * Import closed project-local logs. Worktrees remain in the original project;
 * verified backup copies stay in global config for rollback. The manifest is
 * published before local originals are removed, so an interruption is safe.
 */
export function migrateLegacyRooms(env: NodeJS.ProcessEnv = process.env): void {
  const index = join(configDir(env), "rooms.jsonl");
  if (!existsSync(index)) return;
  const failures: string[] = [];
  for (const line of readFileSync(index, "utf8").split("\n")) {
    let item: { cwd: string; name: string };
    try { item = JSON.parse(line) as { cwd: string; name: string }; if (!item.cwd || !item.name) continue; }
    catch { continue; }
    try {
      const source = safeLegacySource(item);
      if (!source) continue;
      const { cwd, legacy, oldState, pidFile } = source;
      if (existsSync(pidFile)) {
        const [pidText, ...started] = readable(pidFile).trim().split(" ");
        const pid = Number(pidText);
        if (pid) {
          try {
            process.kill(pid, 0);
            const observed = processStamp(pid);
            if (!started.length || !observed || observed === started.join(" ")) continue;
          } catch { /* closed */ }
        }
      }
      const known = rawManagedRooms(env).some((r) => r.episodes.some((e) => e.legacyDir === legacy));
      if (known) continue;
      migrateOne(cwd, item.name, legacy, env);
    } catch (err) { failures.push(`${JSON.stringify(item)}: ${(err as Error).message}`); }
  }
  if (failures.length) throw new Error(`could not migrate ${failures.length} legacy room(s); originals are unchanged or backed up:\n${failures.join("\n")}`);
}

/** Indexed paths are historical data, so validate them before reading or deleting anything. */
function safeLegacySource(item: { cwd: unknown; name: unknown }): { cwd: string; legacy: string; oldState: string; pidFile: string } | undefined {
  if (typeof item.cwd !== "string" || !isAbsolute(item.cwd)) throw new Error("legacy project path must be absolute");
  if (typeof item.name !== "string" || !item.name || item.name === "." || item.name === ".." || /[\x00-\x1f/\\]/.test(item.name)) {
    throw new Error("invalid legacy room name");
  }
  if (!existsSync(item.cwd)) return undefined;
  const cwd = canonical(item.cwd);
  const root = join(cwd, ".room");
  if (!existsSync(root)) return undefined;
  const rootStat = lstatSync(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error("legacy .room path must be a real directory");
  const legacy = join(root, item.name);
  if (!existsSync(legacy)) return undefined;
  const roomStat = lstatSync(legacy);
  if (roomStat.isSymbolicLink() || !roomStat.isDirectory()) throw new Error("legacy room path must be a real directory");
  const oldState = join(legacy, "state.json");
  if (!existsSync(oldState)) return undefined;
  for (const file of [oldState, join(legacy, "transcript.jsonl"), join(legacy, "transcript.jsonl.gz"), join(legacy, "pid")]) {
    if (!existsSync(file)) continue;
    const stat = lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`legacy ${basename(file)} must be a real file`);
  }
  return { cwd, legacy, oldState, pidFile: join(legacy, "pid") };
}

function rawManagedRooms(env: NodeJS.ProcessEnv): ManagedRoomRecord[] {
  const dir = managedRoomsDir(env);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((id) => {
    if (!ID.test(id) || !existsSync(join(dir, id, "manifest.json"))) return [];
    try { const r = readManagedRoom(id, env); return r ? [r] : []; } catch { return []; }
  });
}

function migrateOne(cwd: string, name: string, legacy: string, env: NodeJS.ProcessEnv): void {
  const oldState = join(legacy, "state.json");
  const oldTranscript = join(legacy, "transcript.jsonl");
  const oldArchived = oldTranscript + ".gz";
  const transcript = existsSync(oldTranscript) ? oldTranscript : existsSync(oldArchived) ? oldArchived : undefined;
  const id = randomId("room");
  const dir = managedRoomDir(id, env);
  const episodeId = randomId("ep");
  const episodeDir = join(dir, "episodes", episodeId);
  const backup = join(dir, "migration-backup");
  privateDir(managedRoomsDir(env));
  privateDir(episodeDir);
  privateDir(backup);
  privateCopy(oldState, join(episodeDir, "state.json"));
  privateCopy(oldState, join(backup, "state.json"));
  if (transcript) {
    const target = join(dir, basename(transcript));
    privateCopy(transcript, target);
    privateCopy(transcript, join(backup, basename(transcript)));
  }
  const now = new Date().toISOString();
  const episode: ManagedEpisode = { id: episodeId, cwd: existsSync(cwd) ? canonical(cwd) : resolve(cwd), stateDir: episodeDir, worktreeDir: legacy, started: now, updated: now, legacyDir: legacy, ready: true, repoIdentity: existsSync(cwd) ? repoIdentity(cwd) : undefined };
  const started = (() => { try { return (JSON.parse(readFileSync(oldState, "utf8")) as { started?: string }).started ?? now; } catch { return now; } })();
  writeManifest({ id, name, started, updated: now, activeEpisodeId: episodeId, episodes: [episode] }, env);
  unlinkSync(oldState);
  if (transcript) unlinkSync(transcript);
}
