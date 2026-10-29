/** Crash-recoverable, process-owned claims for global Room resources. */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, linkSync, lstatSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

export interface ProcessOwner {
  pid: number;
  /** Raw `ps -o lstart` for older Room binaries that read claim files. */
  stamp?: string;
  /** A more precise Linux start identity when /proc is available. */
  startProof?: string;
  nonce: string;
  /** This claim is fenced by a crash-released SQLite write transaction. */
  lockKind?: "sqlite";
}
export type ProcessOwnerStatus = "live" | "dead" | "unknown";
export type ProcessClaimRelease = (() => void) & { kind: "sqlite" | "candidate" };

type SQLiteDatabase = import("node:sqlite").DatabaseSync;
type SQLiteConstructor = typeof import("node:sqlite").DatabaseSync;

// Node 22.0-22.12 did not expose this built-in module without an experimental
// flag. They retain the conservative candidate-file protocol below.
const SQLite: SQLiteConstructor | undefined = (() => {
  try { return (createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: SQLiteConstructor }).DatabaseSync; }
  catch { return undefined; }
})();

function psStart(pid: number): string | undefined {
  try {
    return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().replace(/\s+/g, " ") || undefined;
  } catch { return undefined; }
}

const linuxBootId = (() => {
  if (process.platform !== "linux") return undefined;
  try { return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || undefined; }
  catch { return undefined; }
})();

function procStart(pid: number): string | undefined {
  if (!linuxBootId) return undefined;
  try {
    // Field 2 (comm) can contain spaces and parentheses. Start at the last
    // closing parenthesis, then field 22 is the 20th remaining field.
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    const end = raw.lastIndexOf(")");
    const ticks = end < 0 ? undefined : raw.slice(end + 2).trim().split(/\s+/)[19];
    return ticks ? `${linuxBootId}:${ticks}` : undefined;
  } catch { return undefined; }
}

/** Kept raw for compatibility with candidate files read by the prior build. */
export function processStamp(pid: number): string | undefined { return psStart(pid); }

export function processOwnerStatus(
  owner: { pid?: number; stamp?: string; startProof?: string } | undefined,
  observeStamp: (pid: number) => string | undefined = processStamp,
): ProcessOwnerStatus {
  if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid! <= 0) return "unknown";
  try { process.kill(owner.pid!, 0); }
  catch (err) { return (err as NodeJS.ErrnoException).code === "ESRCH" ? "dead" : "unknown"; }
  if (observeStamp === processStamp && /^proc:[0-9a-f-]+:\d+$/.test(owner.startProof ?? "")) {
    const observed = procStart(owner.pid!);
    if (observed) return `proc:${observed}` === owner.startProof ? "live" : "dead";
  }
  // The previous build's synthetic self stamp cannot be observed from a
  // different process. Comparing it with `ps` would falsely evict a live one.
  if (owner.stamp?.startsWith("self-")) return "unknown";
  const observed = observeStamp(owner.pid!);
  if (!owner.stamp || !observed) return "unknown";
  return observed === owner.stamp ? "live" : "dead";
}

const candidateName = (prefix: string, nonce: string) => `${prefix}.${nonce}.claim`;
const candidatePattern = (prefix: string) => new RegExp(`^${prefix}\\.[a-f0-9]{32}\\.claim$`);
const sqlitePath = (dir: string, prefix: string) => join(dir, `${prefix}.sqlite`);

function sqliteLease(dir: string, prefix: string): SQLiteDatabase {
  const path = sqlitePath(dir, prefix);
  try { writeFileSync(path, "", { flag: "wx", mode: 0o600 }); }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`unsafe process lock file ${path}`);
  chmodSync(path, 0o600);
  const db = new SQLite!(path);
  try {
    db.exec("PRAGMA busy_timeout = 0");
    db.exec("BEGIN IMMEDIATE");
    return db;
  } catch (err) { db.close(); throw err; }
}

function releaseSQLite(db: SQLiteDatabase | undefined): void {
  if (!db) return;
  try { db.exec("ROLLBACK"); }
  finally { db.close(); }
}

/** Whether a previously created SQLite claim has no current OS lock holder. */
export function sqliteClaimIdle(dir: string, prefix: string): boolean | undefined {
  if (!SQLite || !existsSync(sqlitePath(dir, prefix))) return undefined;
  let db: SQLiteDatabase | undefined;
  try { db = sqliteLease(dir, prefix); }
  catch { return false; }
  releaseSQLite(db);
  return true;
}

/** Unknown or malformed legacy claims remain blockers. */
export function activeProcessClaim(dir: string, prefix: string): boolean {
  if (!existsSync(dir)) return false;
  let db: SQLiteDatabase | undefined;
  if (SQLite && existsSync(sqlitePath(dir, prefix))) {
    try { db = sqliteLease(dir, prefix); }
    catch { return true; }
  }
  try {
    const pattern = candidatePattern(prefix);
    for (const name of readdirSync(dir)) {
      if (!pattern.test(name)) continue;
      const path = join(dir, name);
      try {
        if (!lstatSync(path).isFile()) return true;
        const owner = JSON.parse(readFileSync(path, "utf8")) as ProcessOwner;
        // Holding the SQLite write lock proves that no marked claim can be
        // active. A still-preparing claimant must recheck its own candidate.
        if (db && owner.lockKind === "sqlite") continue;
        if (processOwnerStatus(owner) !== "dead") return true;
      } catch { return true; }
    }
    return false;
  } finally {
    releaseSQLite(db);
  }
}

/**
 * Publish a complete candidate for compatibility with older Room binaries,
 * then acquire a kernel-backed SQLite write lock. Once acquired, this process
 * can reclaim an abandoned SQLite candidate even if its PID has been reused.
 */
export function acquireProcessClaim(dir: string, prefix: string): ProcessClaimRelease {
  if (!/^[A-Za-z0-9_-]+$/.test(prefix)) throw new Error("invalid process claim prefix");
  const nonce = randomBytes(16).toString("hex");
  const start = procStart(process.pid);
  const mine: ProcessOwner = {
    pid: process.pid,
    stamp: processStamp(process.pid),
    startProof: start ? `proc:${start}` : undefined,
    nonce,
    lockKind: SQLite ? "sqlite" : undefined,
  };
  const path = join(dir, candidateName(prefix, nonce));
  const temp = join(dir, `.${candidateName(prefix, nonce)}.tmp`);
  writeFileSync(temp, JSON.stringify(mine), { flag: "wx", mode: 0o600 });
  try { linkSync(temp, path); }
  finally { unlinkSync(temp); }
  let db: SQLiteDatabase | undefined;
  try {
    if (SQLite) db = sqliteLease(dir, prefix);
    const pattern = candidatePattern(prefix);
    for (const name of readdirSync(dir)) {
      if (!pattern.test(name) || name === candidateName(prefix, nonce)) continue;
      const otherPath = join(dir, name);
      let other: ProcessOwner;
      try {
        if (!lstatSync(otherPath).isFile()) throw new Error("not a regular file");
        other = JSON.parse(readFileSync(otherPath, "utf8")) as ProcessOwner;
      } catch { throw new Error(`cannot verify process claim ${otherPath}`); }
      if (db && other.lockKind === "sqlite") {
        // The write lock excludes a prior SQLite owner. Another claimant still
        // preparing must verify its candidate before it can enter.
      } else if (processOwnerStatus(other) !== "dead") {
        throw new Error(`resource is already owned by process ${other.pid ?? "unknown"}`);
      }
      // A candidate filename is never reused, so this cannot remove a new owner.
      try { unlinkSync(otherPath); } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
    }
    const published = JSON.parse(readFileSync(path, "utf8")) as ProcessOwner;
    if (published.nonce !== nonce) throw new Error("process claim was replaced while starting");
    let released = false;
    const release = (() => {
      if (released) return;
      released = true;
      try {
        try {
          const owner = JSON.parse(readFileSync(path, "utf8")) as ProcessOwner;
          if (owner.nonce === nonce && owner.pid === process.pid) unlinkSync(path);
        } catch { /* already removed */ }
      } finally { releaseSQLite(db); }
    }) as ProcessClaimRelease;
    release.kind = db ? "sqlite" : "candidate";
    return release;
  } catch (err) {
    try { unlinkSync(path); } catch { /* already removed */ }
    releaseSQLite(db);
    throw err;
  }
}
