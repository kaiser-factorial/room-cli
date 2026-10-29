/** Crash-recoverable, process-owned claims for global Room resources. */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, linkSync, lstatSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface ProcessOwner { pid: number; stamp?: string; nonce: string }
export type ProcessOwnerStatus = "live" | "dead" | "unknown";
// `ps` is unavailable in some confined runtimes. A process can still verify
// its own claim there; other processes remain uncertain and fail closed.
const selfStamp = `self-${randomBytes(16).toString("hex")}`;

/** The process start time protects a saved PID from being mistaken for its later reuse. */
export function processStamp(pid: number): string | undefined {
  try {
    return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().replace(/\s+/g, " ") || undefined;
  } catch { return pid === process.pid ? selfStamp : undefined; }
}

export function processOwnerStatus(
  owner: { pid?: number; stamp?: string } | undefined,
  observeStamp: (pid: number) => string | undefined = processStamp,
): ProcessOwnerStatus {
  if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid! <= 0) return "unknown";
  try { process.kill(owner.pid!, 0); }
  catch (err) { return (err as NodeJS.ErrnoException).code === "ESRCH" ? "dead" : "unknown"; }
  const observed = observeStamp(owner.pid!);
  if (!owner.stamp || !observed) return "unknown";
  return observed === owner.stamp ? "live" : "dead";
}

const candidateName = (prefix: string, nonce: string) => `${prefix}.${nonce}.claim`;
const candidatePattern = (prefix: string) => new RegExp(`^${prefix}\\.[a-f0-9]{32}\\.claim$`);

/** Unknown or malformed claims remain blockers; they are never reclaimed by guesswork. */
export function activeProcessClaim(dir: string, prefix: string): boolean {
  if (!existsSync(dir)) return false;
  const pattern = candidatePattern(prefix);
  for (const name of readdirSync(dir)) {
    if (!pattern.test(name)) continue;
    const path = join(dir, name);
    try {
      if (!lstatSync(path).isFile()) return true;
      const owner = JSON.parse(readFileSync(path, "utf8")) as ProcessOwner;
      if (processOwnerStatus(owner) !== "dead") return true;
    } catch { return true; }
  }
  return false;
}

/**
 * Publish a complete, unique claim atomically, then inspect all competing claims.
 * Concurrent contenders may both decline, but cannot both acquire. A crashed
 * claimant leaves only a dead claim, which a later claimant can ignore/remove.
 */
export function acquireProcessClaim(dir: string, prefix: string): () => void {
  if (!/^[A-Za-z0-9_-]+$/.test(prefix)) throw new Error("invalid process claim prefix");
  const nonce = randomBytes(16).toString("hex");
  const mine: ProcessOwner = { pid: process.pid, stamp: processStamp(process.pid), nonce };
  const path = join(dir, candidateName(prefix, nonce));
  const temp = join(dir, `.${candidateName(prefix, nonce)}.tmp`);
  writeFileSync(temp, JSON.stringify(mine), { flag: "wx", mode: 0o600 });
  try { linkSync(temp, path); }
  finally { unlinkSync(temp); }
  try {
    const pattern = candidatePattern(prefix);
    for (const name of readdirSync(dir)) {
      if (!pattern.test(name) || name === candidateName(prefix, nonce)) continue;
      const otherPath = join(dir, name);
      let other: ProcessOwner;
      try {
        if (!lstatSync(otherPath).isFile()) throw new Error("not a regular file");
        other = JSON.parse(readFileSync(otherPath, "utf8")) as ProcessOwner;
      } catch { throw new Error(`cannot verify process claim ${otherPath}`); }
      const status = processOwnerStatus(other);
      if (status !== "dead") throw new Error(`resource is already owned by process ${other.pid ?? "unknown"}`);
      // A candidate filename is never reused, so this cannot remove a new owner.
      try { unlinkSync(otherPath); } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
    }
    return () => {
      try {
        const owner = JSON.parse(readFileSync(path, "utf8")) as ProcessOwner;
        if (owner.nonce === nonce && owner.pid === process.pid) unlinkSync(path);
      } catch { /* already removed */ }
    };
  } catch (err) {
    try { unlinkSync(path); } catch { /* already removed */ }
    throw err;
  }
}
