/** Terminal adapter for the same hosted session used by room mcp. */
import { createInterface } from "node:readline";
import { parsePost } from "@kaiser-factorial/room-protocol";
import { sanitizeForTerminal } from "../ui/terminal.js";
import { JoinServer } from "./join.js";

const help = "Type a message or /re ID TEXT. /inbox · /wait [seconds] · /history [before|after ID] [limit] · /who · /pins · /rooms · /leave";

export function historyArgs(line: string): { before?: number; after?: number; limit?: number } {
  const m = /^\/history(?:\s+(before|after)\s+(\d+))?(?:\s+(\d+))?$/.exec(line);
  if (!m) throw new Error("Use /history [before|after ID] [limit]");
  return { ...(m[1] ? { [m[1]]: Number(m[2]) } : {}), ...(m[3] ? { limit: Number(m[3]) } : {}) };
}

export function participantCommand(line: string): [string, Record<string, unknown>] {
  if (line === "/pins" || line === "/pin list") return ["pins", {}];
  if (["/who", "/inbox", "/rooms"].includes(line)) return [line.slice(1), {}];
  if (line.startsWith("/history")) return ["history", historyArgs(line)];
  const wait = /^\/wait(?:\s+(\d+))?$/.exec(line);
  if (wait) return ["wait", wait[1] ? { seconds: Number(wait[1]) } : {}];
  if (line.startsWith("/post ")) return ["post", { text: line.slice(6) }];
  const post = parsePost(line);
  if (line.startsWith("/") && post.re === undefined) throw new Error(help + ". Use /post TEXT for literal slash commands.");
  return ["post", post];
}

export async function runParticipant(room: string | undefined, as: string): Promise<void> {
  const session = new JoinServer({ harness: () => process.pid });
  const print = (text: string) => console.log(sanitizeForTerminal(text));
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "> " });
  // Subscribe before joining so piped commands survive the asynchronous handshake.
  const input = rl[Symbol.asyncIterator]();
  const stop = () => { rl.close(); void session.leave().catch(() => undefined); };
  process.once("SIGTERM", stop);
  rl.once("SIGINT", stop);
  try {
    print(await session.call("join", { room, as }));
    print(help);
    for (;;) {
      if (process.stdin.isTTY) rl.prompt();
      const { done, value } = await input.next();
      if (done) break;
      const line = value.trim();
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
