import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { tagsIn } from "@kaiser-factorial/room-protocol";
import { connections, membersDir, memberships } from "../src/hub/client.js";
import { Hub, readHostedTranscript } from "../src/hub/hub.js";
import { JoinServer } from "../src/hub/join.js";
import { coordinationArgs } from "../src/coordination/commands.js";
import { participantCommand } from "../src/hub/participant.js";
import { hookOutput } from "../src/hub/hook.js";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "room-upgrade-"));
  const env = { ...process.env, ROOM_CONFIG_DIR: dir, ROOM_MEMBERS_DIR: join(dir, "local") };
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const start = async () => {
    const h = new Hub("practice", "Host", env);
    await h.start();
    cleanup.push(() => h.stop());
    return h;
  };
  const session = (extra: NodeJS.ProcessEnv = {}) => {
    const agent = new JoinServer({ env: { ...env, ...extra }, harness: () => process.pid });
    cleanup.push(() => agent.leave());
    return agent;
  };
  return { env, start, session, hub: await start() };
}

const run = (a: JoinServer, s: string) => a.call(...participantCommand(s));
const host = (h: Hub, s: string) => h.coordinate(coordinationArgs(s)!);
function visits(h: Hub, count: number) {
  for (let i = 0; i < Math.floor(count / 2); i++) h.leave(h.join("Visitor", { history: 0 }).token);
  if (count % 2) h.join("Visitor");
}

describe("hosted coordination", () => {
  it("recognizes whole names, exact broadcasts and copied transcript IDs", () => {
    const names = ["Tester", "Tester-East", "Tester2", "all-hands", "one", "one.dev"];
    expect(tagsIn("@tester-east, @Tester2! @one.dev.", names)).toEqual(["Tester-East", "Tester2", "one.dev"]);
    expect(tagsIn("@all-hands", names)).toEqual(["all-hands"]);
    expect(tagsIn("@all-hands @Tester-West", ["Tester"])).toEqual([]);
    expect(tagsIn("@ALL.", names)).toEqual(["all"]);
    expect(tagsIn("a@Tester `@all` \n```\n@Tester-East\n```", names)).toEqual([]);
    expect(participantCommand("/history before #42 3")).toEqual(["history", { before: 42, limit: 3 }]);
    expect(participantCommand("/re #42 done")).toEqual(["post", { re: 42, text: "done" }]);
    expect(participantCommand("/post /wait 20")).toEqual(["post", { text: "/wait 20" }]);
    for (const arg of ["##2", "#", "-2", "0", "2.", "9".repeat(20)]) expect(() => participantCommand(`/re ${arg} post`)).toThrow();
  });

  it.each([49, 50, 51])("delivers the triggering post exactly once behind %i presence events", async count => {
    const { hub, session } = await fixture();
    const a = session();
    await a.call("join", { as: "Reader" });
    visits(hub, count);
    hub.post("Host", "@Reader wake");
    const page = await run(a, "/wait 1");
    expect(page).toContain(`1 post · ${count} presence changes`);
    expect(page).toContain("@Reader wake");
    expect(hub.peek(a.membership!.token).unread).toBe(0);
    expect(await run(a, "/inbox")).toBe("Nothing new.");
    expect(hub.messages.filter(m => m.text.includes("wake"))).toHaveLength(1);
  });

  it("separates timeouts, directed waits, shared visibility and hook delivery", async () => {
    const { hub, session, env } = await fixture();
    const a = session(), b = session({ ROOM_MEMBERS_DIR: join(env.ROOM_CONFIG_DIR, "east") });
    await a.call("join", { as: "Tester" });
    await b.call("join", { as: "Tester-East" });
    const slow = run(a, "/wait 1 addressed");
    const fast = run(b, "/wait 2 addressed");
    await delay(50);
    expect(hub.who().every(m => m.waiting)).toBe(true);
    hub.post("Host", "@Tester-East verify");
    expect(await fast).toContain("→ Tester-East: @Tester-East");
    expect(hub.who()[0]).toMatchObject({ waiting: true, unread: 1, addressed: 0 });
    const hook = (env: NodeJS.ProcessEnv) => hookOutput("stop", {}, { env, self: process.pid, info: () => undefined });
    expect(await hook(env)).toBe("");
    hub.post("Host", "@Tester-East again");
    expect(JSON.parse(await hook({ ...env, ROOM_MEMBERS_DIR: join(env.ROOM_CONFIG_DIR, "east") })).decision).toBe("block");
    expect(await slow).toContain("Wait expired.");
    expect(hub.who().every(m => !m.waiting)).toBe(true);
    visits(hub, 2);
    expect(await run(a, "/wait 1")).toContain("Wait expired. 0 posts · 2 presence changes");
  });

  it("keeps welcome posts, a single pin, non-consuming triage and chronological thread pages", async () => {
    const { hub, session } = await fixture();
    const m = hub.post("Host", "Use build C");
    hub.pin("Control note");
    visits(hub, 10);
    const a = session();
    const intro = await a.call("join", { as: "Reader" });
    expect(intro).toContain(m.text);
    expect(intro.match(/Control note/g)).toHaveLength(1);
    const zero = await session().call("join", { as: "Other", history: 0 });
    expect(zero).not.toContain(m.text);
    expect(zero.match(/Control note/g)).toHaveLength(1);
    hub.post("Host", "@Other task");
    const one = hub.post("Host", "@Reader read", m.id);
    hub.post("Host", "general");
    const before = hub.peek(a.membership!.token);
    expect(await run(a, "/who")).toContain("3 unread · 1 addressed");
    expect(await run(a, "/preview")).toContain("general");
    expect(await run(a, "/history after #1 3")).toContain("/history after 4 3");
    expect(hub.peek(a.membership!.token)).toEqual(before);
    expect(await run(a, `/re #${one.id} \`@Other\` done`)).toContain("→ Host");
    expect(await run(a, `/re #${one.id} @Other please`)).toContain("→ Other");
    const thread = await run(a, `/thread #${m.id}`);
    expect(thread).toContain("done");
    expect(thread).not.toContain("general");
    await run(a, "/inbox");
    expect(hub.peek(a.membership!.token)).toMatchObject({ unread: 0, addressed: 0 });
  });

  it("recovers three pages in order, retains the new live tail, and blocks draft replay", async () => {
    const { hub, session, start } = await fixture();
    const a = session();
    await a.call("join", { as: "Reader" });
    await hub.stop();
    const fresh = await start();
    visits(fresh, 100);
    for (let i = 0; i < 100; i++) fresh.post("Host", "post-" + i);
    fresh.post("Host", "cancel now");
    const first = await run(a, "release ready");
    const token = a.membership!.token;
    expect(first).toContain("Not sent");
    expect(first).toContain("/inbox");
    expect(first).not.toContain("No missed");
    expect(fresh.peek(token).unread).toBe(51);
    fresh.post("Host", "fresh message");
    const second = await run(a, "/inbox");
    expect(fresh.peek(token).unread).toBe(2);
    const third = await run(a, "/wait 1");
    expect(third).toContain("cancel now");
    expect(third).not.toContain("fresh message");
    expect((first + second + third).match(/post-\d+/g)).toEqual(Array.from({ length: 100 }, (_, i) => "post-" + i));
    expect(await run(a, "/send")).toContain("Read 1 new");
    expect(await run(a, "/inbox")).toContain("fresh message");
    expect(await run(a, "/cancel")).toContain("Nothing sent");
    expect(fresh.messages.some(m => m.text === "release ready")).toBe(false);
    await fresh.stop();
    const again = await start();
    const watcher = again.join("Watch");
    again.post("Host", "read me");
    expect(await run(a, "new draft")).toContain("read me");
    expect(again.read(watcher.token).map(m => m.text)).toEqual(["read me"]);
    const confirms = await Promise.all([run(a, "/send"), run(a, "/send")]);
    expect(confirms.filter(x => x.includes("Posted"))).toHaveLength(1);
    expect(again.read(watcher.token).map(m => m.text)).toEqual(["new draft"]);
  });

  it("resumes by private chat, preserves assignment identity and shows exactly which revision still needs review", async () => {
    const { hub, session, start, env } = await fixture();
    const a = session({ CODEX_THREAD_ID: "chat-111" });
    await a.call("join", { as: "Review" });
    const hold = host(hub, "/hold Keep devices unchanged --until owner agrees");
    const parent = hub.postAs(a.membership!.token, "ready");
    await run(a, "/inbox");
    await a.leave();
    expect(hub.who(true)[0].disconnected).toBe(true);
    expect(() => hub.post("Host", "old name", parent.id)).toThrow("disconnected");
    const other = hub.join("Review");
    expect(() => hub.post("Host", "old name", parent.id)).toThrow("different seat");
    expect(() => hub.post("Host", "@Unknown check", parent.id)).toThrow("Unresolved");
    expect(hub.peek(other.token).addressed).toBe(0);
    const renamed = session();
    expect(await renamed.call("join", { as: "NewName", chatId: "chat-111" })).toContain(hold.text);
    expect(hub.post("Host", "still you?", parent.id).to).toEqual(["NewName"]);
    const task = host(hub, "/assign NewName Check movement --rev B");
    const second = host(hub, "/assign NewName Check controls --rev C");
    await renamed.leave();
    await hub.stop();
    const next = await start();
    const agent = session({ CODEX_THREAD_ID: "chat-111" });
    const welcome = await agent.call("join", { as: "QA" });
    expect(welcome).toContain("Check controls");
    expect(welcome).toContain("Check movement");
    expect(welcome).not.toContain(`#${parent.id} [Review]: ready`);
    expect(welcome).toContain(`↳ #${parent.id} (Review: "ready")`);
    expect(welcome).toContain(hold.text);
    await run(agent, "/ack #" + task.id);
    await expect(run(agent, "/ack #" + task.id)).rejects.toThrow("Already acknowledged");
    await run(agent, `/result #${task.id} passed --rev A --evidence notes.txt --ref #${parent.id}`);
    const board = await run(agent, "/status");
    expect(board).toContain("does not cover B");
    expect(board).toContain(`#${task.id} QA · awaiting result for B`);
    expect(board).toContain(`#${second.id} QA · awaiting acknowledgement for C`);
    expect(board).toContain("notes.txt");
    await expect(run(agent, `/release ${hold.id} Proceed`)).rejects.toThrow("Only the host");
    const release = host(next, `/release ${hold.id} Proceed`);
    expect(release.re).toBe(hold.id);
    expect(await run(agent, "/inbox")).toContain("RELEASE");
    expect(next.activeHolds()).toEqual([]);
    expect(connections("practice", env)).toContain("chat-111");
    expect(readFileSync(join(env.ROOM_CONFIG_DIR, "hubs/practice/transcript.jsonl"), "utf8")).not.toContain("chat-111");
    expect(board).not.toContain("chat-111");
  });

  it("keeps simultaneous seats distinct, refuses silent takeover and retires a lost handle", async () => {
    const { hub, session, start } = await fixture();
    const original = session(), fresh = session(), parallel = session();
    const args = { as: "Maker", chatId: "thread-xyz" };
    await original.call("join", args);
    const oldToken = original.membership!.token;
    await parallel.call("join", { ...args, seat: "second" });
    const task = host(hub, "/assign Maker Look here");
    await expect(run(parallel, "/ack " + task.id)).rejects.toThrow("Only the assigned");
    await expect(fresh.call("join", args)).rejects.toThrow("already connected");
    expect(await fresh.call("join", { ...args, takeover: true })).toContain("Look here");
    expect(hub.who().map(m => m.name)).toEqual(["Maker2", "Maker"]);
    expect(() => hub.postAs(oldToken, "stale")).toThrow("not in this room");
    expect(await run(fresh, "/ack " + task.id)).toContain("Posted");
    await hub.stop();
    const reopened = await start();
    await expect(run(original, "/inbox")).rejects.toThrow("retired");
    expect(await run(fresh, "/inbox")).toContain("Rejoined");
    expect(reopened.who().map(m => m.name)).toEqual(["Maker"]);
  });

  it("leaves unread items pending when history or preview is the first command after restart", async () => {
    const { hub, start, session } = await fixture();
    const a = session();
    await a.call("join", { as: "Reader", chatId: "chat-bound" });
    await hub.stop();
    const fresh = await start();
    fresh.post("Host", "Cancel the launch");
    expect(await run(a, "/history")).toContain("Recovery pending");
    expect(await run(a, "/preview")).toContain("Cancel the launch");
    expect(fresh.peek(a.membership!.token).unread).toBe(1);
    await a.leave();
    const b = session();
    expect(await b.call("join", { as: "New", chatId: "chat-bound" })).toContain("Cancel the launch");
    expect(await run(b, "/inbox")).toBe("Nothing new.");
  });

  it("uses per-call MCP chat metadata, leaves unknown IDs unknown, and distinguishes review roles and builds", async () => {
    const { hub, env, session } = await fixture();
    const a = session(), b = session();
    await a.answer({ id: 1, method: "tools/call", params: {
      name: "join", _meta: { threadId: "client-thread" }, arguments: { as: "A", role: "tester" },
    } });
    await b.call("join", { as: "B" });
    expect(connections("practice", env)).toContain("client-thread (MCP metadata)");
    expect(connections("practice", env)).toContain("chat unknown");
    const t = host(hub, "/assign A Menu --reviewers B --rev R1 --build trial --audience QA --scope loopback --transfer local only");
    expect(t.text).toContain("only on the serving computer");
    await run(a, "/ack " + t.id);
    const roster = await run(b, "/who");
    expect(roster).toContain("role tester");
    expect(roster).toContain("for R1");
    expect(roster).not.toContain("client-thread");
    await run(a, "/result " + t.id + " done --rev R1");
    await run(b, "/ack " + t.id);
    const board = await run(a, "/status");
    expect(board).toContain("B · awaiting result for R1");
    expect(board).not.toContain("A · awaiting result");
    expect(await run(a, "/capabilities")).toContain("no worktree access");
  });

  it("fails unwritable membership before joining and keeps the connection journal independent of discovery", async () => {
    const { hub, session, env } = await fixture();
    const bad = join(env.ROOM_CONFIG_DIR, "file");
    writeFileSync(bad, "not a directory");
    await expect(session({ ROOM_MEMBERS_DIR: bad }).call("join", { as: "Fail" })).rejects.toThrow("ROOM_MEMBERS_DIR");
    expect(hub.lastId).toBe(0);
    const a = session({ ROOM_CHAT_ID: "abc-99" });
    await a.answer({ id: 1, method: "initialize", params: { clientInfo: { name: "example" } } });
    await a.call("join", { as: "Real" });
    const m = a.membership!;
    expect(memberships(env)[0].connection?.chatId).toBe("abc-99");
    await a.leave();
    const journal = join(membersDir(env), "connections.jsonl");
    writeFileSync(join(membersDir(env), "unrelated.json"), "{}");
    expect(statSync(journal).mode & 0o777).toBe(0o600);
    expect(connections("practice", env)).toContain("mcp/example  chat abc-99 (ROOM_CHAT_ID)");
    const log = readFileSync(journal, "utf8");
    expect(log).not.toContain(m.token);
    expect(log).not.toContain(m.key);
    expect(memberships(env)).toEqual([]);
    expect(readFileSync(join(membersDir(env), "unrelated.json"), "utf8")).toBe("{}");
    expect(connections("another", env)).toBe("No recorded connections.");
  });

  it("annotates superseded instructions even on page one, keeps independent claims and linked release notices", async () => {
    const { hub, session } = await fixture();
    const a = session();
    await a.call("join", { as: "A" });
    hub.join("B");
    const one = host(hub, "/assign A Menu --files menu.ts --branch feature");
    const two = host(hub, "/assign B Review --files menu.ts --branch qa");
    expect(hub.status()).toContain("Possible overlap: menu.ts");
    const changed = host(hub, `/assign B Take over --replace #${one.id}`);
    expect(await run(a, `/history after ${one.id - 1} 1`)).toContain(`superseded by #${changed.id} ASSIGN · B`);
    expect(await run(a, "/inbox")).toContain("superseded");
    expect(hub.status()).toContain(`#${two.id} B · awaiting acknowledgement`);
    const pin = hub.pin("freeze");
    const hold = host(hub, `/replace #${pin.id} stay frozen --until complete`);
    expect(hub.pins).toEqual([]);
    expect(hub.activeHolds().map(m => m.id)).toEqual([hold.id]);
    const old = hub.pin("housekeeping");
    const n = hub.lastId;
    hub.unpin(old.id);
    expect(hub.lastId).toBe(n);
    await run(a, "/inbox");
    const waiting = run(a, `/wait 3 re #${hold.id}`);
    await delay(50);
    host(hub, `/release #${hold.id} completed`);
    expect(await waiting).toContain("RELEASE");
  });

  it("reconnects a real non-MCP terminal as the same local chat through MCP", async () => {
    const { hub, session, env } = await fixture();
    const child = spawn(join(process.cwd(), "node_modules/.bin/tsx"), ["bin/room.ts", "join", "practice", "--as", "Terminal", "--chat-id", "chat-125"],
      { env, stdio: "pipe", timeout: 12000 });
    let output = "";
    child.stdout.on("data", b => output += b);
    child.stderr.on("data", b => output += b);
    const end = new Promise(resolve => child.once("close", resolve));
    child.stdin.end("/work testing\n/status\n/leave\n");
    expect(await end, output).toBe(0);
    expect(output).toContain("WORK — testing");
    expect(connections("practice", env)).toContain("cli  chat chat-125");
    hub.post("Host", "follow up");
    const mcp = session();
    const result = await mcp.call("join", { as: "MCP", chatId: "chat-125" });
    expect(result).toContain("Resumed practice as MCP");
    expect(result).toContain("follow up");
    expect(result).not.toContain("testing");
    expect(readHostedTranscript("practice", env).some(m => m.text.includes("chat-125"))).toBe(false);
  }, 20000);
});
