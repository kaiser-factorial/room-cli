import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { archiveManagedRoom } from "../src/history.js";
import { createManagedRoom, prepareManagedEpisode } from "../src/managed-store.js";
import { Room } from "../src/room.js";

const dirs: string[] = [];
const savedConfig = process.env.ROOM_CONFIG_DIR;
const tmp = () => { const path = mkdtempSync(join(tmpdir(), "room-tree-safety-")); dirs.push(path); return path; };
afterEach(() => {
  for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true });
  if (savedConfig === undefined) delete process.env.ROOM_CONFIG_DIR;
  else process.env.ROOM_CONFIG_DIR = savedConfig;
});

function repo(): string {
  const path = tmp();
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.test", ...args], { cwd: path, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  writeFileSync(join(path, "source.txt"), "source\n");
  git("add", "source.txt");
  git("commit", "-q", "-m", "seed");
  return path;
}

function recordedEpisode(cwd: string) {
  const config = tmp();
  process.env.ROOM_CONFIG_DIR = config;
  const room = createManagedRoom(cwd, "review");
  const lease = prepareManagedEpisode(room.id, cwd);
  lease.commit();
  lease.release();
  return { room, episode: lease.episode, config };
}

describe("managed worktree containment", () => {
  it("keeps an external same-repository worktree reached through a symlinked episode root", async () => {
    const cwd = repo();
    const { room, episode, config } = recordedEpisode(cwd);
    const outside = tmp();
    const externalTrunk = join(outside, "trunk");
    execFileSync("git", ["worktree", "add", "-q", "-b", "unrelated", externalTrunk, "main"], { cwd });
    mkdirSync(dirname(episode.worktreeDir), { recursive: true });
    symlinkSync(outside, episode.worktreeDir, "dir");
    const transcript = join(config, "rooms", room.id, "transcript.jsonl");
    writeFileSync(transcript, '{"from":"human","text":"keep"}\n');

    const archived = await archiveManagedRoom(room.id);
    expect(archived.saved).toBe(0);
    expect(archived.kept.some((line) => line.includes("unsafe room worktree directory"))).toBe(true);
    expect(existsSync(join(externalTrunk, ".git"))).toBe(true);
    expect(readFileSync(transcript, "utf8")).toContain("keep");
    expect(execFileSync("git", ["worktree", "list", "--porcelain"], { cwd, encoding: "utf8" })).toContain(externalTrunk);

    await expect(Room.open({ managed: { id: room.id }, name: room.name, cwd,
      seats: [{ name: "a", adapter: "acp", command: "fake" }], human: "Corina",
      ui: { seatEvent() {}, askHuman: async () => "deny", status() {} }, git: true, tools: false,
    })).rejects.toThrow(/unsafe room worktree directory/);
  });

  it("keeps a symlinked desk even when its saved path appears inside a valid episode root", async () => {
    const cwd = repo();
    const { room, episode } = recordedEpisode(cwd);
    const outside = tmp();
    const externalDesk = join(outside, "desk");
    execFileSync("git", ["worktree", "add", "-q", "-b", "unrelated", externalDesk, "main"], { cwd });
    mkdirSync(join(episode.worktreeDir, "desks"), { recursive: true });
    const savedDesk = join(episode.worktreeDir, "desks", "a");
    symlinkSync(externalDesk, savedDesk, "dir");
    writeFileSync(join(episode.stateDir, "state.json"), JSON.stringify({
      name: room.name, started: new Date().toISOString(), mode: "sequential", seats: ["a"],
      cursors: {}, sessions: {}, modes: {}, policy: {}, contextIds: {},
      desks: { a: { path: savedDesk, branch: "unrelated" } },
    }));

    const archived = await archiveManagedRoom(room.id);
    expect(archived.kept.some((line) => line.includes("unsafe room worktree directory"))).toBe(true);
    expect(existsSync(join(externalDesk, ".git"))).toBe(true);
    expect(execFileSync("git", ["worktree", "list", "--porcelain"], { cwd, encoding: "utf8" })).toContain(externalDesk);

    const reopened = await Room.open({ managed: { id: room.id }, name: room.name, cwd,
      seats: [{ name: "a", adapter: "acp", command: "fake" }], human: "Corina",
      ui: { seatEvent() {}, askHuman: async () => "deny", status() {} }, git: true, tools: false,
    });
    try { await expect(reopened.start()).rejects.toThrow(/unsafe room worktree directory/); }
    finally { await reopened.stop(); }
    expect(existsSync(join(externalDesk, ".git"))).toBe(true);
  });
});
