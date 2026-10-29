import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acquireManagedRoomLock, createManagedRoom, managedRoomDir, managedRoomRunning } from "../src/managed-store.js";
import { processOwnerStatus } from "../src/process-lock.js";

const dirs: string[] = [];
const tmp = () => { const path = mkdtempSync(join(tmpdir(), "room-lock-")); dirs.push(path); return path; };
const sqlite = (() => { try { return Boolean((createRequire(import.meta.url)("node:sqlite") as { DatabaseSync?: unknown }).DatabaseSync); } catch { return false; } })();
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("managed room writer claims", () => {
  it("holds an ambiguous old reclaim guard closed, then recovers a dead owner after verified removal", () => {
    const env = { ...process.env, ROOM_CONFIG_DIR: tmp() };
    const record = createManagedRoom(tmp(), "review", env);
    const dir = managedRoomDir(record.id, env);
    writeFileSync(join(dir, "lock.reclaim"), "");
    writeFileSync(join(dir, "lock"), JSON.stringify({ pid: 2147483647, stamp: "old process" }));

    expect(managedRoomRunning(record.id, env)).toBe(true);
    expect(() => acquireManagedRoomLock(record.id, env)).toThrow(/verify no older Room process/);
    rmSync(join(dir, "lock.reclaim")); // An operator has verified the older process is gone.
    const release = acquireManagedRoomLock(record.id, env);
    expect(managedRoomRunning(record.id, env)).toBe(true);
    expect(existsSync(join(dir, "lock"))).toBe(true);
    expect(() => acquireManagedRoomLock(record.id, env)).toThrow(/already open/);
    release();
    expect(managedRoomRunning(record.id, env)).toBe(false);
    expect(existsSync(join(dir, "lock"))).toBe(false);
  });

  it("reclaims a dead candidate without removing an active owner's claim", () => {
    const env = { ...process.env, ROOM_CONFIG_DIR: tmp() };
    const record = createManagedRoom(tmp(), "review", env);
    const dir = managedRoomDir(record.id, env);
    const stale = join(dir, `lock.${"a".repeat(32)}.claim`);
    writeFileSync(stale, JSON.stringify({ pid: 2147483647, stamp: "old process", nonce: "a".repeat(32) }));

    const release = acquireManagedRoomLock(record.id, env);
    expect(existsSync(stale)).toBe(false);
    expect(managedRoomRunning(record.id, env)).toBe(true);
    release();
    expect(managedRoomRunning(record.id, env)).toBe(false);
  });

  it.skipIf(!sqlite)("reclaims a crashed SQLite guard and lock despite an uncheckable reused PID", () => {
    const env = { ...process.env, ROOM_CONFIG_DIR: tmp() };
    const record = createManagedRoom(tmp(), "review", env);
    const dir = managedRoomDir(record.id, env);
    const previous = { pid: process.pid, stamp: "self-unverifiable", nonce: "abandoned", lockKind: "sqlite" };
    writeFileSync(join(dir, "lock.reclaim"), JSON.stringify(previous));
    writeFileSync(join(dir, "lock"), JSON.stringify(previous));
    writeFileSync(join(dir, "lock.sqlite"), "", { flag: "wx", mode: 0o600 });

    expect(managedRoomRunning(record.id, env)).toBe(false);
    const release = acquireManagedRoomLock(record.id, env);
    expect(existsSync(join(dir, "lock.reclaim"))).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, "lock"), "utf8")).nonce).not.toBe("abandoned");
    release();
    expect(managedRoomRunning(record.id, env)).toBe(false);
  });

  it("distinguishes a reused PID by its process start stamp", () => {
    const oldOwner = { pid: process.pid, stamp: "previous start" };
    expect(processOwnerStatus(oldOwner, () => "later start")).toBe("dead");
    expect(processOwnerStatus(oldOwner, () => "previous start")).toBe("live");
    expect(processOwnerStatus(oldOwner, () => undefined)).toBe("unknown");
  });
});
