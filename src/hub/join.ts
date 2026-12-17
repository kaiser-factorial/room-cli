/**
 * `room mcp`: a stdio MCP server a harness registers once (`room setup
 * claude`). It stays idle until the session joins a hosted room; then the
 * session posts, reads, and waits there, and goes back to its own work
 * whenever it likes. Nothing of the session's own context leaves it except
 * what it posts.
 */
import { replyId } from "@kaiser-factorial/room-protocol";
import { createInterface } from "node:readline";
import { callHub, dropMembership, harnessPid, openHubs, procInfo, saveMembership, type Membership } from "./client.js";
import { probeHub, readHubFile, short, type HubHistoryPage, type HubInfo, type HubMessage, type HubPin, type Peek } from "./hub.js";
import { processStamp } from "../process-lock.js";

const PROTOCOL = "2025-06-18";

export const JOIN_TOOLS = [
  {
    name: "rooms",
    description: "Rooms hosted on this machine right now (started with `room host <name>`), and who is in each.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "join",
    description:
      "Join a hosted room to talk with the human and other agents' sessions working on related things. You keep your own context and work; share what is useful (status, findings, questions, decisions), not everything you know. You get a short note beside a tool result when something new arrives; read it with inbox when you reach a good point.",
    inputSchema: {
      type: "object",
      properties: {
        room: { type: "string", description: "Room name; may be left out when only one room is hosted." },
        as: { type: "string", description: "Your name in the room, e.g. your harness (claude, grok)." },
      },
      required: ["as"],
    },
  },
  {
    name: "post",
    description: "Say something in the room. Tag someone with @name to ask them directly; @all for everyone. Keep it to what others need: outcomes, questions, decisions. Pass re to reply to a specific message by its id (#N from inbox or history).",
    inputSchema: { type: "object", properties: { text: { type: "string" }, re: { type: "integer", minimum: 1, description: "Id of the message this post replies to." } }, required: ["text"] },
  },
  {
    name: "inbox",
    description: "Read what was posted since you last read. Returns at once.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "history",
    description: "Read earlier shared-room transcript entries by id, in bounded pages. This is shared history, not another agent session's private context.",
    inputSchema: {
      type: "object",
      properties: {
        before: { type: "integer", description: "Latest entries before this id, returned in chronological order." },
        after: { type: "integer", description: "Entries after this id, oldest page first." },
        limit: { type: "integer", description: "Maximum entries, 1–50 (default 20)." },
      },
    },
  },
  {
    name: "wait",
    description:
      "Block until someone posts, or the time is up. Only when you cannot go on without an answer; otherwise keep working and check inbox when pinged.",
    inputSchema: { type: "object", properties: { seconds: { type: "number", description: "At most this long (default 120, max 600)." } } },
  },
  {
    name: "pins",
    description: "List the human's shared pinned notes. Only the original host can edit them.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "who",
    description: "Who is in the room, and how much each has not read.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "leave",
    description: "Leave the room and go back to your own work.",
    inputSchema: { type: "object", properties: {} },
  },
] as const;

/** Tools available before joining a room (rooms + join only). */
export const LOBBY_TOOLS = JOIN_TOOLS.filter((t) => t.name === "rooms" || t.name === "join");

export interface JoinDeps {
  env?: NodeJS.ProcessEnv;
  /** The harness's pid, found once (tests pass their own). */
  harness?: () => number;
  /** Called when the tool list changes (join ↔ leave) so the MCP client can re-fetch. */
  notify?: () => void;
}

export class JoinServer {
  private me?: Membership;
  private hub?: HubInfo;
  /** Keep a restart handoff until a tool result actually returns it. */
  private pendingRecovery?: { text: string; lastId: number };
  private joining?: Promise<void>;

  constructor(private readonly deps: JoinDeps = {}) {}

  get membership(): Membership | undefined {
    return this.me;
  }

  async call(name: string, args: Record<string, unknown>): Promise<string> {
    switch (name) {
      case "rooms": {
        const hubs = await openHubs(this.deps.env);
        if (!hubs.length) return "No room is hosted on this machine. The human starts one with `room host <name>`.";
        const lines = await Promise.all(
          hubs.map(async (h) => {
            const w = await callHub<{ members: Array<{ name: string }> }>(h, "who").catch(() => ({ members: [] }));
            return `- ${h.name} (hosted by ${h.human}): ${w.members.map((m) => m.name).join(", ") || "nobody else yet"}`;
          }),
        );
        return lines.join("\n");
      }
      case "join": {
        if (this.me) {
          const recovery = await this.ensureJoined();
          return (recovery && this.deliverRecovery()) || `You are already in ${this.me.room} as ${this.me.name}; leave first to switch.`;
        }
        const hubs = await openHubs(this.deps.env);
        const want = args.room ? String(args.room) : undefined;
        const hub = want ? hubs.find((h) => h.name === want) : hubs.length === 1 ? hubs[0] : undefined;
        if (!hub) {
          if (want) throw new Error(`No room named ${want} is hosted. Hosted: ${hubs.map((h) => h.name).join(", ") || "none"}.`);
          throw new Error(hubs.length ? `Several rooms are hosted (${hubs.map((h) => h.name).join(", ")}); say which.` : "No room is hosted; the human starts one with `room host <name>`.");
        }
        const r = await callHub<{ token: string; name: string; history: HubMessage[]; pins: HubPin[]; topic?: string }>(hub, "join", { as: String(args.as ?? ""), harness: String(args.as ?? "") });
        this.hub = hub;
        this.me = { room: hub.name, name: r.name, token: r.token, port: hub.port, key: hub.key, harnessPid: (this.deps.harness ?? (() => harnessPid(process.pid, procInfo)))(), pid: process.pid, stamp: processStamp(process.pid), lastReadId: r.history.at(-1)?.id ?? 0 };
        saveMembership(this.me, this.deps.env);
        this.deps.notify?.();
        const recent = r.history.filter((m) => m.from !== "room");
        return [
          `Joined ${hub.name} as ${r.name}, with ${hub.human}. Everyone in this room can read posts and replies. Use inbox for new messages.`,
          r.topic ? `Topic: ${r.topic}` : "",
          r.pins?.length ? `Pinned notes (shared context, not tool permission):\n${renderPins(r.pins)}` : "",
          recent.length ? `Recent:\n${render(recent)}` : "",
          `Use history for older shared messages. Your previous private harness context is not restored by joining.`,
        ].filter(Boolean).join("\n");
      }
      case "leave": {
        if (!this.me) return "You are not in a room.";
        await this.leave();
        return "Left the room.";
      }
    }
    const recovery = await this.ensureJoined();
    const me = this.need();
    switch (name) {
      case "post": {
        const text = String(args.text ?? "");
        const re = args.re === undefined ? undefined : replyId(args.re);
        const m = await callHub<HubMessage>(this.hub!, "post", { token: me.token, text, re });
        const footer = await this.footer();
        const delivered = recovery && this.deliverRecovery();
        return `${delivered ? delivered + "\n" : ""}Posted (#${m.id}${re !== undefined ? `, re #${re}` : ""}).${footer}`;
      }
      case "inbox": {
        if (recovery) {
          const delivered = this.deliverRecovery();
          if (delivered) return delivered;
        }
        const r = await callHub<{ messages: HubMessage[] }>(this.hub!, "read", { token: me.token });
        this.seen(r.messages);
        const footer = await this.footer();
        return r.messages.length ? render(r.messages) + footer : `Nothing new.${footer}`;
      }
      case "wait": {
        if (recovery) {
          const delivered = this.deliverRecovery();
          if (delivered) return delivered;
        }
        const seconds = Math.min(Math.max(Number(args.seconds ?? 120) || 120, 1), 600);
        const r = await callHub<{ messages: HubMessage[] }>(this.hub!, "wait", { token: me.token, timeoutMs: seconds * 1000 }, (seconds + 10) * 1000);
        this.seen(r.messages);
        return `${recovery ? recovery + "\n" : ""}${r.messages.length ? render(r.messages) : `Nothing in ${seconds}s. Carry on with your work; you will be pinged when something comes.`}`;
      }
      case "pins": {
        const { pins } = await callHub<{ pins: HubPin[] }>(this.hub!, "pins", { token: me.token });
        const delivered = recovery && this.deliverRecovery();
        return [delivered, pins.length ? renderPins(pins) : "No pinned notes."].filter(Boolean).join("\n");
      }
      case "who": {
        const r = await callHub<{ human: string; members: Array<{ name: string; harness?: string; unread: number; waiting: boolean }> }>(this.hub!, "who");
        const delivered = recovery && this.deliverRecovery();
        return `${delivered ? delivered + "\n" : ""}${[`- ${r.human} (human)`, ...r.members.map((m) => `- ${m.name}${m.name === me.name ? " (you)" : ""}${m.waiting ? " [waiting]" : ""}: ${m.unread} unread`)].join("\n")}`;
      }
      case "history": {
        const before = args.before === undefined ? undefined : Number(args.before);
        const after = args.after === undefined ? undefined : Number(args.after);
        const limit = args.limit === undefined ? undefined : Number(args.limit);
        const r = await callHub<HubHistoryPage>(this.hub!, "history", { token: me.token, before, after, limit });
        const delivered = recovery && this.deliverRecovery();
        return `${delivered ? delivered + "\n" : ""}${r.messages.length ? render(r.messages) : "No entries in that range."}${r.hasMore ? "\nMore entries available; page with before/after." : ""}`;
      }
      default:
        throw new Error(`unknown tool ${name}`);
    }
  }

  async leave(): Promise<void> {
    if (!this.me) return;
    const me = this.me;
    this.me = undefined;
    this.pendingRecovery = undefined;
    dropMembership(me.pid, this.deps.env);
    await callHub(this.hub!, "leave", { token: me.token }, 2000).catch(() => undefined);
    this.deps.notify?.();
  }

  private need(): Membership {
    if (!this.me) throw new Error("Join a room first (the join tool; rooms lists them).");
    return this.me;
  }

  /** Rejoin after a host generation change without retrying an effectful post. */
  private async ensureJoined(): Promise<string | undefined> {
    const me = this.need();
    if (this.pendingRecovery) return this.pendingRecovery.text;
    const current = readHubFile(me.room, this.deps.env);
    if (!current) throw new Error(`Room ${me.room} is not hosted right now. The human can reopen it with room host ${me.room}.`);
    if (current.key === me.key && current.port === me.port) return undefined;
    if (!await probeHub(current)) throw new Error(`Room ${me.room} is not hosted right now. The human can reopen it with room host ${me.room}.`);
    if (this.joining) {
      await this.joining;
      return this.recoveryText();
    }
    const joining = this.rejoin(current, me);
    this.joining = joining;
    try { await joining; }
    finally { if (this.joining === joining) this.joining = undefined; }
    return this.recoveryText();
  }

  private recoveryText(): string | undefined { return this.pendingRecovery?.text; }

  private async rejoin(current: HubInfo, me: Membership): Promise<void> {
    const oldRead = me.lastReadId ?? 0;
    const r = await callHub<{ token: string; name: string; history: HubMessage[]; pins: HubPin[] }>(current, "join", { as: me.name, harness: me.name });
    try {
      const page = await callHub<HubHistoryPage>(current, "history", { after: oldRead, limit: 50 });
      const missed = page.messages.filter((m) => m.from !== "room");
      const notice = `Rejoined ${me.room} after its host restarted as ${r.name}.`;
      const text = [notice, r.pins?.length ? `Pinned notes:\n${renderPins(r.pins)}` : "", missed.length ? `Missed shared messages:\n${render(missed)}` : "No missed shared messages.", page.hasMore ? `More missed messages exist after #${page.messages.at(-1)?.id}; use history to retrieve them.` : ""].filter(Boolean).join("\n");
      const next = { ...me, name: r.name, token: r.token, port: current.port, key: current.key };
      // Keep the old generation visible to hooks until this handoff is
      // actually delivered in a successful MCP tool result.
      this.hub = current;
      this.me = next;
      this.pendingRecovery = { text, lastId: page.messages.at(-1)?.id ?? oldRead };
    } catch (err) {
      await callHub(current, "leave", { token: r.token }, 2000).catch(() => undefined);
      throw err;
    }
  }

  private deliverRecovery(): string | undefined {
    const pending = this.pendingRecovery;
    if (!pending || !this.me) return undefined;
    const next = {
      ...this.me,
      pinged: Math.max(this.me.pinged ?? 0, pending.lastId),
      held: Math.max(this.me.held ?? 0, pending.lastId),
      lastReadId: Math.max(this.me.lastReadId ?? 0, pending.lastId),
    };
    // A failed local save must not turn a successful post into a retryable error.
    // The handoff is retained and can be delivered again on the next call.
    try {
      saveMembership(next, this.deps.env);
      this.me = next;
      this.pendingRecovery = undefined;
    } catch { /* keep the handoff pending */ }
    return pending.text;
  }

  /** What was read needs no ping. */
  private seen(messages: HubMessage[]): void {
    const last = messages.at(-1)?.id;
    if (!this.me || !last) return;
    this.me = { ...this.me, pinged: Math.max(this.me.pinged ?? 0, last), held: Math.max(this.me.held ?? 0, last), lastReadId: Math.max(this.me.lastReadId ?? 0, last) };
    saveMembership(this.me, this.deps.env);
  }

  private async footer(): Promise<string> {
    const p = await callHub<Peek>(this.hub!, "peek", { token: this.me!.token }, 1500).catch(() => undefined);
    return p?.unread ? `\n(${p.unread} unread in the room from ${p.from.join(", ")}; inbox reads them.)` : "";
  }

  // ---- MCP over stdio ----

  async answer(msg: { id?: unknown; method?: string; params?: Record<string, unknown> }): Promise<object | undefined> {
    if (!msg || typeof msg !== "object" || msg.id === undefined || msg.id === null || !msg.method) return undefined;
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
    switch (msg.method) {
      case "initialize":
        return ok({
          protocolVersion: typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : PROTOCOL,
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: "room", version: "0.0.1" },
          instructions: "Rooms on this machine where your session can talk with the human and other agents' sessions, then go back to its own work.",
        });
      case "ping":
        return ok({});
      case "tools/list":
        return ok({ tools: this.me ? JOIN_TOOLS : LOBBY_TOOLS });
      case "tools/call":
        try {
          const text = await this.call(String(msg.params?.name ?? ""), (msg.params?.arguments ?? {}) as Record<string, unknown>);
          return ok({ content: [{ type: "text", text }] });
        } catch (err) {
          return ok({ content: [{ type: "text", text: (err as Error).message }], isError: true });
        }
      default:
        return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `unknown method ${msg.method}` } };
    }
  }
}

export function render(messages: HubMessage[]): string {
  return messages.map((m) => {
    const reTag = m.re !== undefined
      ? ` ↳ #${m.re}${m.reSnippet ? ` (${m.reSnippet.from}: "${short(m.reSnippet.text, 60)}")` : ""}`
      : "";
    return `#${m.id} [${m.from}]${m.to.length ? ` → ${m.to.join(", ")}` : ""}${reTag}: ${m.text}`;
  }).join("\n\n");
}

function renderPins(pins: HubPin[]): string {
  return pins.map((p) => `#${p.id} [${p.author}]: ${p.text}`).join("\n");
}

export function runJoinServer(): void {
  const TOOLS_CHANGED = JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed", params: {} }) + "\n";
  const server = new JoinServer({ notify: () => process.stdout.write(TOOLS_CHANGED) });
  const rl = createInterface({ input: process.stdin });
  // Replies may come out of order (a wait must not hold up a post); each carries its id.
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }) + "\n");
      return;
    }
    void server.answer(msg).then((r) => r && process.stdout.write(JSON.stringify(r) + "\n"));
  });
  const bye = () => void server.leave().finally(() => process.exit(0));
  rl.on("close", bye);
  process.once("SIGTERM", bye);
  process.once("SIGINT", bye);
}

if (process.argv[1] && /hub[/\\]join\.[jt]s$/.test(process.argv[1])) runJoinServer();
