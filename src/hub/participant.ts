/** Terminal adapter for the same hosted session used by room mcp. */
import { createInterface } from "node:readline";
import { highlightDraft } from "./draft.js";
import { parsePost, replyId } from "@kaiser-factorial/room-protocol";
import { sanitizeForTerminal } from "../ui/terminal.js";
import { TerminalNames } from "../ui/names.js";
import { JoinServer } from "./join.js";
import { CompanionRelay } from "./companion-relay.js";
import { companionProfile } from "./companion.js";
import { savedCliChat } from "./client.js";

export const coordinationHelp = [
  "/status · /work TEXT · /assign NAME TEXT [--rev REV] [--reviewers A,B] [--branch B] [--files a,b] [--replace ID]",
  "/ack ID [TEXT] · /result ID TEXT [--rev REV] [--ref ID] [--evidence REF] · /cancel ID REASON",
].join("\n");

const help = [
  "Type a message or /re #ID TEXT. Use /post TEXT for literal slash commands.",
  "/inbox · /preview · /wait [seconds] [addressed|re #ID] · /who · /pins · /rooms · /capabilities · /leave",
  "/history [before|after #ID] [limit] · /thread #ID [before|after #ID] [limit]",
  "[waiting] means an active request. An idle chat may need a manual wake. After reconnect, finish /inbox, then /send or /cancel any held draft.",
  coordinationHelp,
].join("\n");

export function historyArgs(line: string): { before?: number; after?: number; limit?: number; thread?: number } {
  const m = /^\/(?:history|thread\s+#?([1-9]\d*))(?:\s+(before|after)\s+#?(\d+))?(?:\s+(\d+))?$/.exec(line);
  if (!m || [m[1], m[3], m[4]].some(v => v && !Number.isSafeInteger(+v)) || m[4] === "0")
    throw new Error("Use /history [before|after ID] [limit] or /thread ID [before|after ID] [limit]");
  return { ...(m[1] ? { thread: +m[1] } : {}), ...(m[2] ? { [m[2]]: +m[3] } : {}), ...(m[4] ? { limit: +m[4] } : {}) };
}

function id(s: string): number {
  if (!/^#?[1-9]\d*$/.test(s)) throw new Error("Expected a message ID like #42");
  return replyId(Number(s.replace(/^#/, "")));
}

export function coordinationArgs(line: string): Record<string, unknown> | undefined {
  const command = /^\/(assign|ack|work|result|cancel|hold|replace|release)(?:\s+([\s\S]*))?$/.exec(line);
  if (!command) return;
  const kind = command[1];
  const [head, ...options] = (command[2] ?? "").split(/\s+--/);
  const args: Record<string, unknown> = { kind };
  const first = /^(\S+)(?:\s+([\s\S]*))?$/.exec(head);
  if (kind === "hold" || kind === "work") args.text = head;
  else {
    if (kind === "assign") args.owner = first?.[1];
    else args.id = id(first?.[1] ?? "");
    args.text = first?.[2] ?? "";
  }
  for (const option of options) {
    const match = /^(\w+)\s+(.+)$/.exec(option);
    if (!match) throw new Error(`Invalid option --${option}`);
    const [, key, value] = match;
    if (key === "rev" && ["assign", "work", "result"].includes(kind)) args.revision = value;
    else if (key === "until" && ["hold", "replace"].includes(kind)) args.condition = value;
    else if (key === "replace" && kind === "assign") args.id = id(value);
    else if (key === "ref" && kind === "result") args.ref = id(value);
    else if ((key === "evidence" && kind === "result") || (key === "branch" && kind === "assign")) args[key] = value;
    else if (["build", "audience", "scope", "transfer"].includes(key) && ["assign", "work", "result"].includes(kind)) args[key] = value;
    else if (["files", "reviewers"].includes(key) && kind === "assign") args[key] = value.split(",").map(s => s.trim());
    else throw new Error(`Unknown option --${key} for /${kind}`);
  }
  return args;
}

export function participantCommand(line: string): [string, Record<string, unknown>] {
  if (line === "/pins" || line === "/pin list") return ["pins", {}];
  if (["/who", "/inbox", "/preview", "/status", "/send", "/cancel", "/rooms", "/capabilities"].includes(line)) return [line.slice(1), {}];
  if (line.startsWith("/history") || line.startsWith("/thread")) return ["history", historyArgs(line)];
  const wait = /^\/wait(?:\s+(\d+))?(?:\s+(addressed|re\s+(#?\d+)))?$/.exec(line);
  if (wait) return ["wait", { ...(wait[1] ? { seconds: +wait[1] } : {}), ...(wait[3] ? { re: id(wait[3]) } : wait[2] ? { addressed: true } : {}) }];
  if (line.startsWith("/post ")) return ["post", { text: line.slice(6) }];
  const action = coordinationArgs(line);
  if (action) return ["coordinate", action];
  const post = parsePost(line);
  if (line.startsWith("/") && post.re === undefined) throw new Error(help);
  return ["post", post];
}

export async function runParticipant(room: string | undefined, as: string, options: {
  chatId?: string; role?: string; seat?: string; takeover?: boolean; history?: number;
  harness?: string; wake?: string; wakeFrom?: string; companionProfile?: string;
} = {}): Promise<void> {
  const env = { ...process.env };
  if (options.companionProfile !== undefined) {
    const key = options.companionProfile;
    if (!room || !/^[0-9a-f]{64}$/.test(key) || options.chatId || options.seat || options.takeover || options.wake)
      throw new Error("A companion profile needs a room and cannot override a seat, chat ID, takeover or wake option");
    for (const k of ["ROOM_SEAT", "ROOM_CHAT_ID", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"]) delete env[k];
    const saved = savedCliChat(room, id => companionProfile(room, id) === key, env);
    options = saved ? { ...options, chatId: saved } : { ...options, seat: "win-" + key };
  }
  const session = new JoinServer({ env, transport: "cli", harness: () => process.pid });
  const names = new TerminalNames();
  names.add(as);
  const print = (text: string) => console.log(names.display(text));
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "> " });
  highlightDraft(rl, names);
  const relay = !process.stdin.isTTY && !process.stdout.isTTY
    ? new CompanionRelay(line => process.stdout.write(line)) : undefined;
  // Delivery receipts must not queue behind an unrelated foreground /wait.
  if (relay) rl.on("line", line => {
    if (line.startsWith("/receipt-v1 ")) relay.receive(line);
  });
  // Subscribe before joining so piped commands survive the asynchronous handshake.
  const input = rl[Symbol.asyncIterator]();
  const stop = () => { rl.close(); void session.leave().catch(() => undefined); };
  process.once("SIGTERM", stop);
  rl.once("SIGINT", stop);
  try {
    print(await session.call("join", { ...options, room, as }));
    print(help);
    if (relay) print("Room companion v1 available.");
    for (;;) {
      if (process.stdin.isTTY) rl.prompt();
      const { done, value } = await input.next();
      if (done) break;
      const line = value.trim();
      if (relay && line.startsWith("/companion-v1 ")) {
        await relay.attach(session, line);
        continue;
      }
      if (relay && line.startsWith("/receipt-v1 ")) continue;
      if (["/leave", "/quit", "/exit"].includes(line)) break;
      if (!line) continue;
      if (line === "/help") { print(help); continue; }
      try {
        print(await session.call(...participantCommand(line)));
      } catch (err) {
        print((err as Error).message);
        if (!process.stdin.isTTY) process.exitCode = 1;
      }
    }
  } catch (err) {
    throw new Error(sanitizeForTerminal((err as Error).message));
  } finally {
    process.off("SIGTERM", stop);
    rl.close();
    if (session.membership) print(await session.call("leave", {}));
  }
}
