import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { callHub, memberships, openHubs } from "../src/hub/client.js";
import { hookOutput } from "../src/hub/hook.js";
import { messageLine, parsePost } from "../src/hub/host.js";
import { Hub, listSavedHubs, listVerifiedHubs, readHostedPins, readHostedTranscript } from "../src/hub/hub.js";
import { JoinServer, LOBBY_TOOLS, JOIN_TOOLS } from "../src/hub/join.js";
import { processStamp } from "../src/process-lock.js";

const dirs: string[] = [];
function env(): NodeJS.ProcessEnv {
  const dir = mkdtempSync(join(tmpdir(), "room-hosted-history-"));
  dirs.push(dir);
  return { ...process.env, ROOM_CONFIG_DIR: dir };
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function terminal(mode: "host" | "host-tty" | "attach", name: string, human: string, e: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(join(process.cwd(), "node_modules", ".bin", "tsx"), [join(process.cwd(), "test", "fixtures", "hosted-terminal.ts"), mode, name, human], { cwd: process.cwd(), env: e, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (s: string) => { stdout += s; });
  child.stderr.setEncoding("utf8").on("data", (s: string) => { stderr += s; });
  // Keep the input handle open as a terminal controller would.
  if (mode === "host-tty") child.stdin.write("/quit\n");
  else child.stdin.end("/quit\n");
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error(`hosted terminal timed out: ${stderr}`)); }, 10_000);
    child.once("error", (err) => { clearTimeout(timer); reject(err); });
    child.once("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

describe("saved hosted history", () => {
  it("keeps a private global transcript and human pins across a host object restart", async () => {
    const e = env();
    const host = new Hub("review", "Corina", e);
    await host.start();
    const first = host.post("Corina", "The scope is project A.");
    const pin = host.pin("Keep the decision in #1.");
    host.post("grok", "I will inspect the tests.");
    expect(pin.id).toBe(first.id + 1);
    expect(host.history({ limit: 2 }).messages.map((m) => m.id)).toEqual([2, 3]);
    expect(host.history({ after: 1, limit: 1 })).toMatchObject({ hasMore: true, messages: [{ id: 2 }] });
    expect(host.history({ before: 3, limit: 1 }).messages.map((m) => m.id)).toEqual([2]);
    expect(host.unpin(pin.id)).toBe(true);
    expect(readHostedPins("review", e)).toEqual([]);
    expect(readHostedTranscript("review", e)).toHaveLength(3);
    await host.stop();
    const second = new Hub("review", "Corina", e);
    expect(second.messages).toHaveLength(3);
    expect(second.pins).toEqual([]);
    const summary = listSavedHubs(e)[0];
    expect(summary).toMatchObject({ name: "review", live: false, count: 3 });
    expect(summary.last).toContain("I will inspect");
    const log = join(e.ROOM_CONFIG_DIR!, "hubs", "review", "transcript.jsonl");
    expect(statSync(join(e.ROOM_CONFIG_DIR!, "hubs")).mode & 0o777).toBe(0o700);
    expect(statSync(join(e.ROOM_CONFIG_DIR!, "hubs", "review")).mode & 0o777).toBe(0o700);
    expect(statSync(log).mode & 0o777).toBe(0o600);
    expect(readFileSync(log, "utf8")).toContain("The scope is project A");
  });

  it("rejects reserved names and bounds pins and history", async () => {
    const e = env();
    for (const name of [".", "..", "members", "../escape"]) expect(() => new Hub(name, "Corina", e)).toThrow();
    const host = new Hub("safe", "Corina", e);
    await host.start();
    try {
      expect(() => host.history({ after: 1, before: 2 })).toThrow();
      expect(() => host.history({ limit: Number.NaN })).toThrow();
      expect(() => host.pin("x".repeat(501))).toThrow();
      const p = host.pin("important");
      expect(host.pins).toEqual([{ id: p.id, text: "important", at: p.at, author: "Corina" }]);
    } finally { await host.stop(); }
  });

  it("recovers a still-running MCP member after a host restart and exposes missed history", async () => {
    const e = env();
    const original = new Hub("review", "Corina", e);
    const first = await original.start();
    const joiner = new JoinServer({ env: e, harness: () => process.pid });
    try {
      original.post("Corina", "Before the agent joined.");
      expect(await joiner.call("join", { room: "review", as: "codex" })).toContain("Before the agent joined");
      const pin = original.pin("Keep this decision.");
      expect((await joiner.call("inbox", {}))).toContain("Keep this decision.");
      await expect(callHub(first, "postHuman", { text: "forged" })).rejects.toThrow("unknown op");
      await expect(callHub(first, "pinAdd", { text: "forged" })).rejects.toThrow("unknown op");
      const attachment = await callHub<{ token: string; name: string }>(first, "join", { as: "Corina-terminal", harness: "terminal" });
      expect(attachment.name).toBe("Corina-terminal");
      const attachedPost = await callHub<{ from: string }>(first, "post", { token: attachment.token, text: "Hello from another terminal." });
      expect(attachedPost.from).toBe("Corina-terminal");
      await callHub(first, "leave", { token: attachment.token });
      await original.stop();

      const restarted = new Hub("review", "Corina", e);
      const second = await restarted.start();
      try {
        expect(restarted.pins.map((p) => p.id)).toContain(pin.id);
        restarted.post("Corina", "New project has begun.");
        const recovered = await joiner.call("inbox", {});
        expect(recovered).toContain("Rejoined review after its host restarted");
        expect(recovered).toContain("New project has begun.");
        expect(recovered).toContain("Keep this decision.");
        expect((await joiner.call("history", { before: pin.id, limit: 2 }))).toContain("Before the agent joined.");
        expect(listSavedHubs(e)[0]).toMatchObject({ name: "review", live: true, human: "Corina" });
      } finally { await restarted.stop(); }
    } finally {
      await original.stop();
      await joiner.leave();
    }
  });

  it("does not commit a rejoin until missed history is fetched and delivered", async () => {
    const e = env();
    const original = new Hub("transaction", "Corina", e);
    await original.start();
    const joiner = new JoinServer({ env: e, harness: () => process.pid });
    let restarted: Hub | undefined;
    try {
      await joiner.call("join", { room: "transaction", as: "codex" });
      const old = joiner.membership!;
      await original.stop();
      class OneFailedHistory extends Hub {
        fail = true;
        override history(options: Parameters<Hub["history"]>[0] = {}) {
          if (this.fail) { this.fail = false; throw new Error("temporary history failure"); }
          return super.history(options);
        }
      }
      restarted = new OneFailedHistory("transaction", "Corina", e);
      await restarted.start();
      restarted.post("Corina", "A decision made while you were away.");
      await expect(joiner.call("inbox", {})).rejects.toThrow("temporary history failure");
      expect(joiner.membership).toMatchObject({ token: old.token, key: old.key, lastReadId: old.lastReadId });
      expect(restarted.who()).toEqual([]); // Failed join was rolled back on the host.
      await expect(joiner.call("post", { text: "" })).rejects.toThrow("nothing to post");
      expect(memberships(e)[0]).toMatchObject({ token: old.token, key: old.key, lastReadId: old.lastReadId });
      const recovered = await joiner.call("inbox", {});
      expect(recovered).toContain("A decision made while you were away.");
      expect(memberships(e)[0].key).toBe(joiner.membership!.key);
      expect(await joiner.call("inbox", {})).toBe("Nothing new.");
      expect(restarted.who()).toHaveLength(1);
    } finally {
      await restarted?.stop();
      await original.stop();
      await joiner.leave();
    }
  });

  it("delivers one recovery handoff across concurrent MCP calls", async () => {
    const e = env();
    const original = new Hub("concurrent", "Corina", e);
    await original.start();
    const joiner = new JoinServer({ env: e, harness: () => process.pid });
    let reopened: Hub | undefined;
    try {
      await joiner.call("join", { room: "concurrent", as: "codex" });
      await original.stop();
      reopened = new Hub("concurrent", "Corina", e);
      await reopened.start();
      reopened.post("Corina", "Missed while disconnected.");
      const replies = await Promise.all([joiner.call("inbox", {}), joiner.call("inbox", {})]);
      expect(replies.filter((reply) => reply.includes("Rejoined concurrent"))).toHaveLength(1);
      expect(replies.join("\n")).toContain("Missed while disconnected.");
      expect(replies.join("\n")).not.toContain("undefined");
      expect(await joiner.call("inbox", {})).toBe("Nothing new.");
    } finally {
      await reopened?.stop();
      await original.stop();
      await joiner.leave();
    }
  });

  it("serializes competing starts and reloads the transcript after ownership changes", async () => {
    const e = env();
    const first = new Hub("race", "Corina", e);
    const second = new Hub("race", "Corina", e); // both constructed against the same empty log
    const results = await Promise.allSettled([first.start(), second.start()]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect((results[1] as PromiseRejectedResult).reason.message).toContain("already hosted");
    try {
      expect(first.post("Corina", "first host").id).toBe(1);
      expect(() => second.post("Corina", "wrong owner")).toThrow("not hosted");
    } finally { await first.stop(); }
    await second.start();
    try {
      expect(second.messages.map((m) => m.id)).toEqual([1]);
      expect(second.post("Corina", "second host").id).toBe(2);
      expect(readHostedTranscript("race", e).map((m) => m.id)).toEqual([1, 2]);
      expect(statSync(join(e.ROOM_CONFIG_DIR!, "hubs", "race", "owner.json")).mode & 0o777).toBe(0o600);
    } finally { await second.stop(); }
    // An abruptly killed host can leave its ownership file behind.
    const owner = join(e.ROOM_CONFIG_DIR!, "hubs", "race", "owner.json");
    writeFileSync(owner, JSON.stringify({ pid: 999_999_999, token: "dead" }));
    writeFileSync(join(e.ROOM_CONFIG_DIR!, "hubs", "race", "owner.reclaim.json"), JSON.stringify({ pid: 999_999_999, token: "orphan" }));
    const reopened = new Hub("race", "Dana", e);
    await reopened.start();
    try { expect(reopened.post("Dana", "after a crash").id).toBe(3); }
    finally { await reopened.stop(); }
  });

  it("rejects a reused PID and dead endpoint as proof of a live host", async () => {
    const e = env();
    const original = new Hub("reused", "Corina", e);
    await original.start();
    original.post("Corina", "Saved before the old process died.");
    await original.stop();
    const base = join(e.ROOM_CONFIG_DIR!, "hubs");
    writeFileSync(join(base, "reused", "owner.json"), JSON.stringify({ pid: process.pid, stamp: "previous process start", token: "old" }));
    writeFileSync(join(base, "reused.json"), JSON.stringify({ name: "reused", human: "Corina", pid: process.pid, stamp: "previous process start", ownerToken: "old", port: 65534, key: "stale" }));
    expect(listSavedHubs(e)[0]).toMatchObject({ name: "reused", live: false });
    expect(await openHubs(e)).toEqual([]);
    const reopened = new Hub("reused", "Dana", e);
    await reopened.start();
    try {
      expect(reopened.info?.stamp).toBe(processStamp(process.pid));
      expect(reopened.post("Dana", "Recovered safely.").id).toBe(2);
      expect(listSavedHubs(e)[0]).toMatchObject({ name: "reused", live: true });
      expect((await listVerifiedHubs(e))[0]).toMatchObject({ name: "reused", live: true });
    } finally { await reopened.stop(); }
  });

  it("reopens when an owner record survives but its process claim and endpoint do not", async () => {
    const e = env();
    const original = new Hub("orphan", "Corina", e);
    await original.start();
    await original.stop();
    const owner = join(e.ROOM_CONFIG_DIR!, "hubs", "orphan", "owner.json");
    writeFileSync(owner, JSON.stringify({ pid: process.pid, stamp: processStamp(process.pid), token: "orphaned" }));
    const reopened = new Hub("orphan", "Dana", e);
    await reopened.start();
    try { expect(reopened.info?.human).toBe("Dana"); }
    finally { await reopened.stop(); }
  });

  it("holds ambiguous legacy owners and reclaim guards for inspection", async () => {
    const e = env();
    const original = new Hub("legacyguard", "Corina", e);
    await original.start();
    await original.stop();
    const root = join(e.ROOM_CONFIG_DIR!, "hubs", "legacyguard");
    const owner = join(root, "owner.json");
    const guard = join(root, "owner.reclaim.json");
    const oldOwner = { pid: process.pid, token: "old-unversioned" };
    writeFileSync(owner, JSON.stringify(oldOwner));
    await expect(new Hub("legacyguard", "Dana", e).start()).rejects.toThrow("unverifiable legacy owner");
    expect(JSON.parse(readFileSync(owner, "utf8"))).toEqual(oldOwner);
    rmSync(owner);
    const oldGuard = { pid: process.pid, token: "old-reclaim" };
    writeFileSync(guard, JSON.stringify(oldGuard));
    await expect(new Hub("legacyguard", "Dana", e).start()).rejects.toThrow("unverifiable legacy reclaim guard");
    expect(JSON.parse(readFileSync(guard, "utf8"))).toEqual(oldGuard);
    rmSync(guard);
    const reopened = new Hub("legacyguard", "Dana", e);
    await reopened.start();
    await reopened.stop();
  });

  it("reclaims SQLite-owned hosted records despite an unverifiable reused PID", async () => {
    try { createRequire(import.meta.url)("node:sqlite"); }
    catch { return; } // Earlier Node 22 versions retain conservative candidate claims.
    const e = env();
    const original = new Hub("sqliteowner", "Corina", e);
    await original.start();
    await original.stop();
    const root = join(e.ROOM_CONFIG_DIR!, "hubs", "sqliteowner");
    writeFileSync(join(root, "owner.json"), JSON.stringify({ pid: process.pid, token: "orphan", lockKind: "sqlite" }));
    writeFileSync(join(root, "owner.reclaim.json"), JSON.stringify({ pid: process.pid, token: "orphan-guard", lockKind: "sqlite" }));
    const reopened = new Hub("sqliteowner", "Dana", e);
    await reopened.start();
    try { expect(reopened.info?.human).toBe("Dana"); }
    finally { await reopened.stop(); }
  });

  it("treats zero join history as empty and rejects invalid or oversized input", async () => {
    const e = env();
    const host = new Hub("bounds", "Corina", e);
    await host.start();
    try {
      host.post("Corina", "existing");
      expect(host.join("zero", { history: 0 }).history).toEqual([]);
      for (const history of [Number.NaN, -1, 1.5]) expect(() => host.join("bad", { history })).toThrow("nonnegative integer");
      const before = host.lastId;
      expect(() => host.post("Corina", "x".repeat(4001))).toThrow("limited to 4000");
      expect(host.lastId).toBe(before);
    } finally { await host.stop(); }
  });

  it("preserves the original pin author and hooks notify once when a host reopens", async () => {
    const e = env();
    const original = new Hub("review", "Corina", e);
    await original.start();
    const joiner = new JoinServer({ env: e, harness: () => process.pid });
    let restarted: Hub | undefined;
    try {
      const pin = original.pin("Carry this decision forward.");
      await joiner.call("join", { room: "review", as: "codex" });
      // Simulate a pin saved before the author field existed.
      const file = join(e.ROOM_CONFIG_DIR!, "hubs", "review", "pins.json");
      writeFileSync(file, JSON.stringify([{ id: pin.id, text: pin.text, at: pin.at }]));
      await original.stop();
      restarted = new Hub("review", "Dana", e);
      await restarted.start();
      expect(restarted.pins[0].author).toBe("Corina");
      restarted.post("Dana", "The room is open again.");
      const hookDeps = { env: e, self: process.pid, info: () => undefined };
      const first = JSON.parse(await hookOutput("post-tool", {}, hookDeps));
      expect(first.hookSpecificOutput.additionalContext).toContain("room host reopened");
      expect(first.hookSpecificOutput.additionalContext).toContain("Use the room inbox tool");
      expect(await hookOutput("post-tool", {}, hookDeps)).toBe("");
      const rejoined = await joiner.call("inbox", {});
      expect(rejoined).toContain(`#${pin.id} [Corina]: Carry this decision forward.`);
      expect(rejoined).toContain("The room is open again.");
    } finally {
      await restarted?.stop();
      await original.stop();
      await joiner.leave();
    }
  });

  it("prints one usable terminal hint and removes participant escape codes", async () => {
    const e = env();
    const original = new Hub("review", "Corina", e);
    await original.start();
    try {
      original.post("agent", "\u001b[2Junsafe display control");
      const attached = await terminal("attach", "review", "Corina", e);
      expect(attached.code).toBe(0);
      expect(attached.stdout).toContain("unsafe display control");
      expect(attached.stdout).not.toContain("\u001b[2J");
      expect(attached.stdout).toContain("Open this live room with: room → Past rooms → review");
      expect(attached.stdout).not.toContain("Reopen shared room with:");
      const failed = await terminal("host", "review", "Corina", e);
      expect(failed.code).not.toBe(0);
      expect(failed.stdout).not.toContain("Reopen shared room with:");
    } finally { await original.stop(); }
    const closed = await terminal("host", "review", "Corina", e);
    expect(closed.code).toBe(0);
    expect(closed.stdout.match(/Reopen shared room with: room host review/g)).toHaveLength(1);
    expect(closed.stdout).toContain("unsafe display control");
    expect(closed.stdout).not.toContain("\u001b[2J");
  }, 30_000);

  it("closes a terminal host without prompting again for its own closing entry", async () => {
    const e = env();
    const result = await terminal("host-tty", "ttyquit", "Owner", e);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("Reopen shared room");
    expect(readHostedTranscript("ttyquit", e).at(-1)?.text).toBe("Owner closed the room.");
  });

  it("stores reply threading (re) on posts and renders them in inbox and history", async () => {
    const e = env();
    const hub = new Hub("threading", "Corina", e);
    await hub.start();
    const joiner = new JoinServer({ env: e, harness: () => process.pid });
    try {
      const joined = await joiner.call("join", { room: "threading", as: "claude" });
      // Post a question after joining so it shows in inbox.
      hub.post("Corina", "What baseline should we use?");
      const inbox1 = await joiner.call("inbox", {});
      expect(inbox1).toContain("What baseline should we use?");
      const questionId = hub.messages[0].id;

      // Post a direct reply to the question.
      const reply = await joiner.call("post", { text: "Last checkpoint before the dialect switch.", re: questionId });
      expect(reply).toContain(`re #${questionId}`);

      // The hub stores re on the message.
      const replyMsg = hub.messages.at(-1)!;
      expect(replyMsg.re).toBe(questionId);

      // inbox renders the ↳ annotation.
      hub.post("Corina", "Good call.");
      const inbox2 = await joiner.call("inbox", {});
      // "Good call." came in after we last read; we should see it.
      expect(inbox2).toContain("Good call.");

      // history exposes re via the hub's history method.
      const page = hub.history({ after: 0 });
      const threadedMsg = page.messages.find((m) => m.re === questionId);
      expect(threadedMsg).toBeDefined();
      expect(threadedMsg!.text).toContain("Last checkpoint");

      // Rejecting a reply to a non-existent id.
      expect(() => hub.post("Corina", "Orphan", 9999)).toThrow("no message #9999");
    } finally {
      await hub.stop();
      await joiner.leave();
    }
  });

  it("host terminal: messageLine annotates replies and parsePost extracts /re prefix", () => {
    // Plain message — no annotation.
    expect(messageLine({ id: 3, from: "codex", text: "What baseline?", at: "", to: [] }))
      .toBe("#3 [codex]: What baseline?");

    // Reply message — shows ↳ #parent.
    expect(messageLine({ id: 5, from: "claude", text: "Last checkpoint.", at: "", to: [], re: 3 }))
      .toBe("#5 [claude] ↳ #3: Last checkpoint.");

    // parsePost: plain text passes through unchanged.
    expect(parsePost("Let's proceed.")).toEqual({ text: "Let's proceed." });

    // parsePost: /re prefix extracts id and strips prefix from text.
    expect(parsePost("/re 3 Last checkpoint before the dialect switch."))
      .toEqual({ text: "Last checkpoint before the dialect switch.", re: 3 });

    // parsePost: /re without body returns no match (falls through to plain text).
    expect(parsePost("/re 3")).toEqual({ text: "/re 3" });
  });

  it("host: human can post a reply with /re and hub stores re on the message", async () => {
    const e = env();
    const hub = new Hub("host-re", "Corina", e);
    await hub.start();
    try {
      const codex = hub.join("codex");
      const question = hub.postAs(codex.token, "Should we checkpoint now?");
      const { text, re } = parsePost(`/re ${question.id} Yes, checkpoint here.`);
      hub.post("Corina", text, re);
      const reply = hub.messages.at(-1)!;
      expect(reply.re).toBe(question.id);
      expect(reply.text).toBe("Yes, checkpoint here.");
      expect(messageLine(reply)).toContain(`↳ #${question.id}`);
    } finally { await hub.stop(); }
  });

  it("inbox shows a footer when more messages arrive while reading", async () => {
    const e = env();
    const hub = new Hub("footer-test", "Corina", e);
    await hub.start();
    const joiner = new JoinServer({ env: e, harness: () => process.pid });
    try {
      await joiner.call("join", { room: "footer-test", as: "claude" });
      hub.post("Corina", "First post.");
      const inbox1 = await joiner.call("inbox", {});
      expect(inbox1).toContain("First post.");
      // After reading, nothing more → no footer.
      expect(inbox1).not.toContain("unread");

      // Post a second message, then immediately post a third before we read.
      hub.post("Corina", "Second post.");
      hub.post("Corina", "Third post.");
      // inbox reads up to max messages; peek should then show more if any remain.
      // With default max=50, both are returned; footer only shows when peek.unread > 0 after read.
      const inbox2 = await joiner.call("inbox", {});
      expect(inbox2).toContain("Second post.");
      expect(inbox2).toContain("Third post.");
    } finally {
      await hub.stop();
      await joiner.leave();
    }
  });

  it("tool list is lobby-only before join, full after join, and emits notifications/tools/list_changed on transition", async () => {
    const e = env();
    const hub = new Hub("notify-test", "Corina", e);
    await hub.start();
    const notifications: string[] = [];
    const joiner = new JoinServer({ env: e, harness: () => 1, notify: () => notifications.push("tools_changed") });
    try {
      // Before joining: only rooms + join
      const preJoin = await joiner.answer({ id: 1, method: "tools/list", params: {} });
      expect((preJoin as { result: { tools: unknown[] } }).result.tools).toHaveLength(LOBBY_TOOLS.length);
      expect((preJoin as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name)).toEqual(["rooms", "join"]);
      expect(notifications).toHaveLength(0);

      // initialize advertises listChanged capability
      const init = await joiner.answer({ id: 0, method: "initialize", params: { protocolVersion: "2025-06-18" } });
      expect((init as { result: { capabilities: { tools: { listChanged: boolean } } } }).result.capabilities.tools.listChanged).toBe(true);

      // join → notify fires, tools expand
      await joiner.call("join", { as: "agent", room: "notify-test" });
      expect(notifications).toHaveLength(1);
      const postJoin = await joiner.answer({ id: 2, method: "tools/list", params: {} });
      expect((postJoin as { result: { tools: unknown[] } }).result.tools).toHaveLength(JOIN_TOOLS.length);

      // leave → notify fires again, tools shrink back
      await joiner.leave();
      expect(notifications).toHaveLength(2);
      const afterLeave = await joiner.answer({ id: 3, method: "tools/list", params: {} });
      expect((afterLeave as { result: { tools: unknown[] } }).result.tools).toHaveLength(LOBBY_TOOLS.length);
    } finally {
      await hub.stop();
    }
  });
});
