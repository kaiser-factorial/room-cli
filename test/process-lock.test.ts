import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acquireManagedRoomLock, createManagedRoom, managedRoomDir, managedRoomRunning } from "../src/managed-store.js";
import { processOwnerStatus } from "../src/process-lock.js";

const dirs: string[] = [];
const tmp = () => { const path = mkdtempSync(join(tmpdir(), "room-lock-")); dirs.push(path); return path; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("managed room writer claims", () => {
  it("recovers after an orphaned old reclaim guard and a dead old owner", () => {
    const env = { ...process.env, ROOM_CONFIG_DIR: tmp() };
    const record = createManagedRoom(tmp(), "review", env);
    const dir = managedRoomDir(record.id, env);
    writeFileSync(join(dir, "lock.reclaim"), "");
    writeFileSync(join(dir, "lock"), JSON.stringify({ pid: 2147483647, stamp: "old process" }));

    const release = acquireManagedRoomLock(record.id, env);
    expect(managedRoomRunning(record.id, env)).toBe(true);
    expect(() => acquireManagedRoomLock(record.id, env)).toThrow(/already open/);
    release();
    expect(managedRoomRunning(record.id, env)).toBe(false);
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

  it("distinguishes a reused PID by its process start stamp", () => {
    const oldOwner = { pid: process.pid, stamp: "previous start" };
    expect(processOwnerStatus(oldOwner, () => "later start")).toBe("dead");
    expect(processOwnerStatus(oldOwner, () => "previous start")).toBe("live");
    expect(processOwnerStatus(oldOwner, () => undefined)).toBe("unknown");
  });
});
