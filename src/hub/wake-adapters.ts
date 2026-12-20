import { codexQueue, notice } from "./codex-queue.js";
export { codexQueue } from "./codex-queue.js";
import { setTimeout as delay } from "node:timers/promises";
import type { WakeEvent, WakeOutcome, WakeRegistration } from "@kaiser-factorial/room-protocol";
import { callHub, RetiredConnection, type Connection, type Membership } from "./client.js";

/** The destination belongs to the local adapter. Never accept executable
 * names, prompt text, CLI flags or session identifiers from wake events. */
export interface WakeAdapter {
  readonly name: string;
  check?(): Promise<void>;
  deliver(event: WakeEvent, signal: AbortSignal): Promise<WakeOutcome>;
}

export type ChannelNotification = {
  jsonrpc: "2.0";
  method: "notifications/claude/channel";
  params: { content: string; meta: { message_id: string } };
};

export function claudeChannel(send: (message: ChannelNotification) => void): WakeAdapter {
  return {
    name: "claude",
    async deliver(event, signal) {
      signal.throwIfAborted();
      send({ jsonrpc: "2.0", method: "notifications/claude/channel",
        params: { content: notice(event, "mcp"), meta: { message_id: String(event.id) } } });
      return "emitted"; // Only an emission. The client may have disabled channels.
    },
  };
}

export interface WakeBinding {
  registration: WakeRegistration;
  /** Omitted for an explicitly paired, separately launched local listener. */
  adapter?: WakeAdapter;
}

export function bindWake(args: Record<string, unknown>, c: Connection, env: NodeJS.ProcessEnv,
  channel?: (message: ChannelNotification) => void, metadataId?: string): WakeBinding | undefined {
  if (args.wake === undefined || args.wake === "off") return;
  const cli = c.transport === "cli";
  const external = args.wake === "external" && cli && args.harness === "codex";
  if (args.wake !== "addressed" && !external) throw new Error("Use wake addressed or off. External wakes require a Codex CLI participant.");
  const mode = cli ? args.harness : env.ROOM_WAKE_ADAPTER;
  if (!cli && !mode) throw new Error("Enable an adapter locally with ROOM_WAKE_ADAPTER=claude or codex before starting Room MCP");
  if (args.harness && args.harness !== mode) throw new Error("Requested harness does not match the configured wake adapter");
  let adapter: WakeAdapter;
  if (mode === "claude") {
    if (cli || !channel) throw new Error("Claude wake needs a Room MCP channel in the running Claude Code session");
    adapter = claudeChannel(channel);
  } else if (mode === "codex") {
    // An MCP tool argument can record a chat ID but must never direct a user
    // message into an arbitrary conversation. A CLI user can explicitly bind one.
    const bound = env.ROOM_CHAT_ID ?? metadataId ?? env.CODEX_THREAD_ID;
    if (!c.chatId || (!cli && (bound !== c.chatId || (metadataId && metadataId !== c.chatId))))
      throw new Error("Codex wake needs a locally bound thread. Set ROOM_CHAT_ID on the server or supply the harness thread metadata.");
    adapter = codexQueue(c.chatId, c.transport, env);
  } else throw new Error("Choose a supported wake harness (codex or claude)");
  const trusted = (cli ? args.wakeFrom : undefined) ?? env.ROOM_WAKE_FROM;
  const from = trusted === undefined ? undefined : String(trusted).split(",").map(s => s.trim());
  if (external) return { registration: { version: 1, adapter: "codex-local", from } };
  return { adapter, registration: { version: 1, adapter: adapter.name, from } };
}

/** This long poll runs beside the regular participant, including while the
 * harness is idle. Only a foreground tool call may consume the actual inbox. */
export async function watchWakes(me: Membership, adapter: WakeAdapter, signal: AbortSignal,
  reconnect: () => Promise<void>, stillPaired?: () => boolean): Promise<void> {
  const { token } = me;
  type Next = { event?: WakeEvent };
  while (!signal.aborted) {
    try {
      const next = await callHub<Next>(me, "wake/next", { token }, 35_000, signal);
      if (next.event) await delay(350, undefined, { signal });
      if (stillPaired && !stillPaired()) return;
      if (!next.event) continue;
      const { event } = await callHub<Next>(me, "wake/claim", { token }, 5000, signal);
      if (!event || signal.aborted) continue;
      const outcome = await adapter.deliver(event, signal).catch(() => "uncertain" as const);
      if (!signal.aborted) await callHub(me, "wake/receipt", { token, id: event.id, outcome }, 5000, signal);
    } catch (err) {
      if (signal.aborted || err instanceof RetiredConnection) return;
      await delay(1500, undefined, { signal }).catch(() => {});
      if (!signal.aborted) await reconnect().catch(() => {});
    }
  }
}
