import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WakeEvent } from "@kaiser-factorial/room-protocol";
import { callHub } from "../src/hub/client.js";
import { Hub } from "../src/hub/hub.js";
import { remoteRoster } from "../src/hub/draft.js";
import { pickerMembers } from "../src/ui/delivery.js";
import { runLocalWake } from "../src/hub/local-wake.js";
import { JoinServer } from "../src/hub/join.js";
import { bindWake, codexQueue, type ChannelNotification } from "../src/hub/wake-adapters.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
const thread = "12345678-1234-4321-8234-123456789abc";
const wake = { version: 1, adapter: "test" };
const direct = { wake: "addressed" };

function codexFixture(dir: string, warning = false) {
  writeFileSync(join(dir, "codex"), `#!/bin/sh
case "$*" in
  "queue --help") echo "--thread --resume";;
  "app-server daemon version") echo '{"status":"running"}';;
  "queue --thread "*) printf '%s\\n' "$@" >> "$CAPTURE"
    ${warning ? 'echo "warning: failed to resume" >&2' : ":"};;
  *) exit 9;;
esac
`, { mode: 0o700 });
}

async function lab() {
  const dir = mkdtempSync(join(tmpdir(), "room-wake-"));
  const env = { ...process.env, ROOM_CONFIG_DIR: dir, ROOM_MEMBERS_DIR: join(dir, "local") };
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  async function start() {
    const h = new Hub("lab", "Tester", env);
    await h.start();
    cleanup.push(() => h.stop());
    return h;
  }
  const hub = await start();
  const events: ChannelNotification[] = [];
  function agent(extra: NodeJS.ProcessEnv = {}) {
    const a = new JoinServer({ env: { ...env, ROOM_WAKE_ADAPTER: "claude", ...extra },
      harness: () => process.pid, channel: event => events.push(event) });
    cleanup.push(() => a.leave());
    return a;
  }
  const claim = async (token: string) => (await callHub<{ event?: WakeEvent }>(hub.info!, "wake/claim", { token })).event;
  return { hub, agent, env, dir, events, start, claim };
}

describe("hosted wake protocol", () => {
  it("shows authenticated sender-specific receipts without reading, touching presence, claiming or leaking the sender list", async () => {
    const { hub, claim } = await lab();
    const sender = hub.join("Peer");
    const a = hub.join("A", { wake: { ...wake, from: ["Peer"] } });
    const hostPost = hub.post("Tester", "@A for host");
    const post = hub.postAs(sender.token, "@A check");
    const lookup = async () => (await remoteRoster(hub.info!, sender.name, sender.token)).find(m => m.name === "A")!.status!.description;
    const host = () => pickerMembers(hub.pickerRoster()).find(m => m.name === "A")!.status!.description;
    expect(host()).toContain(`no wake from you · #${hostPost.id} unread`);
    const before = hub.who();
    await delay(10);
    expect(await lookup()).toContain(`registered · #${post.id} unread`);
    expect(hub.who()).toEqual(before);
    const raw = await callHub(hub.info!, "who", { token: sender.token, picker: true });
    expect(JSON.stringify(raw)).not.toMatch(/"allowed"|authorId|recipients|for host|@A check/);
    await expect(remoteRoster(hub.info!, sender.name, "bogus")).rejects.toThrow();
    expect((await claim(a.token))?.id).toBe(post.id);
    expect(await lookup()).toContain("wake claimed");
    await callHub(hub.info!, "wake/receipt", { token: a.token, id: post.id, outcome: "queued" });
    expect(await lookup()).toContain(`#${post.id} unread · wake queued`);
    expect(host()).not.toContain("queued");
    hub.read(a.token);
    hub.postAs(sender.token, "@all announcement");
    hub.postAs(a.token, "unrelated");
    hub.post("Tester", "someone else's reply", post.id);
    expect(await lookup()).toContain(`#${post.id} read · wake queued`);
    expect(await lookup()).not.toContain("reply");
    const answer = hub.postAs(a.token, "answer", post.id);
    expect(await lookup()).toContain(`reply #${answer.id}`);
    hub.pauseWakes(true);
    expect(await lookup()).toContain("wakes paused");
  });

  it("keeps durable offline receipts separate from a new occupant of the same display name", async () => {
    const { hub } = await lab();
    const seat = { durable: true, credential: "a".repeat(64) };
    const old = hub.join("A", seat);
    const post = hub.post("Tester", "@A hello");
    hub.leave(old.token);
    expect(pickerMembers(hub.pickerRoster())).toMatchObject([{ offline: true, deliveryId: post.id }]);
    const fresh = hub.join("a");
    const rows = pickerMembers(hub.pickerRoster());
    expect(rows).toHaveLength(1);
    expect(rows[0].deliveryId).toBeUndefined();
    hub.leave(fresh.token);
    hub.join("A", seat);
    expect(pickerMembers(hub.pickerRoster())[0].deliveryId).toBe(post.id);
  });

  it("requires local opt-in, binds Codex to a UUID, and never takes a target from an MCP tool argument alone", async () => {
    const { hub, agent } = await lab();
    const a = agent({ ROOM_WAKE_ADAPTER: "" });
    await expect(a.call("join", { as: "A", ...direct })).rejects.toThrow("Enable an adapter locally");
    const codex = agent({ ROOM_WAKE_ADAPTER: "codex" });
    await expect(codex.call("join", { as: "A", ...direct, chatId: thread })).rejects.toThrow("locally bound");
    await expect(codex.call("join", { as: "A", ...direct, chatId: thread }, "different")).rejects.toThrow("locally bound");
    await expect(codex.call("join", { as: "A", ...direct }, "some-name")).rejects.toThrow("UUID");
    expect(hub.who()).toEqual([]);
    expect(() => bindWake({ ...direct, harness: "claude" }, { transport: "cli" }, {})).toThrow("MCP channel");
    expect(() => bindWake({ ...direct, harness: "codex" }, { transport: "cli", chatId: "-x" }, {})).toThrow("UUID");
    await a.call("join", { as: "A" });
    expect(hub.who()[0].wake).toBeUndefined();
    await expect(callHub(hub.info!, "wake/next", { token: a.membership!.token })).rejects.toThrow("disabled");
    await expect(callHub(hub.info!, "wake/claim", { token: "invalid" })).rejects.toThrow("not in this room");
  });

  it("exposes tools to caching Codex clients up front and still requires membership", async () => {
    const { agent } = await lab();
    const c = agent({ ROOM_WAKE_ADAPTER: "" });
    await c.answer({ method: "initialize", id: 0, params: { clientInfo: { name: "codex-mcp-client" } } });
    const list = await c.answer({ method: "tools/list", id: 1 });
    expect(list).toMatchObject({ result: { tools: expect.arrayContaining([expect.objectContaining({ name: "inbox" })]) } });
    await expect(c.call("inbox", {})).rejects.toThrow("Join a room first");
  });

  it("uses authenticated identities, filters chatter and broadcasts, and rejects bogus receipts", async () => {
    const { hub, claim } = await lab();
    const p = hub.join("Peer");
    const a = hub.join("A", { wake: { ...wake, from: ["Peer"] } });
    const b = hub.join("B", { wake });
    hub.post("Tester", "@A host");
    hub.postAs(p.token, "@all broadcast");
    hub.postAs(p.token, "ignored `@A`");
    hub.postAs(a.token, "@A self");
    expect(await claim(a.token)).toBeUndefined();
    const direct = hub.postAs(p.token, "@A hello");
    expect(await claim(a.token)).toEqual({ version: 1, id: direct.id, reason: "direct" });
    expect(await claim(a.token)).toBeUndefined();
    expect(await claim(b.token)).toBeUndefined();
    const receipt = (token: string, outcome: string, id = direct.id) =>
      callHub(hub.info!, "wake/receipt", { token, outcome, id });
    await expect(receipt(b.token, "emitted")).rejects.toThrow();
    await expect(receipt(a.token, "started")).rejects.toThrow();
    await expect(receipt(a.token, "emitted", 500)).rejects.toThrow();
    await receipt(a.token, "emitted");
    await expect(receipt(a.token, "queued")).rejects.toThrow();
    expect(hub.status()).toContain("emitted (unread)");
    hub.read(a.token);
    expect(hub.status()).toContain("emitted (read)");
    hub.leave(p.token);
    hub.postAs(hub.join("Peer").token, "@A reused alias");
    expect(await claim(a.token)).toBeUndefined();
  });

  it("distinguishes work, acknowledgements, assignments, supersession, results and directed replies", async () => {
    const { hub, claim } = await lab();
    const a = hub.join("A", { wake }), b = hub.join("B", { wake }), c = hub.join("C", { wake });
    const assign = () => hub.coordinate({ kind: "assign", owner: "B", reviewers: ["C"], text: "verify" }, a.token);
    const old = assign();
    hub.coordinate({ kind: "cancel", id: old.id, text: "stale" }, a.token);
    expect(await claim(b.token)).toBeUndefined();
    const task = assign();
    expect(await claim(b.token)).toMatchObject({ id: task.id, reason: "assignment" });
    expect(await claim(c.token)).toMatchObject({ id: task.id, reason: "assignment" });
    hub.read(b.token);
    hub.coordinate({ kind: "ack", id: task.id }, b.token);
    hub.coordinate({ kind: "work", text: "@A progress" }, b.token);
    expect(await claim(a.token)).toBeUndefined();
    const result = hub.coordinate({ kind: "result", id: task.id, text: "tested" }, b.token);
    expect(await claim(a.token)).toMatchObject({ id: result.id, reason: "result" });
    const reply = hub.postAs(a.token, "one more?", result.id);
    expect(await claim(b.token)).toMatchObject({ id: reply.id, reason: "direct" });
  });

  it("informs a replaced team without waking it for its successor's assignment", async () => {
    const { hub, claim } = await lab();
    const a = hub.join("A", { wake }), b = hub.join("B", { wake }), c = hub.join("C", { wake });
    const old = hub.coordinate({ kind: "assign", owner: "A", reviewers: ["B"], text: "first" });
    const next = hub.coordinate({ kind: "assign", id: old.id, owner: "C", text: "second @A" });
    expect(await claim(a.token)).toBeUndefined();
    expect(await claim(b.token)).toBeUndefined();
    expect(await claim(c.token)).toMatchObject({ id: next.id, reason: "assignment" });
    expect(hub.read(a.token).find(m => m.id === next.id)?.to).toContain("A");
  });

  it("coalesces bursts, leaves the inbox alone and emits only the Claude channel contract", async () => {
    const { hub, agent, events, dir } = await lab();
    const a = agent();
    const init = await a.answer({ method: "initialize", id: 1 });
    expect(init).toMatchObject({ result: { capabilities: { experimental: { "claude/channel": {} } } } });
    expect(JSON.stringify(init)).not.toContain("channel/permission");
    await a.call("join", { as: "A", chatId: thread, ...direct });
    const peer = hub.join("Peer");
    hub.pauseWakes(true);
    for (let i = 0; i < 4; i++) hub.postAs(peer.token, "@A private payload " + i);
    const id = hub.lastId;
    expect(hub.status()).toContain("wake claude paused");
    await delay(400);
    expect(events).toEqual([]);
    hub.pauseWakes(false);
    await vi.waitFor(() => expect(hub.status()).toContain("emitted (unread)"), { timeout: 2500 });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ method: "notifications/claude/channel", params: { meta: { message_id: String(id) } } });
    expect(JSON.stringify(events)).not.toContain("payload");
    expect(readFileSync(join(dir, "hubs/lab/seats.json"), "utf8")).not.toContain(thread);
    hub.postAs(peer.token, "@A more");
    await delay(450);
    expect(events).toHaveLength(1);
    expect(hub.peek(a.membership!.token).unread).toBe(5);
    expect(await a.call("inbox", {})).toContain("@A more");
    expect(hub.status()).toContain("emitted (read)");
  });

  it("suppresses a foreground read or matching wait, and cancels on takeover", async () => {
    const { agent, hub, events } = await lab();
    const a = agent();
    const args = { as: "A", seat: "durable", ...direct };
    await a.call("join", args);
    hub.post("Tester", "@A race");
    expect(await a.call("inbox", {})).toContain("@A race");
    const waiting = a.call("wait", { addressed: true, seconds: 2 });
    await vi.waitFor(() => expect(hub.who()[0].waiting).toBe(true));
    hub.post("Tester", "@A active");
    expect(await waiting).toContain("@A active");
    hub.post("Tester", "@A retire");
    const b = agent();
    await b.call("join", { ...args, takeover: true, wake: "off" });
    await delay(500);
    expect(events).toEqual([]);
    expect(hub.who()[0].wake).toBeUndefined();
  });

  it("holds rapid unthreaded ping-pong after six peer wakes and lets a human reset it", async () => {
    const { hub, claim } = await lab();
    const a = hub.join("A", { wake }), b = hub.join("B");
    for (let i = 0; i < 7; i++) {
      hub.postAs(b.token, "@A again");
      expect(Boolean(await claim(a.token))).toBe(i < 6);
      hub.read(a.token);
    }
    expect(hub.status()).toContain("limited");
    hub.post("Tester", "@A continue");
    expect(await claim(a.token)).toBeDefined();
  });

  it("holds a long-running reply chain while allowing independent work after the burst window", async () => {
    const { hub, claim } = await lab();
    const a = hub.join("A", { wake }), b = hub.join("B");
    const clock = vi.spyOn(Date, "now");
    let now = Date.now();
    try {
      let re: number | undefined;
      for (let i = 0; i < 7; i++) {
        clock.mockReturnValue(now += 61_000);
        re = hub.postAs(b.token, "@A follow up", re).id;
        expect(Boolean(await claim(a.token))).toBe(i < 6);
        hub.read(a.token);
      }
      hub.postAs(b.token, "@A different task");
      expect(await claim(a.token)).toBeDefined();
    } finally { clock.mockRestore(); }
  });
});

describe("hosted wake adapters", () => {
  it("rejects a blocked daemon before registration and keeps local diagnostics private", async () => {
    const { dir, hub, agent } = await lab();
    writeFileSync(join(dir, "codex"), `#!/bin/sh
if [ "$1" = queue ]; then echo "--thread --resume"; exit 0; fi
echo "Operation not permitted /private/secret.sock" >&2
exit 1
`, { mode: 0o700 });
    const a = agent({ ROOM_WAKE_ADAPTER: "codex", PATH: dir });
    const error = await a.call("join", { as: "A", ...direct }, thread).catch(e => e.message);
    expect(error).toContain("lacks permission");
    expect(error).not.toContain("secret.sock");
    expect(hub.who()).toEqual([]);
    await expect(a.call("join", { as: "A", harness: "codex", wake: "external" }, thread)).rejects.toThrow("CLI participant");
    await a.call("join", { as: "A" });
    expect(hub.who()[0].wake).toBeUndefined();
  });

  it("pairs an external listener to one opted-in participant and exits on leave", async () => {
    const { dir, hub, env } = await lab();
    const a = new JoinServer({ transport: "cli", env: { ...env, PATH: "/absent" }, harness: () => process.pid });
    cleanup.push(() => a.leave());
    const opts = { as: "A", chatId: thread };
    const capture = join(dir, "captured");
    codexFixture(dir);
    const operator = { ...env, PATH: dir, CAPTURE: capture };
    await a.call("join", opts);
    await expect(runLocalWake("lab", opts, operator)).rejects.toThrow("matching");
    await a.leave();
    expect(await a.call("join", { ...opts, harness: "codex", wake: "external", wakeFrom: "host" })).toContain("room wake-local");
    expect(hub.status()).toContain("codex-local registered");
    await expect(runLocalWake("lab", { ...opts, as: "B" }, operator)).rejects.toThrow("matching");
    await expect(runLocalWake("lab", { ...opts, chatId: thread.slice(0, -1) + "d" }, operator)).rejects.toThrow("matching");
    const watching = runLocalWake("lab", opts, operator);
    await vi.waitFor(() => expect(hub.status()).toContain("codex-local listening"));
    await expect(runLocalWake("lab", opts, operator)).rejects.toThrow();
    hub.postAs(hub.join("Peer").token, "@A peer");
    await delay(440);
    expect(hub.who()[0].wake?.last).toBeUndefined();
    const post = hub.post("Tester", "@A host");
    await vi.waitFor(() => expect(hub.status()).toContain("queued (unread)"), { timeout: 2500 });
    expect(readFileSync(capture, "utf8").trim().split("\n")).toEqual(["queue", "--thread", thread, "--resume", "--message", expect.stringContaining("post #" + post.id)]);
    await a.leave();
    await watching;
  });

  it("passes the terminal flags through to Codex and limits the allowed sender", async () => {
    const { dir, hub, env } = await lab();
    const capture = join(dir, "cli-queue");
    codexFixture(dir);
    const child = spawn(process.execPath, ["--import", "tsx", "bin/room.ts", "join", "lab", "--as", "B",
      "--harness", "codex", "--chat-id", thread, "--wake", "addressed", "--wake-from", "host"],
      { env: { ...env, CAPTURE: capture, PATH: dir }, stdio: "pipe", timeout: 10000 });
    cleanup.push(() => { if (child.exitCode === null) child.kill(); });
    const exited = new Promise(resolve => child.once("close", resolve));
    let output = "";
    child.stdout.on("data", b => { output += b; });
    child.stderr.on("data", b => { output += b; });
    await vi.waitFor(() => expect(hub.status(), output).toContain("wake codex listening"), { timeout: 5000 });
    hub.postAs(hub.join("Peer").token, "@B peer");
    await delay(500);
    expect(hub.who()[0].wake?.last).toBeUndefined();
    hub.post("Tester", "@B host");
    await vi.waitFor(() => expect(hub.status()).toContain("queued (unread)"), { timeout: 2500 });
    expect(readFileSync(capture, "utf8")).toContain("/inbox and /status");
    child.stdin.end("/inbox\n/leave\n");
    expect(await exited, output).toBe(0);
    expect(output).toContain("@B peer");
    expect(output).toContain("@B host");
    expect(hub.who().map(m => m.name)).toEqual(["Peer"]);
  }, 12000);

  it("invokes Codex once with the bound UUID and a fixed message, classifies warnings and never consumes a post", async () => {
    const { dir, hub, agent } = await lab();
    const capture = join(dir, "args");
    codexFixture(dir, true);
    const b = agent({ ROOM_WAKE_ADAPTER: "codex", PATH: dir, CAPTURE: capture });
    await b.call("join", { as: "B", ...direct }, thread);
    hub.post("Tester", "@B do not copy this text");
    await vi.waitFor(() => expect(hub.status()).toContain("resume-warning (unread)"), { timeout: 2500 });
    const argv = readFileSync(capture, "utf8").trim().split("\n");
    expect(argv).toEqual(["queue", "--thread", thread, "--resume", "--message", expect.stringContaining("post #" + hub.lastId)]);
    expect(argv.at(-1)).not.toContain("do not copy");
    expect(hub.status()).not.toContain(thread);
    expect(await b.call("inbox", {})).toContain("do not copy");
    const missing = codexQueue(thread, "cli", { PATH: join(dir, "empty") });
    expect(await missing.deliver({ version: 1, id: 1, reason: "direct" }, new AbortController().signal)).toBe("failed");
    await expect(missing.deliver({ version: 1, id: -1, reason: "direct" }, new AbortController().signal)).rejects.toThrow("Invalid wake");
  });

  it("reconnects a durable channel in the background, retaining pending reads and an at-most-once wake claim", async () => {
    const { start, hub, agent, events } = await lab();
    const a = agent();
    await a.call("join", { as: "A", seat: "test", ...direct });
    const before = hub.post("Tester", "@A already notified");
    await vi.waitFor(() => expect(hub.status()).toContain("emitted (unread)"), { timeout: 2000 });
    await hub.stop();
    const next = await start();
    await vi.waitFor(() => expect(next.who()[0]?.wake?.state).toBe("listening"), { timeout: 4200 });
    expect(next.who()[0].wake?.last).toMatchObject({ id: before.id, outcome: "emitted", read: false });
    expect(next.peek(a.membership!.token).unread).toBe(1);
    await delay(450);
    expect(events).toHaveLength(1);
    expect(await a.call("inbox", {})).toContain("already notified");
    next.post("Tester", "@A new post");
    await vi.waitFor(() => expect(events).toHaveLength(2), { timeout: 2000 });
    expect(await a.call("inbox", {})).toContain("new post");
  }, 10000);

  it("round trips through the real Room server, a Claude channel and a deterministic Codex CLI fixture", async () => {
    const { agent, dir, hub, events } = await lab();
    const a = agent();
    const capture = join(dir, "queue");
    codexFixture(dir);
    const b = agent({ ROOM_WAKE_ADAPTER: "codex", ROOM_CHAT_ID: thread, ROOM_MEMBERS_DIR: join(dir, "B"),
      ROOM_WAKE_FROM: "A", PATH: dir, CAPTURE: capture });
    await a.call("join", { as: "A", ...direct });
    await b.call("join", { as: "B", ...direct });
    hub.post("Tester", "@A start");
    await vi.waitFor(() => expect(events).toHaveLength(1));
    await a.call("inbox", {});
    await a.call("post", { text: "@B ping" });
    const ping = hub.lastId;
    await vi.waitFor(() => expect(hub.status()).toContain("queued (unread)"), { timeout: 2500 });
    expect(readFileSync(capture, "utf8")).toContain("post #" + ping);
    expect(await b.call("inbox", {})).toContain("@B ping");
    await b.call("post", { re: ping, text: "pong" });
    await vi.waitFor(() => expect(events).toHaveLength(2), { timeout: 2000 });
    expect(events[1].params.meta.message_id).toBe(String(hub.lastId));
    expect(await a.call("inbox", {})).toContain("pong");
    expect(hub.peek(a.membership!.token).unread).toBe(0);
  });
});
