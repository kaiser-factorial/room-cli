import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { callHub, connections, prepareMembership } from "../src/hub/client.js";
import { Hub, listSavedHubs, readHostedPins, readHostedTranscript, readHubFile, type Batch, type JoinReply } from "../src/hub/hub.js";
import { migrateHosted } from "../src/hub/migration.js";
import { JoinServer } from "../src/hub/join.js";
import { archiveManagedRoom, readManagedTranscript } from "../src/history.js";
import { createManagedRoom, listManagedRooms, managedTranscriptPath, prepareManagedEpisode, readManagedRoom } from "../src/managed-store.js";
import { Room } from "../src/room.js";
import { fakeAcpSeat } from "./fixtures/index.js";

const cleanup: (() => void | Promise<unknown>)[] = [];
afterEach(async () => {
  try { for (const f of cleanup.splice(0).reverse()) await f(); }
  finally { vi.unstubAllEnvs(); }
});

const name = "game";
const human = "Operator";
async function setup() {
  const cwd = mkdtempSync(join(tmpdir(), "room-migrate-"));
  cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
  const config = join(cwd, "profile");
  const source = join(config, "hubs", name);
  vi.stubEnv("ROOM_CONFIG_DIR", config);
  vi.stubEnv("ROOM_MEMBERS_DIR", join(config, "private"));
  const host = async () => {
    const hub = new Hub(name, human);
    await hub.start();
    cleanup.push(() => hub.stop());
    return hub;
  };
  const hub = await host();
  const migrate = (apply = true) => migrateHosted(name, { cwd, apply });
  const open = async (id: string, hybrid = true) => {
    const room = await Room.open({ name, human, cwd, git: false, managed: { id }, hybrid: hybrid ? name : undefined,
      seats: [fakeAcpSeat("dev", ["--handoff", "Guest"], join(cwd, "agent"))], wake: "addressed",
      ui: { seatEvent() {}, askHuman: async () => "deny", status() {} } });
    cleanup.push(() => room.stop());
    await room.start();
    return room;
  };
  return { cwd, config, source, hub, host, migrate, open };
}

describe("hosted to hybrid migration", () => {
  it("keeps the same durable participant identity, pending work and one post sequence across both launch modes", async () => {
    const { cwd, config, source, hub, host, migrate, open } = await setup();
    const connection = { as: "Guest", chatId: "chat-test-42", seat: "same-seat" };
    const joinGuest = async () => {
      const guest = new JoinServer({ transport: "cli", harness: () => process.pid });
      cleanup.push(() => guest.leave());
      const welcome = await guest.call("join", { room: name, ...connection });
      return { guest, welcome };
    };
    const pin = hub.pin("keep me");
    const hold = hub.coordinate({ kind: "hold", text: "pause release", condition: "reviewed" });
    const { guest: old } = await joinGuest();
    const post = hub.post(human, "@Guest read this");
    await old.call("inbox", {});
    await old.call("post", { text: "reviewing", re: post.id });
    const task = hub.coordinate({ kind: "assign", owner: "Guest", text: "check collision", revision: "v1" });
    const unread = hub.post(human, "@Guest unread at cutover");
    await old.leave();
    const journal = connections(name);
    const before = readHostedTranscript(name);
    const read = (file: string) => readFileSync(join(source, file));
    const originals = ["transcript.jsonl", "pins.json", "seats.json", "meta.json"].map(file => [file, read(file)] as const);
    const credential = prepareMembership(name, { ...connection, transport: "cli" }, process.env);
    await expect(migrate()).rejects.toThrow(/Close the hosted room/);
    await hub.stop();
    expect(await migrate(false)).toMatchObject({ state: "preview", entries: before.length, pins: 1, actions: 2, seats: 1 });
    expect(existsSync(join(config, "rooms"))).toBe(false);
    for (const [file, data] of originals) expect(read(file)).toEqual(data);
    const result = await migrate();
    if (result.state !== "migrated") throw new Error("expected migration");
    const { id, backup } = result;
    for (const [file, data] of originals) {
      const path = join(backup, file);
      expect(readFileSync(path)).toEqual(data);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(read(file)).toEqual(data);
    }
    expect(readHostedTranscript(name)).toEqual(before);
    expect(readHostedPins(name)).toEqual([pin]);
    expect(connections(name)).toEqual(journal);
    expect(prepareMembership(name, { ...connection, transport: "cli" }, process.env)).toBe(credential);
    expect(JSON.stringify(result)).not.toContain("chat-test-42");
    expect(readFileSync(managedTranscriptPath(id), "utf8")).not.toContain(credential);
    expect(existsSync(join(cwd, ".room"))).toBe(false);
    expect(listSavedHubs()).toEqual([]);
    expect(listManagedRooms().map(r => r.id)).toEqual([id]);
    expect(await migrate()).toMatchObject({ id, state: "already migrated" });
    expect(readManagedRoom(id)?.episodes[0].ready).toBe(false);

    const room = await open(id);
    expect(room.transcript.last).toBe(before.at(-1)!.id);
    expect(room.who()).toContain("Guest [disconnected]");
    expect(room.status()).toContain("pause release");
    expect(room.status()).toContain("PIN #" + pin.id + " [Operator");
    const { guest, welcome } = await joinGuest();
    expect(welcome).toContain("unread at cutover");
    expect(welcome).toContain("check collision");
    expect(welcome).not.toContain("read this");
    expect(await guest.call("inbox", {})).toContain("Nothing new");
    await guest.call("coordinate", { kind: "ack", id: task.id });
    await guest.call("coordinate", { kind: "result", id: task.id, text: "looks good", revision: "v1" });
    expect(room.status()).toContain("result returned");
    expect(room.transcript.entries.filter(e => e.from === "dev")).toHaveLength(0);
    const reply = await guest.call("post", { text: "@dev new request" });
    expect(reply).toContain("→ dev");
    await vi.waitFor(() => expect(room.transcript.entries.at(-1)?.text).toBe("@Guest please continue"));
    const newPost = room.transcript.last;
    expect(await guest.call("inbox", {})).toContain("#" + newPost);
    await guest.leave();
    room.coordinate({ kind: "release", id: hold.id, text: "finished" });
    const nextPin = room.addPin("native pin");
    await room.stop();
    await archiveManagedRoom(id);
    const reopened = await host();
    expect(reopened.lastId).toBe(nextPin.id);
    expect(reopened.activeHolds()).toEqual([]);
    expect(reopened.pins.map(p => p.text)).toEqual(["keep me", "native pin"]);
    expect(reopened.unpin(pin.id)).toBe(true);
    expect(() => reopened.post(human, "new from hosted", newPost)).toThrow("disconnected");
    const continued = reopened.post(human, "@all new from hosted", newPost);
    expect(continued.id).toBe(nextPin.id + 1);
    expect(readManagedTranscript(id).at(-1)).toMatchObject({ id: continued.id, re: newPost, text: continued.text });
    expect(reopened.history({ thread: newPost }).messages.map(m => m.id)).toEqual([newPost, continued.id]);
    expect(readHostedTranscript(name).find(m => m.id === unread.id)).toEqual(unread);
    expect(read("transcript.jsonl")).toEqual(originals[0][1]);
    await expect(open(id)).rejects.toThrow("already open");
    await reopened.stop();
    const again = await open(id);
    expect(again.listPins().map(p => p.id)).toEqual([nextPin.id]);
    expect(again.history({})).toContain(continued.text);
    await again.stop();
    const hostAgain = await host();
    hostAgain.coordinate({ kind: "release", id: nextPin.id, text: "reviewed" });
    expect(hostAgain.pins).toEqual([]);
    await hostAgain.stop();
    expect(await migrate()).toMatchObject({ id, state: "already migrated" });
  }, 20000);

  it("keeps old IDs with gaps, never fabricates authors, and replays no old wakes", async () => {
    const { source, hub, migrate, open, host } = await setup();
    const seat = { as: "Guest", durable: true, credential: "d".repeat(64), wake: { version: 1, adapter: "test" } };
    hub.join(seat.as, seat);
    hub.post(human, "@Guest historical");
    await hub.stop();
    const log = join(source, "transcript.jsonl");
    const legacy = { id: 10, at: new Date().toISOString(), from: "Guest", to: [], text: "historic without id" };
    appendFileSync(log, JSON.stringify(legacy) + "\n");
    const result = await migrate();
    if (result.state !== "migrated") throw new Error();
    const room = await open(result.id);
    const info = readHubFile(name)!;
    const { token, resumed } = await callHub<JoinReply>(info, "join", seat);
    expect(resumed).toBe(true);
    expect(room.transcript.last).toBe(11);
    expect(await callHub(info, "wake/claim", { token })).toEqual({});
    expect((await callHub<Batch>(info, "read", { token })).messages.map(m => m.text)).toEqual(["@Guest historical"]);
    await expect(room.say("ambiguous", 10)).rejects.toThrow("no recorded identity");
    await room.say("@Guest follow-up", 10);
    expect(await callHub(info, "wake/claim", { token })).toMatchObject({ event: { id: 12 } });
    await room.stop();
    // A legacy host replaces metadata before writing any new posts.
    writeFileSync(join(source, "meta.json"), JSON.stringify({ human: "Other" }));
    expect(await migrate()).toMatchObject({ id: result.id, state: "already migrated" });
    appendFileSync(log, JSON.stringify({ ...legacy, id: 11 }) + "\n");
    await expect(host()).rejects.toThrow("changed after migration");
    await expect(open(result.id)).rejects.toThrow("changed after migration");
    await expect(open(result.id, false)).rejects.toThrow("changed after migration");
    await expect(migrate()).rejects.toThrow("changed after migration");
  }, 10000);

  it("distinguishes an unreachable local host from an unknown room", async () => {
    const { hub, config } = await setup();
    const old = readHubFile(name)!;
    await hub.stop();
    writeFileSync(join(config, "hubs", name + ".json"), JSON.stringify(old));
    const guest = new JoinServer({ transport: "cli", harness: () => process.pid });
    await expect(guest.call("join", { room: name, as: "Guest" })).rejects.toThrow(/could not reach.*127\.0\.0\.1/);
    await expect(guest.call("join", { room: "missing", as: "Guest" })).rejects.toThrow(/No room named missing/);
  });

  it.each(["torn", "duplicate", "broken reply", "bad pin", "bad cursor", "symlink", "collision"])("fails closed on %s and keeps the original binding", async problem => {
    const { hub, config, source, cwd, migrate } = await setup();
    const first = hub.post(human, "one");
    await hub.stop();
    const log = join(source, "transcript.jsonl");
    if (problem === "torn") appendFileSync(log, '{"id":');
    if (problem === "duplicate") appendFileSync(log, JSON.stringify(first));
    if (problem === "broken reply") appendFileSync(log, JSON.stringify({ ...first, id: 2, re: 5 }));
    if (problem === "bad pin") writeFileSync(join(source, "pins.json"), '[{"id":86}]');
    if (problem === "bad cursor") writeFileSync(join(source, "seats.json"), '[{"cursor":3}]');
    if (problem === "symlink") symlinkSync(log, join(source, "pins.json"));
    if (problem === "collision") {
      const record = createManagedRoom(cwd, name);
      prepareManagedEpisode(record.id, cwd).release();
    }
    const before = readFileSync(log);
    await expect(migrate()).rejects.toThrow();
    expect(readFileSync(log)).toEqual(before);
    expect(JSON.parse(readFileSync(join(source, "meta.json"), "utf8"))).toEqual({ human });
    if (problem !== "collision") expect(existsSync(join(config, "rooms")) && readdirSync(join(config, "rooms")).length).toBeFalsy();
  });
});
