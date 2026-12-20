/**
 * `room mcp`: a stdio MCP server a harness registers once (`room setup
 * claude`). It stays idle until the session joins a hosted room; then the
 * session posts, reads, and waits there, and goes back to its own work
 * whenever it likes. Nothing of the session's own context leaves it except
 * what it posts.
 */
import { replyId } from "@kaiser-factorial/room-protocol";
import { createInterface } from "node:readline";
import { callHub, connectionInfo, prepareMembership, recordConnection, dropMembership, harnessPid, openHubs, procInfo, saveMembership, type Membership } from "./client.js";
import { probeHub, readHubFile, short, type Batch, type JoinReply, type HubHistoryPage, type HubInfo, type HubMessage, type HubPin, type Peek } from "./hub.js";
import { rosterLine, type RosterEntry } from "./coordination.js";
import { processStamp } from "../process-lock.js";
import { bindWake, watchWakes, type ChannelNotification, type WakeBinding } from "./wake-adapters.js";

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
        role: { type: "string", maxLength: 80, description: "Short, public role for this participant." },
        chatId: { type: "string", description: "Exact originating chat ID if known. Saved locally only. Omit to detect from the harness." },
        seat: { type: "string", description: "Stable local seat label. Choose distinct labels for parallel seats." },
        harness: { type: "string", enum: ["codex", "claude"], description: "Must match the locally configured wake adapter." },
        wake: { type: "string", enum: ["off", "addressed"], description: "Opt into wake notifications for direct messages and handoffs only with user permission. Default off. Requires a locally enabled adapter." },
        takeover: { type: "boolean", description: "Retire an existing connection for this same local seat." },
        history: { type: "integer", minimum: 0, maximum: 50 },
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
        thread: { type: "integer", minimum: 1, description: "Root post and all its replies." },
        before: { type: "integer", description: "Latest entries before this id, returned in chronological order." },
        after: { type: "integer", description: "Entries after this id, oldest page first." },
        limit: { type: "integer", description: "Maximum entries, 1–50 (default 20)." },
      },
    },
  },
  {
    name: "wait",
    description:
      "Wait for a post or timeout. Filter by addressed or direct reply to re. The returned inbox can include other posts. This cannot wake an idle chat.",
    inputSchema: { type: "object", properties: { addressed: { type: "boolean" }, re: { type: "integer", minimum: 1 }, seconds: { type: "number", description: "At most this long (default 120, max 600)." } } },
  },
  { name: "send", description: "After reviewing recovery, confirm the private draft once.", inputSchema: { type: "object", properties: {} } },
  { name: "cancel", description: "Discard the private draft without posting.", inputSchema: { type: "object", properties: {} } },
  { name: "preview", description: "Preview unread posts without consuming them.", inputSchema: { type: "object", properties: {} } },
  { name: "capabilities", description: "What this hosted connection can do.", inputSchema: { type: "object", properties: {} } },
  { name: "status", description: "Show active holds, work, handoffs, acknowledgements and revision-specific results.", inputSchema: { type: "object", properties: {} } },
  {
    name: "coordinate", description: "Post a shared assignment (owner, text, optional id to replace), ack, result or cancellation (id of assignment), or work update. Evidence is a text reference only.",
    inputSchema: { type: "object", properties: {
      kind: { type: "string", enum: ["assign", "ack", "result", "cancel", "work"] },
      owner: { type: "string" }, text: { type: "string" }, id: { type: "integer", minimum: 1 },
      revision: { type: "string" }, evidence: { type: "string" }, ref: { type: "integer", minimum: 1 },
      build: { type: "string" }, audience: { type: "string" }, scope: { type: "string" }, transfer: { type: "string" },
      branch: { type: "string" }, files: { type: "array", items: { type: "string" } }, reviewers: { type: "array", items: { type: "string" } },
    }, required: ["kind"] },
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
  transport?: "cli" | "mcp";
  /** The harness's pid, found once (tests pass their own). */
  harness?: () => number;
  /** Called when the tool list changes (join ↔ leave) so the MCP client can re-fetch. */
  notify?: () => void;
  channel?: (message: ChannelNotification) => void;
}

export class JoinServer {
  private me?: Membership;
  private hub?: HubInfo;
  private readonly env: NodeJS.ProcessEnv;
  private credential?: string;
  private lease?: string;
  private client?: string;
  private wake?: WakeBinding;
  private watcher?: AbortController;
  private legacy = false;
  private recovery?: { through: number; notice: string; context: string; page?: Batch };
  private draft?: { tool: string; args: Record<string, unknown> };
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly deps: JoinDeps = {}) {
    this.env = deps.env ?? process.env;
  }

  get membership(): Membership | undefined { return this.me; }

  /** Stdio participant only. A remote peer can subscribe its own joined seat,
   * never request an executable or a target conversation on this computer. */
  async attachCompanion(binding: WakeBinding): Promise<void> {
    if (this.deps.transport !== "cli" || this.wake) throw new Error("Cannot attach a companion to this participant");
    const me = this.need();
    const reply = await callHub<{ wakeVersion?: 1 }>(me, "wake/subscribe", { token: me.token, wake: binding.registration });
    if (reply.wakeVersion !== 1) throw new Error("Upgrade the Room host before attaching a companion");
    this.wake = binding;
    this.listen(reply);
  }

  /** Serialize changes to the cursor and draft. A long wait releases the queue
   * once started, so posts and leave still work while it is outstanding. */
  async call(name: string, args: Record<string, unknown>, metadataId?: string): Promise<string> {
    const turn = this.queue.then(() => this.dispatch(name, args, metadataId));
    this.queue = turn.then(() => {}, () => {});
    const result = await turn;
    return typeof result === "string" ? result : result.wait;
  }

  private async dispatch(name: string, args: Record<string, unknown>, metadataId?: string): Promise<string | { wait: Promise<string> }> {
    if (name === "rooms") {
      const hubs = await openHubs(this.env);
      if (!hubs.length) return "No room is hosted on this machine. The human starts one with `room host <name>`.";
      const lines = await Promise.all(hubs.map(async h => {
        const w = await callHub<{ members: Array<{ name: string }> }>(h, "who").catch(() => ({ members: [] }));
        return `- ${h.name} (hosted by ${h.human}): ${w.members.map(m => m.name).join(", ") || "nobody else yet"}`;
      }));
      return lines.join("\n");
    }
    if (name === "leave") {
      if (!this.me) return "You are not in a room.";
      const held = !!this.draft;
      await this.leave();
      return "Left the room." + (held ? " Private draft discarded." : "");
    }
    if (name === "join" && !this.me) return this.join(args, metadataId);
    if (name === "cancel") {
      if (!this.draft) return "No draft pending.";
      this.draft = undefined;
      return "Draft cancelled. Nothing sent.";
    }
    if (name === "post") {
      if (!String(args.text ?? "").trim()) throw new Error("nothing to post");
      if (args.re !== undefined) replyId(args.re);
    }
    const writing = name === "post" || name === "coordinate";
    const consumes = writing || ["inbox", "wait", "send", "join"].includes(name);
    const me = this.need();
    const current = readHubFile(me.room, this.env);
    if (!current) throw new Error(`Room ${me.room} is not hosted right now. The human can reopen it with room host ${me.room}.`);
    if (current.key !== me.key || current.port !== me.port) {
      if (!await probeHub(current)) throw new Error(`Room ${me.room} is not reachable. Retry inbox after it reopens.`);
      await this.rejoin(current, me, consumes && !(writing && this.draft));
    }

    const token = this.need().token;
    if (writing && this.draft) return "Not sent. A draft is pending. Use /send or /cancel before composing another.";
    if (this.recovery && consumes) {
      const text = await this.catchUp();
      if (writing) this.draft = { tool: name, args };
      return text + (this.draft ? this.draftHint() : "");
    }
    const pending = this.recovery ? "\nRecovery pending. Use /inbox (MCP inbox) before posting." : "";
    switch (name) {
      case "capabilities":
        return ["Hosted participant · shared text, history, pins, inbox and active waits.",
          this.legacy ? "Older host. Upgrade for coordination and durable seats." : "Supports status, handoffs, preview and filtered waits.",
          "Only the host terminal can change pins or holds. Room provides no worktree access or file transfer.",
          "SSH and harness permissions are separate. An idle agent chat may need a manual wake.",
          this.wake ? this.wakeInfo() : "Automatic wake off."].join("\n") + pending;
      case "join":
        return `You are already in ${me.room} as ${me.name}. Leave first to switch.${pending}`;
      case "send": {
        if (!this.draft) return "No draft pending.";
        const peek = await callHub<Peek>(this.hub!, "peek", { token });
        if (peek.unread) return `Read ${peek.unread} new posts with /inbox first.` + this.draftHint();
        const draft = this.draft;
        // Never replay a send automatically after an ambiguous transport error.
        this.draft = undefined;
        try { return await this.write(draft.tool, draft.args, true); }
        catch (err) {
          if (!(err as Error).message.startsWith("New posts arrived before confirmation.")) throw err;
          this.draft = draft;
          return (err as Error).message + this.draftHint();
        }
      }
      case "post":
      case "coordinate":
        return this.write(name, args);
      case "preview":
      case "inbox": {
        const preview = name === "preview";
        if (preview && this.legacy) throw new Error("Preview requires an updated host. Use history instead.");
        const r = await callHub<Batch>(this.hub!, "read", { token, preview });
        if (!preview) this.seen(r);
        const text = r.messages.length ? render(r.messages) : "Nothing new.";
        return text + await this.footer() + pending + (this.draft ? this.draftHint() : "");
      }
      case "wait": return { wait: this.wait(args, token) };
      case "pins": {
        const { pins } = await callHub<{ pins: HubPin[] }>(this.hub!, "pins", { token });
        return (pins.length ? renderPins(pins) : "No pinned notes.") + pending;
      }
      case "who": {
        const r = await callHub<{ human: string; members: RosterEntry[] }>(this.hub!, "who", { token, offline: true });
        return [`- ${r.human} (human)`, ...r.members.map(m => rosterLine(m, this.need().name))].join("\n") + pending;
      }
      case "status":
        return (await callHub<{ text: string }>(this.hub!, "status", { token })).text + pending;
      case "history": {
        const { before, after, limit, thread } = args;
        if (this.legacy && thread !== undefined) throw new Error("Thread filtering requires an updated host.");
        const r = await callHub<HubHistoryPage>(this.hub!, "history", { token, before, after, limit, thread });
        return (r.messages.length ? render(r.messages) : "No entries in that range.") + continuation(r, args) + pending;
      }
      default: throw new Error(`unknown tool ${name}`);
    }
  }

  private async join(args: Record<string, unknown>, metadataId?: string): Promise<string> {
    if (args.history !== undefined && (!Number.isSafeInteger(args.history) || Number(args.history) < 0 || Number(args.history) > 50))
      throw new Error("Join history must be an integer from 0 to 50.");
    const hubs = await openHubs(this.env);
    const want = args.room ? String(args.room) : undefined;
    const hub = want ? hubs.find(h => h.name === want) : hubs.length === 1 ? hubs[0] : undefined;
    if (!hub) {
      if (want) throw new Error(`No room named ${want} is hosted. Hosted: ${hubs.map(h => h.name).join(", ") || "none"}.`);
      throw new Error(hubs.length ? `Several rooms are hosted (${hubs.map(h => h.name).join(", ")}). Say which.` : "No room is hosted. The human starts one with room host <name>.");
    }
    const c = connectionInfo(this.env, this.deps.transport ?? "mcp", {
      chatId: args.chatId === undefined ? undefined : String(args.chatId),
      seat: args.seat === undefined ? undefined : String(args.seat), client: this.client, metadataId,
    });
    if (args.takeover && !c.seat && !c.chatId) throw new Error("Takeover needs a saved chat ID or seat label.");
    const wake = bindWake(args, c, this.env, this.deps.channel, metadataId);
    await wake?.adapter?.check?.();
    this.credential = prepareMembership(hub.name, c, this.env);
    const as = String(args.as ?? "");
    const role = typeof args.role === "string" ? args.role : undefined;
    const r = await callHub<JoinReply>(hub, "join", { as, role, harness: wake?.registration.adapter ?? as, wake: wake?.registration, history: args.history,
      credential: this.credential, durable: !!(c.seat || c.chatId), takeover: args.takeover === true });
    const me: Membership = { room: hub.name, name: r.name, token: r.token, port: hub.port, key: hub.key,
      harnessPid: (this.deps.harness ?? (() => harnessPid(process.pid, procInfo)))(), pid: process.pid,
      stamp: processStamp(process.pid), connection: c, role, externalWake: wake && !wake.adapter, lastReadId: r.cursor ?? r.history.at(-1)?.id ?? 0 };
    try {
      this.hub = hub;
      this.me = me;
      this.lease = r.lease;
      this.legacy = r.cursor === undefined;
      this.wake = wake;
      if (wake && r.wakeVersion !== 1) throw new Error("This host needs a wake protocol upgrade. Join without wake or restart the updated host.");
      saveMembership(me, this.env);
      recordConnection(me, r.resumed ? "resume" : "join", this.env);
      const intro = `${r.resumed ? "Resumed" : "Joined"} ${hub.name} as ${r.name}, with ${hub.human}. Everyone in this room can read posts and replies.`;
      let text: string;
      if (r.resumed) {
        this.recovery = this.handoff(r, intro);
        text = await this.catchUp();
      } else {
        const recent = r.history.filter(m => m.from !== "room");
        text = [intro, this.context(r), recent.length ? `Recent:\n${render(recent)}` : "",
          "Use inbox for new posts and history for older ones. Joining does not restore private harness context.",
          this.legacy ? "Older host. Seat resume and coordination require a host upgrade." : "",
        ].filter(Boolean).join("\n");
      }
      this.deps.notify?.();
      this.listen(r);
      return text + (wake ? "\n" + this.wakeInfo() : "") +
        (!c.chatId ? "\nChat ID unknown. Supply --chat-id or MCP chatId on join to record the originating chat." : "");
    } catch (err) {
      await this.leave();
      throw err;
    }
  }

  private wakeInfo(): string {
    const name = this.wake!.registration.adapter;
    const from = this.wake!.registration.from?.join(", ") ?? "room members";
    if (!this.wake!.adapter) return `External wakes registered for directed posts from ${from}. Start room wake-local in an authorized terminal. Check /who for codex-local listening.`;
    return this.watcher ? `Wake registered via ${name} for directed posts from ${from}. ` +
      (name === "claude" ? "Claude must have enabled the Room channel. " : "") +
      "Check /status for delivery and read state." : "Wake unavailable on this host.";
  }

  private listen(r: Pick<JoinReply, "wakeVersion">): void {
    this.watcher?.abort();
    this.watcher = undefined;
    if (!this.wake?.adapter || r.wakeVersion !== 1) return;
    const me = this.need();
    const controller = new AbortController();
    this.watcher = controller;
    void watchWakes(me, this.wake.adapter, controller.signal, async () => {
      if (this.me?.token !== me.token) return;
      const current = readHubFile(me.room, this.env);
      if (!current || (current.key === me.key && current.port === me.port)) return;
      // Serialize the same non-consuming recovery as a foreground preview.
      await this.call("capabilities", {});
    }).finally(() => {
      if (this.watcher === controller) this.watcher = undefined;
    });
  }

  private context(r: JoinReply, through?: number): string {
    const pins = r.pins?.filter(p => through === undefined || p.id <= through);
    const holds = r.holds?.filter(m => through === undefined || m.id <= through);
    return [r.topic ? `Topic: ${r.topic}` : "",
      holds?.length ? `Active holds:\n${render(holds)}` : "",
      pins?.length ? `Pinned notes (shared context only):\n${renderPins(pins)}` : ""].filter(Boolean).join("\n");
  }

  private async write(tool: string, args: Record<string, unknown>, confirmDraft = false): Promise<string> {
    const token = this.need().token;
    const body = tool === "post" ? { text: String(args.text ?? ""), re: args.re } : args;
    const m = await callHub<HubMessage>(this.hub!, tool, { ...body, token, confirmDraft });
    return receipt(m) + await this.footer();
  }

  private draftHint(): string {
    return "\nNot sent. Private draft retained in this process. Finish /inbox, then /send or /cancel (MCP send or cancel).";
  }

  private async wait(args: Record<string, unknown>, token: string): Promise<string> {
    const seconds = Math.min(Math.max(Number(args.seconds ?? 120) || 120, 1), 600);
    if (this.legacy && (args.addressed || args.re)) throw new Error("Filtered waits require an updated host.");
    const r = await callHub<Batch>(this.hub!, "wait", { token, timeoutMs: seconds * 1000, addressed: args.addressed, re: args.re }, (seconds + 10) * 1000);
    if (this.me?.token !== token || r.reason === "disconnected") return "Wait ended. Seat disconnected. Check /who and rejoin.";
    this.seen(r);
    const posts = r.messages.filter(m => m.from !== "room");
    const presence = r.presence ?? r.messages.length - posts.length;
    const timeout = r.reason ? r.reason === "timeout" : !posts.length;
    const why = timeout ? `Nothing in ${seconds}s matching this wait. Wait expired.` : "Wait ended on a post.";
    return [`${why} ${posts.length} post${posts.length === 1 ? "" : "s"} · ${presence} presence change${presence === 1 ? "" : "s"}. An idle chat may need a manual wake.`,
      render(posts)].filter(Boolean).join("\n") + await this.footer();
  }

  async leave(): Promise<void> {
    if (!this.me) return;
    const me = this.me;
    this.watcher?.abort();
    this.watcher = undefined;
    this.wake = undefined;
    this.me = undefined;
    this.recovery = undefined;
    this.draft = undefined;
    this.credential = undefined;
    this.lease = undefined;
    await callHub(this.hub!, "leave", { token: me.token }, 2000).catch(() => undefined);
    dropMembership(me.pid, this.env);
    recordConnection(me, "leave", this.env);
    this.deps.notify?.();
  }

  private need(): Membership {
    if (!this.me) throw new Error("Join a room first (the join tool; rooms lists them).");
    return this.me;
  }

  private handoff(r: JoinReply, notice: string) {
    return { through: r.lastId ?? r.history.at(-1)?.id ?? this.need().lastReadId ?? 0, notice,
      context: this.context(r, this.need().lastReadId ?? 0) };
  }

  private async rejoin(current: HubInfo, me: Membership, consumes: boolean): Promise<void> {
    const r = await callHub<JoinReply>(current, "join", { as: me.name, role: me.role, harness: this.wake?.registration.adapter ?? me.name,
      wake: this.wake?.registration, after: me.lastReadId,
      credential: this.credential, lease: this.lease, durable: !!(me.connection?.seat || me.connection?.chatId) });
    const next = { ...me, name: r.name, token: r.token, port: current.port, key: current.key };
    const recovery = this.handoff(r, `Rejoined ${me.room} after its host restarted as ${r.name}.`);
    try {
      const page = consumes ? await this.recoveryPage(current, next, recovery.through, r.cursor === undefined) : undefined;
      if (this.wake) saveMembership(next, this.env);
      recordConnection(next, "rejoin", this.env);
      this.hub = current;
      this.me = next;
      this.lease = r.lease;
      this.legacy = r.cursor === undefined;
      this.recovery = { ...recovery, page };
      this.listen(r);
    } catch (err) {
      await callHub(current, "leave", { token: r.token }, 2000).catch(() => undefined);
      throw err;
    }
  }

  private async recoveryPage(hub: HubInfo, me: Membership, through: number, legacy: boolean): Promise<Batch> {
    if (!legacy) return callHub<Batch>(hub, "read", { token: me.token, through });
    // Old hosts reset the cursor on join. Keep their historical pages separate
    // from new traffic and never consume a live inbox for a preview.
    const page = await callHub<HubHistoryPage>(hub, "history", { after: me.lastReadId ?? 0, limit: 50 });
    const cursor = Math.min(through, page.messages.at(-1)?.id ?? through);
    return { cursor, more: cursor < through && page.hasMore,
      messages: page.messages.filter(m => m.id <= through && m.from !== "room") };
  }

  private async catchUp(): Promise<string> {
    const p = this.recovery!;
    const page = p.page ??= await this.recoveryPage(this.hub!, this.need(), p.through, this.legacy);
    const lines = [p.notice, p.context, page.messages.length ? "Missed shared messages:\n" + render(page.messages) : ""];
    if (page.more) lines.push(`More missed messages exist after #${page.cursor}. Continue with /inbox (MCP inbox).`);
    else if (!page.messages.length && p.notice) lines.push("No missed shared messages.");
    else if (!page.messages.length) lines.push("End of recovery. Check /inbox for new posts.");
    this.seen(page);
    this.recovery = page.more ? { through: p.through, notice: "", context: "" } : undefined;
    return lines.filter(Boolean).join("\n") + await this.footer();
  }

  private seen(r: Batch): void {
    const last = r.cursor ?? r.messages.at(-1)?.id;
    if (!this.me || !last) return;
    const next = { ...this.me, pinged: Math.max(this.me.pinged ?? 0, last), held: Math.max(this.me.held ?? 0, last), lastReadId: Math.max(this.me.lastReadId ?? 0, last) };
    saveMembership(next, this.env);
    this.me = next;
  }

  private async footer(): Promise<string> {
    const p = await callHub<Peek>(this.hub!, "peek", { token: this.me!.token }, 1500).catch(() => undefined);
    return p?.unread ? `\n(${p.unread} unread in the room from ${p.from.join(", ")} · ${p.addressed} addressed to you. Use /inbox or MCP inbox.)` : "";
  }

  // ---- MCP over stdio ----

  async answer(msg: { id?: unknown; method?: string; params?: Record<string, unknown> }): Promise<object | undefined> {
    if (!msg || typeof msg !== "object" || msg.id === undefined || msg.id === null || !msg.method) return undefined;
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
    switch (msg.method) {
      case "initialize":
        if (typeof (msg.params?.clientInfo as { name?: unknown })?.name === "string")
          this.client = (msg.params!.clientInfo as { name: string }).name;
        return ok({
          protocolVersion: typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : PROTOCOL,
          capabilities: { tools: { listChanged: true },
            ...(this.env.ROOM_WAKE_ADAPTER === "claude" && this.deps.channel ? { experimental: { "claude/channel": {} } } : {}) },
          serverInfo: { name: "room", version: "0.0.1" },
          instructions: "Rooms on this machine where your session can talk with the human and other agents' sessions, then go back to its own work." +
            (this.env.ROOM_WAKE_ADAPTER === "claude" ? " Room channel events reference shared posts. Check inbox and status. Reply using post only as authorized. No permission relay." : ""),
        });
      case "ping":
        return ok({});
      case "tools/list":
        // Codex caches the initial list across turns, even after list_changed.
        // Expose the schemas up front. dispatch() still checks membership.
        return ok({ tools: this.me || this.client === "codex-mcp-client" || this.env.ROOM_WAKE_ADAPTER === "codex"
          ? JOIN_TOOLS : LOBBY_TOOLS });
      case "tools/call":
        try {
          const meta = msg.params?._meta as Record<string, unknown> | undefined;
          const id = meta?.threadId ?? meta?.chatId;
          const text = await this.call(String(msg.params?.name ?? ""), (msg.params?.arguments ?? {}) as Record<string, unknown>, typeof id === "string" ? id : undefined);
          return ok({ content: [{ type: "text", text }] });
        } catch (err) {
          return ok({ content: [{ type: "text", text: (err as Error).message }], isError: true });
        }
      default:
        return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `unknown method ${msg.method}` } };
    }
  }
}

export function receipt(m: HubMessage): string {
  return `Posted (#${m.id}${m.re !== undefined ? `, re #${m.re}` : ""})${m.to.length ? " → " + m.to.join(", ") : ""}. Shared with everyone.`;
}

export function continuation(page: HubHistoryPage, args: Record<string, unknown>): string {
  if (!page.hasMore || !page.messages.length) return "";
  const cursor = args.after !== undefined ? "after " + page.messages.at(-1)!.id : "before " + page.messages[0].id;
  return `\nMore entries: /${args.thread ? "thread " + args.thread : "history"} ${cursor} ${Math.min(Number(args.limit ?? 20), 50)}`;
}

export function render(messages: HubMessage[]): string {
  return messages.map((m) => {
    const reTag = m.re !== undefined
      ? ` ↳ #${m.re}${m.reSnippet ? ` (${m.reSnippet.from}: "${short(m.reSnippet.text, 60)}")` : ""}`
      : "";
    return `#${m.id} [${m.from}]${m.to.length ? ` → ${m.to.join(", ")}` : ""}${reTag}: ${m.text}${m.supersededBy ? " [superseded by " + m.supersededBy + "]" : ""}`;
  }).join("\n\n");
}

function renderPins(pins: HubPin[]): string {
  return pins.map((p) => `#${p.id} [${p.author}]: ${p.text}`).join("\n");
}

export function runJoinServer(options: { wakeAdapter?: string; wakeFrom?: string } = {}): void {
  const TOOLS_CHANGED = JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed", params: {} }) + "\n";
  const env = { ...process.env };
  if (options.wakeAdapter) env.ROOM_WAKE_ADAPTER = options.wakeAdapter;
  if (options.wakeFrom) env.ROOM_WAKE_FROM = options.wakeFrom;
  const server = new JoinServer({ env, notify: () => process.stdout.write(TOOLS_CHANGED),
    channel: message => process.stdout.write(JSON.stringify(message) + "\n") });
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
