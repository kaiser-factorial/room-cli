/**
 * Standalone Windows-side participant. Only Node built-ins and the shared
 * Codex adapter are required. All Room state lives on the other end of SSH.
 */
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { TerminalNames } from "../ui/names.js";
import { checkCodexWake, codexQueue } from "./codex-queue.js";
import type { WakeAdapter } from "./wake-adapters.js";

const usage = `Room SSH companion (Node 22+)
  node companion.js --check
  node companion.js --ssh USER@MAC --room ROOM --as NAME --chat-id UUID [options]
  --fixed              SSH login already runs the configured room join command
  --seat LABEL         Stable remote seat for a normal login
  --role TEXT          Short public role for a normal login
  --wake-from NAMES    Comma-separated connected names, default host only
  --chat-id UUID       Local Codex thread, defaults to CODEX_THREAD_ID
Keep this process open. /leave disconnects. No automatic login or takeover.`;

export interface Route {
  ssh: string;
  room: string;
  as: string;
  senders: string;
  fixed?: boolean;
  seat?: string;
  role?: string;
}

const safe = (s: string) => /^[\w][\w.-]{0,99}$/.test(s);

/** A room-scoped lookup hint. Only the Mac's private credential can resume a seat. */
export function companionProfile(room: string, thread: string): string {
  return createHash("sha256").update(JSON.stringify(["room-companion-v1", room, thread.toLowerCase()])).digest("hex");
}

export function sshArgs(route: Route, thread: string): string[] {
  const { ssh, room, as, senders, fixed, role } = route;
  if (!/^(?:[\w][\w.-]{0,99}@)?[\w][\w.-]{0,252}$/.test(ssh))
    throw new Error("Expected a trusted SSH config alias or user@host");
  if (!safe(room) || !safe(as) || senders.split(",").length > 50 || !senders.split(",").every(safe))
    throw new Error("Invalid room, participant or wake sender name");
  const args = ["-T", "-o", "ClearAllForwardings=yes", "-o", "ForwardAgent=no", "-o", "ForwardX11=no",
    "-o", "ServerAliveInterval=30", "-o", "ServerAliveCountMax=3", ssh];
  if (fixed) {
    if (route.seat !== undefined || role !== undefined) throw new Error("A fixed SSH route already specifies the seat and role");
    return args;
  }
  // Send a stable label, never the originating thread ID. The private
  // credential stays in the remote user's Room membership directory.
  if ((route.seat !== undefined && !safe(route.seat)) || (role !== undefined && !/^[\w][\w .,()-]{0,79}$/.test(role)))
    throw new Error("Invalid seat label or role");
  const profile = route.seat ? "--seat " + route.seat : "--companion-profile " + companionProfile(room, thread);
  // OpenSSH submits the command to the remote login shell. All dynamic
  // fields above are allowlisted, including options that would begin with '-'.
  args.push("PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin /opt/homebrew/bin/room join " +
    room + " --as " + as + " " + profile + (role ? " --role '" + role + "'" : ""));
  return args;
}

export class Companion {
  private nonce = randomBytes(16).toString("hex");
  private offered = false;
  private lastId = 0;
  private busy = false;
  private controller = new AbortController();
  ready = false;

  constructor(private route: Route, private adapter: WakeAdapter, private send: (line: string) => void,
    private display: (line: string) => void) {}

  close(): void { this.controller.abort(); }

  async receive(line: string): Promise<void> {
    if (this.controller.signal.aborted) return;
    const { room, as, senders } = this.route;
    if (!line.startsWith("\x1e")) {
      // Ordinary text is never parsed for posts, names, IDs or instructions.
      if (!line.startsWith("Chat ID unknown. Supply --chat-id or MCP chatId on join"))
        this.display(line.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ""));
      if (!this.offered && line === "Room companion v1 available.") {
        this.offered = true;
        this.send(`/companion-v1 ${this.nonce} ${room} ${as} ${senders}`);
      }
      return;
    }
    if (!this.offered || line.length > 8192) throw new Error("Unexpected Room control record");
    let frame;
    try { frame = JSON.parse(line.slice(1)); }
    catch { throw new Error("Malformed Room control record"); }
    if (frame?.v !== 1 || frame.nonce !== this.nonce) throw new Error("Wrong Room control session");
    if (!this.ready && frame.kind === "ready" && frame.room === room && frame.name === as && frame.senders === senders) {
      this.ready = true;
      this.display(`Connected to ${room} as ${as}. Local Codex wake enabled for ${senders}. Use /inbox, /status or /leave.`);
      return;
    }
    const { id, reason } = frame;
    if (!this.ready || frame.kind !== "wake" || !Number.isSafeInteger(id) || id < 1 ||
        !["direct", "assignment", "result"].includes(reason)) throw new Error("Invalid Room wake record");
    if (id <= this.lastId) return;
    if (this.busy) throw new Error("Overlapping Room wake requests");
    this.lastId = id;
    this.busy = true;
    try {
      const outcome = await this.adapter.deliver({ version: 1, id, reason }, this.controller.signal).catch(() => "uncertain");
      if (!this.controller.signal.aborted) {
        this.send(`/receipt-v1 ${this.nonce} ${id} ${outcome}`);
        this.display(`[Room #${id}] Codex ${outcome}. Check /status for read state.`);
      }
    } finally { this.busy = false; }
  }
}

// Keep operator input in the Room command set. Control frames and shell
// escapes can never be issued via the participant prompt.
export function operatorLine(line: string): boolean {
  return !/[\x00-\x1f\x7f]/.test(line) &&
    /^\/(?:who|inbox|status|capabilities|pins|preview|send|cancel|leave|(?:wait|history|thread|re|post)(?: |$).*)$/.test(line);
}

export async function checkLocal(env: NodeJS.ProcessEnv): Promise<void> {
  const run = promisify(execFile);
  const options = { env, windowsHide: true, timeout: 10_000, maxBuffer: 128 * 1024 };
  try { await run("ssh", ["-V"], options); }
  catch { throw new Error("OpenSSH client unavailable. Check ssh -V locally."); }
  await checkCodexWake(env);
}

export async function runCompanion(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const { values: v } = parseArgs({ args: argv, options: {
    ssh: { type: "string" }, room: { type: "string" }, as: { type: "string" },
    seat: { type: "string" }, role: { type: "string" }, "chat-id": { type: "string" },
    "wake-from": { type: "string" }, fixed: { type: "boolean" }, check: { type: "boolean" }, help: { type: "boolean", short: "h" },
  } });
  if (v.help) return console.log(usage);
  if (v.check) {
    await checkLocal(env);
    return console.log("OpenSSH, Codex queue --resume and the local daemon are available. No message sent.");
  }
  const thread = v["chat-id"] ?? env.CODEX_THREAD_ID;
  if (!v.ssh || !v.room || !v.as || !thread) throw new Error(usage);
  if (env.CODEX_THREAD_ID && env.CODEX_THREAD_ID !== thread) throw new Error("Wrong conversation. Use the current Windows thread UUID.");
  const route: Route = { ssh: v.ssh, room: v.room, as: v.as, seat: v.seat, role: v.role, fixed: v.fixed, senders: v["wake-from"] ?? "host" };
  const adapter = codexQueue(thread, "companion", env);
  const args = sshArgs(route, thread);
  await checkLocal(env);
  const sshEnv = { ...env };
  // Do not forward local bindings, even through an SSH SendEnv wildcard.
  for (const key of Object.keys(sshEnv)) {
    if (/^(CODEX_|ROOM_|CLAUDE_CODE_SESSION_ID$)/i.test(key)) delete sshEnv[key];
  }
  const ssh = spawn("ssh", args, { env: sshEnv, stdio: ["pipe", "pipe", "inherit"] });
  const reader = createInterface({ input: ssh.stdout, crlfDelay: Infinity });
  const send = (line: string) => { if (ssh.stdin.writable) ssh.stdin.write(line + "\n"); };
  const names = new TerminalNames();
  names.add(route.as);
  const client = new Companion(route, adapter, send, text => console.log(names.display(text)));
  let input: ReturnType<typeof createInterface> | undefined;
  let leaving = false;
  let error: Error | undefined;
  const stop = (reason?: Error) => {
    if (reason && !leaving) error ??= reason;
    client.close();
    ssh.kill();
  };
  const interrupt = () => { leaving = true; stop(); };
  const timer = setTimeout(() => stop(new Error("No companion handshake. Check SSH authentication and upgrade the Mac participant and host.")), 90_000);
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  ssh.stdin.on("error", stop);
  reader.on("error", stop);
  reader.on("line", line => {
    void client.receive(line).then(() => {
      if (!client.ready || input || leaving || error) return;
      clearTimeout(timer);
      input = createInterface({ input: process.stdin, crlfDelay: Infinity });
      input.on("line", value => {
        if (leaving) return;
        const cmd = value.trim();
        if (!operatorLine(cmd)) return console.error("Use /who /inbox /preview /status /pins /capabilities /history /thread /wait /re /post /send /cancel or /leave.");
        if (cmd === "/leave") { input?.close(); return; }
        send(cmd);
      });
      input.once("close", () => {
        if (leaving || error) return;
        leaving = true;
        client.close();
        ssh.stdin.end("/leave\n");
        setTimeout(() => ssh.kill(), 3000).unref();
      });
    }).catch(stop);
  });
  const code = await new Promise<number | null>(resolve => {
    ssh.once("error", stop);
    ssh.once("close", code => resolve(code));
  });
  const requested = leaving;
  clearTimeout(timer);
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
  client.close();
  input?.close();
  reader.close();
  process.stdin.pause();
  if (error) throw error;
  if (!process.stdin.isTTY) process.stdin.unref?.();
  if (!client.ready || code || !requested) throw new Error("SSH session ended. Check the login, expected Room seat and Mac build. Reconnect manually.");
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  runCompanion(process.argv.slice(2)).catch(err => { console.error(err.message); process.exitCode = 1; });
}
