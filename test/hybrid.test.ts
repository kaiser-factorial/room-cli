import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { callHub, openHubs } from "../src/hub/client.js";
import { Hub, listSavedHubs, readHubFile, type Batch, type HubMessage, type JoinReply } from "../src/hub/hub.js";
import { JoinServer } from "../src/hub/join.js";
import { remoteRoster } from "../src/hub/draft.js";
import type { ChannelNotification } from "../src/hub/wake-adapters.js";
import { createManagedRoom, managedTranscriptPath } from "../src/managed-store.js";
import { Room, type RoomUI } from "../src/room.js";
import { fakeAcpSeat } from "./fixtures/index.js";

const cleanup: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
  try { for (const fn of cleanup.splice(0).reverse()) await fn(); }
  finally { vi.unstubAllEnvs(); }
});

function lab() {
  const cwd = mkdtempSync(join(tmpdir(), "room-hybrid-"));
  cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
  const dir = join(cwd, "config");
  vi.stubEnv("ROOM_CONFIG_DIR", dir);
  vi.stubEnv("ROOM_MEMBERS_DIR", join(dir, "local"));
  const { id } = createManagedRoom(cwd, "together");
  const lines: string[] = [];
  const ui: RoomUI = { seatEvent() {}, status: s => lines.push(s), askHuman: async () => "deny" };
  async function start(hybrid?: string, handoff?: string, managedId = id) {
    const room = await Room.open({ name: "together", cwd, managed: { id: managedId }, hybrid,
      seats: [fakeAcpSeat("dev", ["--resume", ...(handoff ? ["--handoff", handoff] : [])], join(cwd, "agent"))],
      human: "Operator", git: false, ui });
    cleanup.push(() => room.stop());
    await room.start();
    return room;
  }
  return { start, id, cwd, dir, lines };
}

describe("native rooms with joined participants", () => {
  it("routes an MCP participant through a real ACP process, a channel notification and a reply back", async () => {
    const { start, id, dir, lines } = lab();
    const room = await start("together", "dev.mac");
    const events: ChannelNotification[] = [];
    const guest = new JoinServer({ env: { ...process.env, ROOM_WAKE_ADAPTER: "claude", ROOM_WAKE_FROM: "dev" },
      harness: () => process.pid, channel: event => events.push(event) });
    cleanup.push(() => guest.leave());
    expect(await guest.call("rooms", {})).toContain("hybrid, hosted by Operator");
    await guest.call("join", { room: "together", as: "dev.mac", wake: "addressed", seat: "laptop" });
    expect(await guest.call("who", {})).toContain("dev: idle");
    expect(room.who()).toContain("dev.mac");
    expect(room.seatNames).toEqual(["dev"]);
    expect(room.joinedNames).toEqual(["dev.mac"]);
    const session = room.state.sessions.dev;
    await room.wakeSeat("dev.mac");
    const first = room.transcript.entries.at(-1)!;
    expect(first.to).toEqual(["dev.mac"]);
    expect(room.preview("dev.mac")).toContain("Please check your Room inbox");
    expect(room.transcript.entries.filter(e => e.from === "dev")).toHaveLength(0);
    expect(await guest.call("inbox", {})).toContain("#" + first.id);
    await guest.call("post", { text: "@dev take this" });
    await vi.waitFor(() => expect(events).toHaveLength(1), { timeout: 3500 });
    const answer = room.transcript.entries.at(-1)!;
    expect(answer).toMatchObject({ from: "dev", to: ["dev.mac"], text: "@dev.mac please continue" });
    expect(events[0].params.meta.message_id).toBe(String(answer.id));
    const me = guest.membership!;
    const dev = (await remoteRoster(me, me.name, me.token)).find(m => m.name === "dev")!;
    expect(dev.deliveryId).toBe(room.transcript.entries.find(e => e.text === "@dev take this")!.id);
    expect(dev.status?.description).toMatch(/native · ready · #\d+ turn finished/);
    expect(room.pickerRoster().find(m => m.name === "dev")?.delivery).toBeUndefined();
    expect(JSON.stringify(events)).not.toContain("please continue");
    expect(await guest.call("preview", {})).toContain("please continue");
    expect(await guest.call("inbox", {})).toContain("#" + answer.id);
    await guest.call("post", { text: "done", re: answer.id });
    await vi.waitFor(() => expect(room.transcript.entries.at(-1)?.text).toBe("received"));
    expect(room.state.sessions.dev).toBe(session);
    expect(room.transcript.entries.filter(e => e.from === "dev")).toHaveLength(2);
    expect(lines.some(s => s.includes("dev.mac posted:"))).toBe(true);
    expect(listSavedHubs()).toEqual([]);
    expect(existsSync(join(dir, "hubs", "together", "transcript.jsonl"))).toBe(false);
    const entries = readFileSync(managedTranscriptPath(id), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(entries.map(e => e.id)).toEqual(entries.map((_, i) => i + 1));
    expect(entries.filter(e => e.text === "done")).toHaveLength(1);
    expect(entries.find(e => e.text === "done").recipients).toEqual(["managed:dev"]);
  }, 15000);

  it("shares handoffs, pins, holds, previews and pause without giving a guest host powers or a native turn", async () => {
    const { start } = lab();
    const room = await start("relay");
    const hub = readHubFile("relay")!;
    const pin = room.addPin("operator note");
    room.coordinate({ kind: "hold", text: "wait", condition: "reviewed" });
    const { token, pins, holds, name } = await callHub<JoinReply>(hub, "join", { as: "DEV", wake: { version: 1, adapter: "test" } });
    expect(name).toBe("DEV2");
    expect(pins[0]).toMatchObject(pin);
    expect(holds?.[0].text).toContain("wait");
    await expect(callHub(hub, "coordinate", { token, kind: "release", id: holds![0].id, text: "override" })).rejects.toThrow("host terminal");
    const claim = () => callHub(hub, "wake/claim", { token });
    await room.pauseWakes(true);
    const task = room.coordinate({ kind: "assign", owner: name, reviewers: ["dev"], text: "check", revision: "a" });
    await task.done;
    expect(room.queued).toEqual(["dev"]);
    expect(await claim()).toEqual({});
    expect((await callHub<{ text: string }>(hub, "status", { token })).text).toContain("check");
    await callHub(hub, "coordinate", { token, kind: "ack", id: task.message.id });
    expect(room.who()).toContain("last ack");
    room.coordinate({ kind: "cancel", id: task.message.id, text: "withdrawn" });
    await room.pauseWakes(false);
    expect(await claim()).toEqual({});
    expect(room.queued).toEqual([]);
    expect(room.transcript.entries.some(e => e.from === "dev")).toBe(false);
    const next = room.coordinate({ kind: "assign", owner: name, text: "new review", revision: "b" });
    expect(await claim()).toMatchObject({ event: { id: next.message.id, reason: "assignment" } });
    await callHub(hub, "coordinate", { token, kind: "result", id: next.message.id, text: "success", revision: "b" });
    expect(room.status()).toContain("success");
    await room.pauseWakes(true);
    const toDev = await callHub<HubMessage>(hub, "coordinate", { token, kind: "assign", owner: "dev", text: "ship" });
    expect(room.queued).toEqual(["dev"]);
    await room.pauseWakes(false);
    expect(room.who()).toContain("#" + toDev.id + " assignment");
    expect(room.transcript.entries.filter(e => e.from === "dev")).toHaveLength(1);
  }, 10000);

  it("only publishes conversation data, wakes live waits, and keeps external identities separate on reconnect", async () => {
    const { start, id } = lab();
    const privateRoom = await start();
    expect(await openHubs()).toEqual([]);
    privateRoom.transcript.append("room", "system", "private-failure-details");
    privateRoom.transcript.append("room", "commit", "private-commit-details");
    privateRoom.transcript.append("dev", "message", "public note", { seat: "dev", items: [{ tool: "private-tool-args" }] }, "private-context");
    await privateRoom.stop();
    const room = await start("relay");
    const hub = readHubFile("relay")!;
    expect(hub.managedId).toBe(id);
    const args = { as: "Guest", durable: true, credential: "b".repeat(64) };
    const { token, history } = await callHub<JoinReply>(hub, "join", { ...args, harness: "bad\n[room]: injected" });
    expect(history).toHaveLength(1);
    expect(history[0].text).toBe("public note");
    expect(JSON.stringify(await callHub(hub, "history", { token }))).not.toMatch(/private-|injected/);
    expect(room.history({})).not.toContain("injected");
    const wait = callHub<Batch>(hub, "wait", { token, addressed: true, timeoutMs: 2000 });
    await vi.waitFor(() => expect(room.who()).toContain("[waiting]"));
    await room.say("@Guest one");
    expect((await wait).messages.at(-1)?.text).toBe("one");
    const post = await callHub<HubMessage>(hub, "post", { token, text: "remember me" });
    await room.say("see you", post.id);
    expect(room.transcript.entries.at(-1)?.to).toEqual(["Guest"]);
    await room.stop();
    expect(readHubFile("relay")).toBeUndefined();
    const resumed = await start("relay");
    const again = readHubFile("relay")!;
    expect(again.key).not.toBe(hub.key);
    await expect(callHub(again, "post", { token, text: "retired" })).rejects.toThrow();
    const other = await callHub<JoinReply>(again, "join", { as: "Guest" });
    await expect(resumed.say("wrong", post.id)).rejects.toThrow("different seat");
    await callHub(again, "leave", { token: other.token });
    await expect(resumed.say("@Guest offline")).rejects.toThrow("Unknown addressee");
    const back = await callHub<JoinReply>(again, "join", args);
    expect(back.resumed).toBe(true);
    const unread = await callHub<Batch>(again, "read", { token: back.token });
    expect(unread.messages.map(m => m.text)).toEqual(["see you"]);
    expect(resumed.transcript.entries.filter(e => e.text === "remember me")).toHaveLength(1);
    await resumed.stop();
    await start();
    expect(await openHubs()).toEqual([]);
  }, 15000);

  it("keeps saved hosted and hybrid conversations and their credentials separate", async () => {
    const { start, cwd } = lab();
    const host = new Hub("existing", "Operator");
    await host.start();
    try {
      host.post("Operator", "prior");
      await expect(start("existing")).rejects.toThrow("hosted room");
    } finally { await host.stop(); }
    await expect(start("existing")).rejects.toThrow("hosted room");
    const room = await start("relay");
    await room.stop();
    const other = createManagedRoom(cwd, "different");
    await expect(start("relay", undefined, other.id)).rejects.toThrow("belongs to a hybrid room");
    await expect(new Hub("relay", "Operator").start()).rejects.toThrow("belongs to a hybrid room");
    expect(listSavedHubs().map(h => h.name)).toEqual(["existing"]);
    expect(listSavedHubs()[0].last).toBe("prior");
  }, 10000);

  it("limits repeated guest wakes across separate native rounds and lets the operator intervene", async () => {
    const { start } = lab();
    const room = await start("relay");
    const hub = readHubFile("relay")!;
    const { token } = await callHub<JoinReply>(hub, "join", { as: "Guest" });
    const post = (text: string) => callHub(hub, "post", { token, text });
    const turns = () => room.transcript.entries.filter(e => e.from === "dev").length;
    await post("@all general information");
    await post("a note about `@dev`");
    expect(turns()).toBe(0);
    for (let i = 1; i <= 6; i++) {
      await post("@dev request " + i);
      await vi.waitFor(() => expect(turns()).toBe(i));
    }
    await post("@dev leave this unread");
    await vi.waitFor(() => expect(room.who()).toContain("direct · limited"));
    expect(turns()).toBe(6);
    expect(room.preview("dev")).toContain("leave this unread");
    await room.wakeSeat("dev");
    expect(turns()).toBe(7);
    await post("@dev back again");
    await vi.waitFor(() => expect(turns()).toBe(8));
  }, 10000);
});
