import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Room, type RoomUI } from "../src/room.js";
import { runCommand } from "../src/commands.js";
import { teamFromRoom } from "../src/teams.js";
import { fakeCliSeat } from "./fixtures/index.js";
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
async function command(room: Room, text: string) {
  const lines: string[] = [];
  const turns: Promise<unknown>[] = [];
  await runCommand(room, text, l => lines.push(l), done => turns.push(done));
  await Promise.all(turns);
  return lines.join("\n");
}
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
  it("keeps an idle seat's session through a profile change and still sends a bounded first handoff", async () => {
    process.env.ROOM_CONFIG_DIR = tmp();
    const cwd = tmp();
    const record = createManagedRoom(cwd, "review");
    const first = await open(record.id, cwd);
    const original = first.stub.sid;
    first.room.addPin("keep this for the first turn");
    for (let n = 0; n < 25; n++) await command(first.room, `/work update ${n}`);
    expect(first.stub.prompts).toHaveLength(0);
    await first.room.stop();
    let stub!: FakeSeat;
    const room = await Room.open({
      managed: { id: record.id }, name: "review", cwd, seats: [seat], human: "Corina",
      profileOverrides: { a: "discussion" }, ui, git: false, tools: false, makeSeat: c => stub = new FakeSeat(c),
    });
    try {
      await room.start();
      expect(stub.sid).toBe(original);
      expect(stub.prompts).toHaveLength(0);
      await room.say("@a hello");
      expect(stub.prompts[0]).toContain("Startup profile · discussion");
      expect(stub.prompts[0]).toContain("keep this for the first turn");
      expect(stub.prompts[0]).toContain("Handoff omits");
    } finally { await room.stop(); }
  });

  it("preserves handoffs, supersession, holds and native IDs across a restart and bounded project handoff", async () => {
    process.env.ROOM_CONFIG_DIR = tmp();
    const cwd = tmp();
    const record = createManagedRoom(cwd, "review");
    const { room, stub } = await open(record.id, cwd);
    const pin = room.addPin("keep server up");
    const hold = room.transcript.last + 1;
    expect(await command(room, `/replace #${pin.id} keep server up --until review finishes`)).toContain(`#${hold}`);
    expect(await command(room, "/pins")).toContain("no pinned notes");
    await command(room, "/work checking builds --rev one");
    expect(stub.prompts).toHaveLength(0);
    const old = room.transcript.last + 1;
    await command(room, "/assign a check build --rev one");
    const current = room.transcript.last + 1;
    await command(room, `/assign @a check again --rev two --replace #${old}`);
    expect(stub.prompts[1]).toContain(`Transcript entry #${current}`);
    expect(stub.prompts[1]).toContain(`Active hold #${hold}`);
    for (let i = 0; i < 25; i++) await command(room, `/work update ${i}`);
    await room.stop();

    const resumed = await open(record.id, cwd);
    expect(resumed.stub.calls[0]).toContain("resume ");
    const before = JSON.stringify(resumed.room.state.cursors);
    const status = await command(resumed.room, "/status");
    expect(status).toContain(`#${current} a · awaiting acknowledgement for two`);
    expect(status).toContain("update 24");
    expect(status).not.toContain("update 23");
    expect(status).not.toContain(resumed.stub.sid!);
    expect(await command(resumed.room, `/thread #${old} 1`)).toContain(`/thread ${old} before ${current} 1`);
    expect(await command(resumed.room, `/history before ${old + 1} 1`)).toContain(`superseded by #${current}`);
    expect(await command(resumed.room, "/preview @a")).toContain("25 pending");
    expect(await command(resumed.room, "/who")).toContain("25 pending");
    expect(JSON.stringify(resumed.room.state.cursors)).toEqual(before);
    expect(resumed.stub.prompts).toHaveLength(0);
    await resumed.room.stop();

    const moved = await open(record.id, tmp());
    try {
      await moved.room.say("@a what is pending?");
      expect(moved.stub.prompts[0]).toContain(`Active hold #${hold}`);
      expect(moved.stub.prompts[0]).toContain(`#${current} [Corina] awaiting acknowledgement for two`);
      expect(moved.stub.prompts[0]).not.toContain("awaiting acknowledgement for one");
      expect(await command(moved.room, `/cancel #${current} obsolete`)).toContain("CANCEL");
      await command(moved.room, `/release #${hold} review finished`);
      expect(moved.room.status()).toContain("ACTIVE HOLDS\nNone recorded.");
      expect(moved.room.status()).toContain("OUTSTANDING\nNone recorded.");
      expect(moved.stub.prompts).toHaveLength(1);
    } finally { await moved.room.stop(); }
  });

  it("validates operator commands without posting or waking a seat on error", async () => {
    process.env.ROOM_CONFIG_DIR = tmp();
    const cwd = tmp();
    const { room, stub } = await open(createManagedRoom(cwd, "review").id, cwd);
    try {
      const last = room.transcript.last;
      for (const text of ["/history after -1", "/thread 0", "/preview unknown", "/assign ghost test", "/assign a test --bad x", "/hold wait", "/ack 999", "/status @a hello"]) {
        expect(await command(room, text)).toMatch(/usage|Use|Choose|No |Unknown|Provide/);
      }
      expect(room.transcript.last).toBe(last);
      expect(stub.prompts).toHaveLength(0);
      const task = room.transcript.last + 1;
      await command(room, "/assign Corina decide --rev q");
      await command(room, `/ack #${task}`);
      await command(room, `/result #${task} approved --rev q`);
      expect(room.status()).toContain("OUTSTANDING\nNone recorded.");
      expect(stub.prompts).toHaveLength(0);
    } finally { await room.stop(); }
  });

  it("records an explicit report through the CLI seat process without an MCP server", async () => {
    process.env.ROOM_CONFIG_DIR = tmp();
    const cwd = tmp();
    const record = createManagedRoom(cwd, "review");
    const room = await Room.open({ managed: { id: record.id }, name: "review", cwd, seats: [fakeCliSeat("tester", tmp())], human: "Operator", ui, git: false, tools: false });
    await room.start();
    try {
      const id = room.transcript.last + 1;
      await command(room, "/assign tester check --rev aa");
      await room.say(`@tester >> say [coordinate] /ack #${id}`);
      await room.say(`@tester >> say [coordinate] /result #${id} checked --rev aa`);
      expect(room.status()).toContain("OUTSTANDING\nNone recorded.");
      expect(room.history({ thread: id })).toContain("RESULT · revision aa");
      expect(room.who()).not.toContain(room.state.sessions.tester);
    } finally { await room.stop(); }
  });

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
    expect(first.stub.prompts[0]).not.toMatch(/Handoff omits|Use show|Ask for missing context/);
    const noisy = first.room.transcript.append("peer", "message", earlier,
      { seat: "peer", items: [{ tool: "OLD_TOOL_CALL" }, { text: earlier }] });
    first.room.transcript.append("peer", "message", "useful conclusion",
      { seat: "peer", items: [{ tool: "OLD_TOOL_CALL".repeat(300) }, { text: "useful conclusion" }] });
    await first.room.stop();

    const second = await open(record.id, b);
    const current = "C".repeat(15_000);
    await second.room.say(`@a ${current}`);
    expect(second.stub.prompts[0]).toContain(current);
    expect(second.stub.prompts[0]).not.toContain(earlier);
    expect(second.stub.prompts[0]).toContain("shortened, ask for full text in the room");
    expect(second.stub.prompts[0]).not.toContain("use show");
    expect(second.stub.prompts[0]).toContain("useful conclusion");
    expect(second.stub.prompts[0]).not.toContain("OLD_TOOL_CALL");
    expect(second.room.transcript.entries.find(e => e.id === noisy.id)?.steps).toEqual(noisy.steps);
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
    const capture = teamFromRoom(record.id);
    expect(capture.warning).toContain("Older room");
    expect(capture.team).toMatchObject({ seats: ["a"], roles: { a: "none" }, personas: {}, profiles: { a: "coding" } });
    expect(JSON.stringify(capture)).not.toContain("legacy conversation");
    expect(existsSync(join(config, "rooms", record.id, "transcript.jsonl"))).toBe(false);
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
