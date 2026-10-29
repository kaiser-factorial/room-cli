import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acquireProcessClaim, activeProcessClaim, processOwnerStatus, sqliteClaimIdle } from "../src/process-lock.js";

const sqlite = (() => {
  try { return Boolean((createRequire(import.meta.url)("node:sqlite") as { DatabaseSync?: unknown }).DatabaseSync); }
  catch { return false; }
})();
const dirs: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "room-sqlite-claim-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

it("does not mistake an old synthetic stamp for a different process start", () => {
  expect(processOwnerStatus({ pid: process.pid, stamp: "self-prior-build" }, () => "real ps start")).toBe("unknown");
});

describe.skipIf(!sqlite)("SQLite process claims", () => {
  it("reclaims a marked crashed claim even if its PID has been reused", () => {
    const dir = scratch();
    const stale = join(dir, `lock.${"a".repeat(32)}.claim`);
    writeFileSync(stale, JSON.stringify({ pid: process.pid, stamp: "unverifiable-old-start", nonce: "a".repeat(32), lockKind: "sqlite" }));
    // Once the SQLite file exists, a free transaction proves this marked
    // claim is abandoned even though its PID appears live.
    writeFileSync(join(dir, "lock.sqlite"), "", { flag: "wx", mode: 0o600 });
    expect(sqliteClaimIdle(dir, "lock")).toBe(true);
    expect(activeProcessClaim(dir, "lock")).toBe(false);
    const release = acquireProcessClaim(dir, "lock");
    try {
      expect(release.kind).toBe("sqlite");
      expect(existsSync(stale)).toBe(false);
      expect(activeProcessClaim(dir, "lock")).toBe(true);
      expect(sqliteClaimIdle(dir, "lock")).toBe(false);
      expect(statSync(join(dir, "lock.sqlite")).mode & 0o777).toBe(0o600);
    } finally { release(); }
    expect(activeProcessClaim(dir, "lock")).toBe(false);
    expect(sqliteClaimIdle(dir, "lock")).toBe(true);
  });

  it("keeps an active SQLite owner exclusive even if its candidate disappears", () => {
    const dir = scratch();
    const release = acquireProcessClaim(dir, "lock");
    try {
      const candidate = readdirSync(dir).find((name) => name.endsWith(".claim"))!;
      expect(JSON.parse(readFileSync(join(dir, candidate), "utf8")).lockKind).toBe("sqlite");
      rmSync(join(dir, candidate));
      expect(activeProcessClaim(dir, "lock")).toBe(true);
      expect(() => acquireProcessClaim(dir, "lock")).toThrow();
    } finally { release(); }
  });

  it("releases the OS lock after an abrupt process death", async () => {
    const dir = scratch();
    const child = spawn(process.execPath, ["--import", "tsx", join(process.cwd(), "test", "fixtures", "process-claim-holder.ts"), dir], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { child.off("exit", exited); reject(new Error(`claim holder timed out: ${stderr}`)); }, 5000);
        const exited = () => { clearTimeout(timer); reject(new Error(`claim holder exited early: ${stderr}`)); };
        child.once("exit", exited);
        child.stdout.once("data", (chunk: Buffer) => {
          clearTimeout(timer);
          child.off("exit", exited);
          if (String(chunk).includes("ready")) resolve();
          else reject(new Error(`claim holder sent unexpected output: ${String(chunk)}`));
        });
      });
      expect(() => acquireProcessClaim(dir, "lock")).toThrow();
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
      const release = acquireProcessClaim(dir, "lock");
      try { expect(release.kind).toBe("sqlite"); }
      finally { release(); }
    } finally { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }
  }, 10_000);
});
