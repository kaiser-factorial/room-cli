import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Room, type RoomUI } from "../src/room.js";
import { createManagedRoom, listManagedRooms, migrateLegacyRooms, resolveManagedRoom } from "../src/managed-store.js";
import { archiveManagedRoom, readManagedTranscript } from "../src/history.js";
import type { Seat, SeatConfig, SeatEvent } from "../src/seat/types.js";

const dirs: string[] = [];
const savedConfig = process.env.ROOM_CONFIG_DIR;
const tmp = () => { const path = mkdtempSync(join(tmpdir(), "room-global-")); dirs.push(path); return path; };
afterEach(() => {
  for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true });
  if (savedConfig === undefined) delete process.env.ROOM_CONFIG_DIR;
  else process.env.ROOM_CONFIG_DIR = savedConfig;
});

let serial = 0;
class FakeSeat implements Seat {
  readonly name: string;
  sid?: string;
  prompts: string[] = [];
  calls: string[] = [];
  constructor(readonly config: SeatConfig) { this.name = config.name; }
  get sessionId() { return this.sid; }
  async start() { return { loadSession: true, authMethods: [] }; }
  async newSession(cwd: string) { this.calls.push(`new ${cwd}`); return this.sid = `session-${++serial}`; }
  async resumeSession(id: string, cwd: string) { this.calls.push(`resume ${id} ${cwd}`); this.sid = id; return true; }
  async *prompt(text: string): AsyncIterable<SeatEvent> {
    this.prompts.push(text);
    yield { type: "text", text: `answer ${this.sid}` };
    yield { type: "stop", stopReason: "end_turn" };
  }
  async cancel() {}
  async stop() {}
  stderrTail() { return ""; }
}

const seat: SeatConfig = { name: "a", adapter: "acp", command: "fake" };
const ui: RoomUI = { seatEvent() {}, askHuman: async () => "deny", status() {} };
async function open(id: string, cwd: string, git = false) {
  let stub!: FakeSeat;
  const room = await Room.open({ managed: { id }, name: "review", cwd, seats: [seat], human: "Corina", ui, git, tools: false, makeSeat: (c) => stub = new FakeSeat(c) });
  await room.start();
  return { room, stub };
}

function repo(file: string) {
  const cwd = tmp();
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  writeFileSync(join(cwd, file), file + "\n");
  git("add", file);
  git("commit", "-q", "-m", "seed");
  return cwd;
}

describe("global managed conversations", () => {
  it("resolves duplicate display names by stable ID across projects", () => {
    process.env.ROOM_CONFIG_DIR = tmp();
    const a = createManagedRoom(tmp(), "review");
    const b = createManagedRoom(tmp(), "review");
    expect(a.id).not.toBe(b.id);
    expect(resolveManagedRoom(a.id)?.id).toBe(a.id);
    expect(resolveManagedRoom(b.id)?.id).toBe(b.id);
    expect(() => resolveManagedRoom("review")).toThrow(/several rooms are named.*resume by id/);
  });

  it("keeps one transcript while switching A to B and back, with distinct native contexts and policy", async () => {
    const config = tmp(); process.env.ROOM_CONFIG_DIR = config;
    const a = tmp(); const b = tmp();
    const record = createManagedRoom(a, "review");
    const first = await open(record.id, a);
    first.room.setAuto(true);
    first.room.addRule("a", "allow", "edit");
    first.room.setLandCheck("exit 99");
    const pin = first.room.addPin("Use the user's requested naming scheme.");
    await first.room.say("@a first project question");
    const firstSid = first.stub.sid;
    await expect(Room.open({ managed: { id: record.id }, name: "review", cwd: b, seats: [seat], human: "Corina", ui, git: false, tools: false })).rejects.toThrow(/already open/);
    await first.room.stop();

    const second = await open(record.id, b);
    expect(second.stub.calls[0]).toBe(`new ${realpathSync(b)}`);
    expect(second.room.auto).toBe(false);
    expect(second.room.state.policy.a.allow).toEqual([]);
    expect(second.room.state.landCheck).toBeUndefined();
    expect(second.room.listPins()).toContainEqual(pin);
    await second.room.say("@a second project question");
    expect(second.stub.prompts[0]).toContain("answer session-");
    expect(second.stub.prompts[0]).toContain("Use the user's requested naming scheme.");
    expect(second.stub.prompts[0]).toContain("Working project changed");
    expect(second.stub.prompts[0]).toMatch(/Transcript entry #\d+/);
    const secondSid = second.stub.sid;
    await second.room.stop();

    const again = await open(record.id, a);
    expect(again.stub.calls[0]).toBe(`resume ${firstSid} ${realpathSync(a)}`);
    await again.room.say("@a back in first project");
    expect(again.stub.prompts[0]).toContain(`answer ${secondSid}`);
    expect(again.room.auto).toBe(true);
    expect(again.room.state.policy.a.allow).toEqual(["edit"]);
    expect(readManagedTranscript(record.id).filter((e) => e.from === "a").length).toBe(3);
    const show = (args: { after?: number; limit?: number; id?: number }) => Reflect.get(again.room, "show").call(again.room, args) as string;
    expect(show({ after: 0, limit: 2 }).match(/^#\d+ \[/gm)).toHaveLength(2);
    expect(show({ after: 2, limit: 2 })).toContain("#3 [");
    expect(show({ id: 1 })).toContain("#1 [");
    expect(statSync(join(config, "rooms", record.id, "transcript.jsonl")).mode & 0o777).toBe(0o600);
    await again.room.stop();
    expect(listManagedRooms().find((r) => r.id === record.id)?.episodes).toHaveLength(2);
  });

  it("delivers a fresh seat's current human request in full while shortening earlier history", async () => {
    process.env.ROOM_CONFIG_DIR = tmp();
    const a = tmp(); const b = tmp();
    const record = createManagedRoom(a, "long request");
    const first = await open(record.id, a);
    const earlier = "E".repeat(15_000);
    await first.room.say(`@a ${earlier}`);
    expect(first.stub.prompts[0]).toContain(earlier);
    await first.room.stop();

    const second = await open(record.id, b);
    const current = "C".repeat(15_000);
    await second.room.say(`@a ${current}`);
    expect(second.stub.prompts[0]).toContain(current);
    expect(second.stub.prompts[0]).not.toContain(earlier);
    expect(second.stub.prompts[0]).toContain("shortened; use show for full text");
    await second.room.stop();
  });

  it("moves a closed legacy room's logs after verified backup and keeps it globally resolvable", async () => {
    const config = tmp(); process.env.ROOM_CONFIG_DIR = config;
    const cwd = tmp();
    let stub!: FakeSeat;
    const legacy = await Room.open({ name: "old", cwd, seats: [seat], human: "Corina", ui, git: false, tools: false, makeSeat: (c) => stub = new FakeSeat(c) });
    await legacy.start();
    await legacy.say("@a legacy conversation");
    const oldState = join(cwd, ".room", "old", "state.json");
    expect(existsSync(oldState)).toBe(true);
    migrateLegacyRooms();
    expect(existsSync(oldState)).toBe(true); // A live legacy room is deferred.
    await legacy.stop();
    migrateLegacyRooms();
    const record = resolveManagedRoom("old")!;
    expect(record.episodes[0].worktreeDir).toBe(join(realpathSync(cwd), ".room", "old"));
    expect(existsSync(oldState)).toBe(false);
    expect(existsSync(join(config, "rooms", record.id, "migration-backup", "state.json"))).toBe(true);
    expect(readManagedTranscript(record.id).some((e) => e.text.includes("legacy conversation"))).toBe(true);
    const archived = await archiveManagedRoom(record.id);
    expect(archived.kept).toEqual([]);
    expect(existsSync(join(config, "rooms", record.id, "transcript.jsonl.gz"))).toBe(true);
  });

  it("rejects an indexed legacy name that escapes the project's .room directory", () => {
    const config = tmp(); process.env.ROOM_CONFIG_DIR = config;
    const cwd = tmp(); const outside = tmp();
    const state = join(outside, "state.json");
    const transcript = join(outside, "transcript.jsonl");
    writeFileSync(state, "{}\n");
    writeFileSync(transcript, "valuable history\n");
    writeFileSync(join(config, "rooms.jsonl"), JSON.stringify({ cwd, name: `../../${basename(outside)}` }) + "\n");

    expect(() => migrateLegacyRooms()).toThrow(/invalid legacy room name/);
    expect(readFileSync(state, "utf8")).toBe("{}\n");
    expect(readFileSync(transcript, "utf8")).toBe("valuable history\n");
    expect(existsSync(join(config, "rooms"))).toBe(false);
  });

  it("rejects a symlinked legacy room and symlinked source files", () => {
    const config = tmp(); process.env.ROOM_CONFIG_DIR = config;
    const cwd = tmp(); const outside = tmp();
    mkdirSync(join(cwd, ".room"));
    const state = join(outside, "state.json");
    writeFileSync(state, "{}\n");
    symlinkSync(outside, join(cwd, ".room", "old"), "dir");
    writeFileSync(join(config, "rooms.jsonl"), JSON.stringify({ cwd, name: "old" }) + "\n");
    expect(() => migrateLegacyRooms()).toThrow(/legacy room path must be a real directory/);
    expect(readFileSync(state, "utf8")).toBe("{}\n");
    expect(existsSync(join(config, "rooms"))).toBe(false);

    rmSync(join(cwd, ".room", "old"));
    mkdirSync(join(cwd, ".room", "old"));
    symlinkSync(state, join(cwd, ".room", "old", "state.json"));
    expect(() => migrateLegacyRooms()).toThrow(/legacy state.json must be a real file/);
    expect(readFileSync(state, "utf8")).toBe("{}\n");
    expect(existsSync(join(config, "rooms"))).toBe(false);
  });

  it("creates independent Git branches and desks in two projects, then reuses the first desk", async () => {
    process.env.ROOM_CONFIG_DIR = tmp();
    const a = repo("alpha.txt"); const b = repo("beta.txt");
    const record = createManagedRoom(a, "review");
    const first = await open(record.id, a, true);
    const deskA = first.room.seatCwd("a");
    const trunkA = first.room.trunkDir;
    const branchA = first.room.state.branch;
    expect(existsSync(join(trunkA, "alpha.txt"))).toBe(true);
    await first.room.say("@a initial project turn");
    const firstSid = first.stub.sid;
    await first.room.stop();

    const second = await open(record.id, b, true);
    expect(second.stub.calls[0]).toContain("new ");
    expect(second.room.seatCwd("a")).not.toBe(deskA);
    expect(second.room.state.branch).not.toBe(branchA);
    expect(existsSync(join(second.room.trunkDir, "beta.txt"))).toBe(true);
    expect(existsSync(join(second.room.trunkDir, "alpha.txt"))).toBe(false);
    await second.room.stop();

    const again = await open(record.id, a, true);
    expect(again.room.seatCwd("a")).toBe(deskA);
    expect(again.room.state.branch).toBe(branchA);
    expect(again.stub.sid).toBe(firstSid);
    await again.room.stop();
  });

  it("keeps a worktree path outside the recorded episode during archive", async () => {
    const config = tmp(); process.env.ROOM_CONFIG_DIR = config;
    const a = repo("alpha.txt"); const outside = repo("outside.txt");
    const record = createManagedRoom(a, "review");
    const opened = await open(record.id, a, true);
    await opened.room.stop();
    const statePath = join(config, "rooms", record.id, "episodes", listManagedRooms().find((r) => r.id === record.id)!.episodes[0].id, "state.json");
    const state = JSON.parse(readFileSync(statePath, "utf8")) as { desks: Record<string, { path: string; branch: string }> };
    state.desks.a.path = outside;
    writeFileSync(statePath, JSON.stringify(state));
    const result = await archiveManagedRoom(record.id);
    expect(result.kept.some((line) => line.includes("outside the recorded room worktree directory"))).toBe(true);
    expect(existsSync(join(outside, "outside.txt"))).toBe(true);
  });
});
