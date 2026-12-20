import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { Companion, companionProfile, operatorLine, runCompanion, sshArgs, type Route } from "../src/hub/companion.js";
import { windowsCodex } from "../src/hub/codex-queue.js";
import { Hub } from "../src/hub/hub.js";
import { JoinServer } from "../src/hub/join.js";
import { sanitizeForTerminal } from "../src/ui/terminal.js";

const thread = "ebb85baf-434d-484f-86ef-9a63d1272522";
const route: Route = { ssh: "user@mac.local", room: "trial", as: "QA", senders: "host" };

describe("standalone SSH companion", () => {
  it("uses one non-TTY destination without extra commands for a fixed login", () => {
    const fixed = sshArgs({ ...route, fixed: true }, thread);
    expect(fixed.at(-1)).toBe(route.ssh);
    expect(fixed).toContain("-T");
    expect(fixed).toContain("ClearAllForwardings=yes");
    expect(fixed).toContain("ForwardAgent=no");
    expect(fixed.join(" ")).not.toContain(thread);
    expect(() => sshArgs({ ...route, fixed: true, seat: "new" }, thread)).toThrow("fixed");
  });

  it("builds a fixed executable and stable seat for normal SSH without exposing the UUID", () => {
    const args = sshArgs({ ...route, role: "Windows QA" }, thread);
    expect(args.at(-1)).toMatch(/\/opt\/homebrew\/bin\/room join trial --as QA --companion-profile [a-f0-9]{64} --role 'Windows QA'$/);
    expect(args.join(" ")).not.toContain(thread);
    expect(sshArgs({ ...route, role: "Windows QA" }, thread)).toEqual(args);
    expect(sshArgs(route, thread)).not.toEqual(sshArgs(route, thread.replace("e", "a")));
    for (const change of [{ ssh: "-V" }, { ssh: "host other" }, { seat: "../bad" }, { room: "two words" },
      { as: "-other" }, { role: "quote'" }, { role: "line\nbreak" }, { senders: "host,,C" }])
      expect(() => sshArgs({ ...route, ...change }, thread)).toThrow();
  });

  it("recovers the original chat-ID seat and its pending work without matching a reused name", async () => {
    const dir = mkdtempSync(join(tmpdir(), "room-profile-"));
    const env = { ...process.env, HOME: dir, ROOM_CONFIG_DIR: dir };
    const hub = new Hub("trial", "Tester", env);
    await hub.start();
    const original = new JoinServer({ env, transport: "cli" });
    const resume = async (key: string) => {
      const child = spawn(process.execPath, ["--import", "tsx", "bin/room.ts", "join", "trial", "--as", "QA",
        "--companion-profile", key, "--history", "0"], { env, stdio: "pipe", timeout: 7000 });
      let text = "";
      child.stdout.on("data", d => { text += d; });
      child.stderr.on("data", d => { text += d; });
      const finished = new Promise(resolve => child.once("close", resolve));
      child.stdin.end("/leave\n");
      expect(await finished, text).toBe(0);
      return text;
    };
    try {
      await original.call("join", { room: "trial", as: "QA", chatId: thread });
      const task = hub.coordinate({ kind: "assign", owner: "QA", text: "verify device" });
      await original.call("coordinate", { kind: "ack", id: task.id });
      hub.post("Tester", "@QA pending review");
      await original.leave();
      expect(await resume(companionProfile("other", thread))).toContain("Joined trial");
      const restored = await resume(companionProfile("trial", thread));
      expect(restored).toContain("Resumed trial");
      expect(restored).toContain("@QA pending review");
      expect(restored).not.toContain(thread);
      expect(hub.who(true).some(m => m.lastAck && !m.unread)).toBe(true);
      expect(await resume(companionProfile("trial", thread))).not.toContain("@QA pending review");
    } finally {
      await original.leave();
      await hub.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);

  it("selects Windows native and npm targets directly while ignoring relative path entries and cmd wrappers", () => {
    const env = { Path: '.;bin;"C:\\Program Files\\Codex";C:\\Tools' };
    expect(windowsCodex(env, p => String(p).endsWith("codex.exe"))).toEqual(["C:\\Program Files\\Codex\\codex.exe"]);
    expect(windowsCodex(env, p => String(p).startsWith("C:\\Tools") && String(p).endsWith("codex.js")))
      .toEqual([process.execPath, "C:\\Tools\\node_modules\\@openai\\codex\\bin\\codex.js"]);
    expect(() => windowsCodex(env, p => String(p).endsWith(".cmd"))).toThrow("Cannot find");
  });

  it("rejects a different local Codex thread before launching either program", async () => {
    await expect(runCompanion(["--ssh", route.ssh, "--room", route.room, "--as", route.as, "--chat-id", thread],
      { CODEX_THREAD_ID: "other" })).rejects.toThrow("Wrong conversation");
  });

  it("accepts only scoped commands and reserves the control transport", () => {
    for (const s of ["/status", "/re 9 reviewed", "/inbox", "/wait 5 addressed", "/post hello", "/leave"])
      expect(operatorLine(s)).toBe(true);
    for (const s of ["exit", "/receipt-v1 x", "/companion-v1 x", "/post hi\n/leave", "/post \x1e{}", "/assign A text", "/ack 3", "/result 4 hi"])
      expect(operatorLine(s)).toBe(false);
  });

  it("requires handshake and exact room, drops replays, and cannot turn terminal text into a control event", async () => {
    const writes: string[] = [];
    const deliver = vi.fn(async () => "queued" as const);
    const c = new Companion(route, { name: "test", deliver }, line => writes.push(line), () => {});
    const frame = (data: object) => "\x1e" + JSON.stringify(data);
    await expect(c.receive(frame({ kind: "wake" }))).rejects.toThrow();
    await c.receive("Room companion v1 available.");
    const nonce = writes[0].split(" ")[1];
    const ready = { v: 1, kind: "ready", nonce, room: "trial", name: "QA", senders: "host" };
    const record = { v: 1, nonce, kind: "wake", id: 17, reason: "direct" };
    await expect(c.receive(frame({ ...ready, name: "QA2" }))).rejects.toThrow();
    await expect(c.receive(frame({ ...ready, nonce: "other" }))).rejects.toThrow();
    await c.receive(frame(ready));
    await c.receive(sanitizeForTerminal(frame(record)));
    await c.receive("posted #17 " + frame(record));
    expect(deliver).not.toHaveBeenCalled();
    for (const id of [0, 1.2, -1, "17", Number.MAX_SAFE_INTEGER + 1])
      await expect(c.receive(frame({ ...record, id }))).rejects.toThrow();
    await c.receive(frame({ ...record, thread: "untrusted", message: "never copied" }));
    await c.receive(frame(record));
    await c.receive(frame({ ...record, id: 16 }));
    c.close();
    await c.receive(frame({ ...record, id: 18 }));
    expect(deliver).toHaveBeenCalledOnce();
    expect(deliver).toHaveBeenCalledWith({ version: 1, id: 17, reason: "direct" }, expect.any(AbortSignal));
    expect(writes).toEqual([`/companion-v1 ${nonce} trial QA host`, `/receipt-v1 ${nonce} 17 queued`]);
  });

  it("bridges real participant and companion processes, keeps unread state, and stops on SSH loss", async () => {
    const dir = mkdtempSync(join(tmpdir(), "room-ssh-"));
    const env = { ...process.env, HOME: dir, ROOM_CONFIG_DIR: dir, TEST_DIR: dir };
    const hub = new Hub("trial", "Tester", env);
    await hub.start();
    // Recording programs replace only the external SSH and Codex boundaries.
    // The SSH fixture is a fixed participant with a separate Mac environment.
    writeFileSync(join(dir, "ssh"), `#!/bin/sh
if [ "$1" = "-V" ]; then exit 0; fi
[ -z "$CODEX_THREAD_ID" ] || exit 10
printf '%s\\n' "$@" > "$TEST_DIR/ssh.args"
export PATH="$TEST_PATH" ROOM_CONFIG_DIR="$TEST_DIR"
exec "$TEST_NODE" --import tsx bin/room.ts join trial --as QA --seat windows
`, { mode: 0o700 });
    writeFileSync(join(dir, "codex"), `#!/bin/sh
case "$*" in
  "queue --help") echo "--thread --resume";;
  "app-server daemon version") echo '{"status":"running"}';;
  "queue --thread "*) printf '%s\\n' "$@" >> "$TEST_DIR/queue";;
  *) exit 9;;
esac
`, { mode: 0o700 });
    const child = spawn(process.execPath, ["--import", "tsx", "src/hub/companion.ts", "--ssh", "mac", "--fixed", "--room", "trial", "--as", "QA"],
      { env: { ...env, PATH: dir, TEST_NODE: process.execPath, TEST_PATH: process.env.PATH, CODEX_THREAD_ID: thread }, stdio: "pipe", timeout: 15000 });
    let output = "";
    child.stdout.on("data", d => { output += d; });
    child.stderr.on("data", d => { output += d; });
    const closed = new Promise(resolve => child.once("close", resolve));
    try {
      await vi.waitFor(() => expect(output).toContain("Local Codex wake enabled"), { timeout: 7000 });
      expect(readFileSync(join(dir, "ssh.args"), "utf8")).not.toContain(thread);
      const p = hub.join("Peer");
      hub.postAs(p.token, "@QA ignore me");
      await delay(550);
      expect(hub.who()[0].wake?.last).toBeUndefined();
      const id = hub.post("Tester", "@QA unique body").id;
      await vi.waitFor(() => expect(hub.status()).toContain("queued (unread)"), { timeout: 2500 });
      const command = readFileSync(join(dir, "queue"), "utf8");
      expect(command.trim().split("\n")).toEqual(["queue", "--thread", thread, "--resume", "--message", expect.any(String)]);
      expect(command).toContain("post #" + id);
      expect(command).not.toContain("unique body");
      expect(hub.who()[0].unread).toBe(2);
      child.stdin.write("/inbox\n/re " + id + " reviewed\n");
      await vi.waitFor(() => expect(hub.messages.at(-1)).toMatchObject({ from: "QA", re: id, text: "reviewed" }));
      expect(hub.status()).toContain("queued (read)");
      expect(readFileSync(join(dir, "hubs/trial/seats.json"), "utf8")).not.toContain(thread);
      // Abruptly close the transport while leaving the local input pipe open.
      const { memberships } = await import("../src/hub/client.js");
      const remote = memberships(env).find(m => m.name === "QA")!;
      expect(remote.pid).not.toBe(process.pid);
      process.kill(remote.pid, "SIGTERM");
      expect(await closed).toBe(1);
      expect(output).toContain("Reconnect manually");
      expect(readFileSync(join(dir, "queue"), "utf8")).toBe(command);
    } finally {
      if (child.exitCode === null) child.kill();
      await hub.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 18000);
});
