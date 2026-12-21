import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Room, type RoomUI } from "../src/room.js";
import { runCommand } from "../src/commands.js";
import { pickerMembers } from "../src/ui/delivery.js";
import { scanMentions } from "../src/scheduler.js";
import type { PermissionDecider, PermissionRequestView, Seat, SeatConfig, SeatEvent } from "../src/seat/types.js";

let dir: string;
afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

type Reply = string | ((prompt: string) => string | Promise<string>);

class ScriptSeat implements Seat {
  readonly name: string;
  prompts: string[] = [];
  constructor(
    readonly config: SeatConfig,
    private readonly script: Reply[],
    readonly decide?: PermissionDecider,
  ) {
    this.name = config.name;
  }
  async start() {
    return { loadSession: true, authMethods: [] };
  }
  async newSession() {
    return `${this.name}-s`;
  }
  async *prompt(text: string): AsyncIterable<SeatEvent> {
    this.prompts.push(text);
    const next = this.script.shift() ?? "[pass]";
    let reply = typeof next === "function" ? await next(text) : next;
    if (reply.startsWith("ASK:") && this.decide) {
      const answer = await this.decide({
        seat: this.name,
        sessionId: "s",
        toolCallId: "t",
        title: reply.slice(4),
        kind: "edit",
        options: [
          { optionId: "y", name: "Allow", kind: "allow_once" },
          { optionId: "n", name: "Deny", kind: "reject_once" },
        ],
      });
      reply = answer === "y" ? "edited" : "edit refused";
    }
    for (const word of reply.split(" ")) yield { type: "text", text: word + " " };
    yield { type: "stop", stopReason: "end_turn" };
  }
  async cancel() {}
  async stop() {}
  stderrTail() {
    return "";
  }
}

function makeUI(answers: Array<"allow" | "deny"> = []) {
  const ui: RoomUI & { asked: PermissionRequestView[]; lines: string[]; events: Array<[string, string]> } = {
    asked: [],
    lines: [],
    events: [],
    seatEvent(seat, ev) {
      this.events.push([seat, ev.type]);
    },
    async askHuman(req) {
      this.asked.push(req);
      return answers.shift() ?? "deny";
    },
    status(line) {
      this.lines.push(line);
    },
  };
  return ui;
}

const cfg = (name: string): SeatConfig => ({ name, adapter: "acp", command: "x" });

async function openRoom(scripts: Record<string, Reply[]>, ui = makeUI(), mode: "sequential" | "parallel" = "sequential") {
  dir = mkdtempSync(join(tmpdir(), "room-p3-"));
  const seats = Object.keys(scripts).map(cfg);
  const fakes = new Map<string, ScriptSeat>();
  const room = await Room.open({
    wake: "all",
    name: "p3",
    cwd: dir,
    seats,
    human: "Corina",
    ui,
    git: false,
    mode,
    makeSeat: (c, decide) => {
      const f = new ScriptSeat(c, scripts[c.name], decide);
      fakes.set(c.name, f);
      return f;
    },
  });
  await room.start();
  return { room, fakes, ui };
}

const speakers = (room: Room) => room.transcript.entries.filter((e) => e.kind !== "system").map((e) => `${e.from}:${e.kind}`);

describe("scanMentions", () => {
  it("finds known names anywhere, ignores code and glued @, keeps first-seen order", () => {
    const names = ["grok", "claude", "Corina"];
    expect(scanMentions("I agree. @Grok what do you think? cc @claude", names)).toEqual(["grok", "claude"]);
    expect(scanMentions("email me@grok.com and `@claude` in code\n```\n@grok\n```\n", names)).toEqual([]);
    expect(scanMentions("(@corina) over to you", names)).toEqual(["Corina"]);
    expect(scanMentions("@nobody here", names)).toEqual([]);
  });
});

describe("hand-offs", () => {
  it("directs replies by recorded author and leaves general posts quiet in addressed mode", async () => {
    const { room, fakes } = await openRoom({ a: ["one", "two", "three"], b: [], c: [] });
    try {
      await room.say("@a first");
      const first = room.transcript.last;
      await room.say("follow up", first);
      expect(fakes.get("a")!.prompts).toHaveLength(2);
      expect(fakes.get("b")!.prompts).toHaveLength(0);
      await room.say("@c redirect", first);
      await expect(room.say("@ghost redirect", first)).rejects.toThrow("Unresolved");
      const old = room.transcript.append("a", "message", "legacy post");
      await expect(room.say("which author?", old.id)).rejects.toThrow("no recorded identity");
      await room.say("operator note", first - 1);
      await runCommand(room, "/wake addressed", () => {});
      await room.say("context");
      await room.say("@all announcement");
      expect(fakes.get("a")!.prompts).toHaveLength(2);
      expect(fakes.get("b")!.prompts).toHaveLength(0);
      expect(fakes.get("c")!.prompts).toHaveLength(1);
      await room.wakeSeat("@A");
      expect(fakes.get("a")!.prompts[2]).toContain("[Corina]: context");
      expect(room.who()).toContain("direct · turn finished");
    } finally { await room.stop(); }
  });

  it("parks directed requests, coalesces unread bursts and discards withdrawn work before resume", async () => {
    const { room, fakes } = await openRoom({ a: ["@b continue"], b: [], c: [] });
    const command = async (text: string) => {
      const replies: string[] = [];
      const rounds: Promise<unknown>[] = [];
      await runCommand(room, text, line => replies.push(line), done => rounds.push(done));
      await Promise.all(rounds);
      return replies.join("\n");
    };
    try {
      await command("/wake pause");
      await room.say("note");
      await room.say("@a one");
      await room.say("@a two");
      const task = room.coordinate({ kind: "assign", owner: "c", text: "old" });
      await task.done;
      room.coordinate({ kind: "cancel", id: task.message.id, text: "withdraw" });
      expect(room.who()).toContain("wake acp paused");
      expect(pickerMembers(room.pickerRoster())[0].status?.description).toMatch(/wakes paused · #\d+ queued/);
      expect(room.queued).toEqual(["a"]);
      expect(room.roundRunning).toBe(false);
      expect(fakes.get("a")!.prompts).toHaveLength(0);
      expect(await command("/wake nobody")).toContain("Choose a seat");
      await command("/wake resume");
      expect(fakes.get("a")!.prompts).toHaveLength(1);
      expect(fakes.get("a")!.prompts[0]).toMatch(/one[\s\S]*two/);
      expect(fakes.get("b")!.prompts).toHaveLength(1);
      expect(fakes.get("c")!.prompts).toHaveLength(0);
      expect(await command("/wake @c")).toContain("Posted check-in");
      expect(fakes.get("c")!.prompts).toHaveLength(1);
      await command("/wake resume");
      expect(fakes.get("a")!.prompts).toHaveLength(1);
    } finally { await room.stop(); }
  });

  it("holds peer broadcasts in addressed mode and ignores code, self and quiet coordination actions", async () => {
    const { room, fakes } = await openRoom({ a: ["@all hello", "sample\n```ts\n@b", "@a me", "@c next"], b: [], c: [] });
    try {
      room.setWake("addressed");
      for (let i = 0; i < 4; i++) await room.wakeSeat("a");
      await room.coordinate({ kind: "work", text: "@b status" }).done;
      await room.coordinate({ kind: "hold", text: "@b wait", condition: "done" }).done;
      expect(fakes.get("a")!.prompts).toHaveLength(4);
      expect(fakes.get("b")!.prompts).toHaveLength(0);
      expect(fakes.get("c")!.prompts).toHaveLength(1);
    } finally { await room.stop(); }
  });

  it("does not replay paused work after cancellation or auto-retry a failed wake", async () => {
    const { room, fakes } = await openRoom({ a: [() => { throw new Error("authentication required"); }, "ready"] });
    try {
      await room.pauseWakes(true);
      await room.wakeSeat("a");
      await room.cancel();
      await room.pauseWakes(false);
      expect(fakes.get("a")!.prompts).toHaveLength(0);
      await room.wakeSeat("a");
      expect(room.who()).toContain("direct · failed");
      expect(pickerMembers(room.pickerRoster())[0].status?.description).toMatch(/benched · #\d+ failed$/);
      expect(room.benched.has("a")).toBe(true);
      await room.pauseWakes(true);
      await room.pauseWakes(false);
      expect(fakes.get("a")!.prompts).toHaveLength(1);
      await room.wakeSeat("a");
      expect(room.who()).toContain("direct · turn finished");
    } finally { await room.stop(); }
  });

  it("dispatches a wake received during a harness command once that command finishes", async () => {
    let unblock!: () => void;
    const gate = new Promise<void>(resolve => unblock = resolve);
    const { room, fakes } = await openRoom({ a: [async () => { await gate; return "compacted"; }, "caught up"] });
    try {
      const command = room.seatCommand("a", "compact");
      const follow = room.wakeSeat("a");
      const id = room.transcript.last;
      expect(room.queued).toEqual(["a"]);
      unblock();
      await Promise.all([command, follow]);
      const prompt = fakes.get("a")!.prompts[1];
      expect(prompt).toContain(`#${id} [Corina]`);
      expect(prompt.indexOf(`direct post #${id}`)).toBeGreaterThan(prompt.indexOf(`#${id} [Corina]`));
    } finally { unblock(); await room.stop(); }
  });
  it("a seat's tag joins the end of the queue: what the human asked for is answered first", async () => {
    const { room, ui } = await openRoom({ a: ["@c what do you think?"], b: ["b here"], c: ["c answering a"] });
    await room.say("@a @b go");
    expect(speakers(room)).toEqual(["Corina:message", "a:message", "b:message", "c:message"]);
    expect(ui.lines).toContain("a → c");
  });

  it("a tag for a seat already queued does not queue it twice", async () => {
    const { room, fakes } = await openRoom({ a: ["@b over to you"], b: ["b once"] });
    await room.say("@a @b go");
    expect(fakes.get("b")!.prompts.length).toBe(1);
  });

  it("an untagged message wakes whoever spoke last; @all wakes everyone", async () => {
    const { room, fakes } = await openRoom({ a: ["a first", "a again"], b: ["b first", "b again"] });
    room.setWake("last");
    await room.say("@b hi");
    await room.say("and a follow-up");
    expect(speakers(room).slice(-2)).toEqual(["Corina:message", "b:message"]);
    expect(fakes.get("a")!.prompts.length).toBe(0);
    await room.say("@all everyone?");
    expect(fakes.get("a")!.prompts.length).toBe(1);
  });

  it("asking for the human is announced but does not cut the other seats off", async () => {
    const { room, ui } = await openRoom({ a: ["@Corina your call"], b: ["b still runs"] });
    await room.say("go");
    expect(speakers(room)).toEqual(["Corina:message", "a:message", "b:message"]);
    expect(ui.lines).toContain("a asked for Corina");
  });

  it("a mention in the middle of a reply is a citation, not a hand-off", async () => {
    const { room } = await openRoom({
      a: ["Thinking about this.\nAs @c said earlier, the loop is fine.\nSo I agree with b."],
      b: ["b here"],
      c: ["c should not be pulled in"],
    });
    await room.say("@a @b go");
    expect(speakers(room)).toEqual(["Corina:message", "a:message", "b:message"]);
  });

  it("a mention on the last line is a hand-off", async () => {
    const { room } = await openRoom({ a: ["Some analysis.\nMore analysis.\n@c your turn."], b: ["b"], c: ["c answers"] });
    await room.say("@a @b go");
    expect(speakers(room)).toEqual(["Corina:message", "a:message", "b:message", "c:message"]);
  });

  it("two seats echoing short replies at each other are paused", async () => {
    const forever = Array.from({ length: 20 }, () => "@b your turn");
    const back = Array.from({ length: 20 }, () => "@a no, yours");
    const { room, ui } = await openRoom({ a: forever, b: back });
    await room.say("@a go");
    const turns = room.transcript.entries.filter((e) => e.kind === "message" && e.from !== "Corina").length;
    expect(turns).toBe(4);
    expect(ui.lines).toContain("b and a have been going back and forth; paused. @ either to continue");
  });

  it("a long exchange stops at the cap, and /cap +n lets it go on", async () => {
    const long = (who: string) => Array.from({ length: 20 }, (_, i) => `${"real analysis ".repeat(30)}${i}\n@${who} your turn`);
    const { room, ui } = await openRoom({ a: long("b"), b: long("a") });
    room.setCap(3);
    await room.say("@a go");
    const count = () => room.transcript.entries.filter((e) => e.kind === "message" && e.from !== "Corina").length;
    expect(count()).toBe(4);
    expect(ui.lines.some((l) => /held: 3 seat-to-seat wakes this thread \(\/cap \+10/.test(l))).toBe(true);
    const more = room.say("@b carry on");
    room.setCap(null, true);
    await more;
    await new Promise((r) => setTimeout(r, 50));
    expect(count()).toBeGreaterThan(5);
  });

  it("each human message starts a thread with its own allowance", async () => {
    const long = (who: string) => Array.from({ length: 40 }, (_, i) => `${"real analysis ".repeat(30)}${i}\n@${who} your turn`);
    const { room, ui } = await openRoom({ a: long("b"), b: long("a") });
    room.setCap(2);
    await room.say("@a first");
    await room.say("@a second");
    expect(ui.lines.filter((l) => /held: 2 seat-to-seat wakes/.test(l)).length).toBe(2);
  });
});

describe("passing", () => {
  it("a seat that passed is skipped on an empty continue until something new is said", async () => {
    const { room, fakes, ui } = await openRoom({ a: ["[pass]", "a now has something"], b: ["b speaks", "[pass]", "[pass]"] });
    await room.say("go"); // a passes, b speaks
    expect(speakers(room)).toEqual(["Corina:message", "a:pass", "b:message"]);
    await room.continueRound(); // b said something after a's pass, so a runs; b runs too
    expect(fakes.get("a")!.prompts.length).toBe(2);
    expect(speakers(room).slice(-2)).toEqual(["a:message", "b:pass"]);
    await room.continueRound(); // a spoke after b's pass, so b runs and passes again; a has nothing new? a spoke last, so a runs
    await room.continueRound(); // now both passed with nothing new
    expect(ui.lines.at(-1)).toMatch(/everyone passed/);
  });
});

describe("parallel mode", () => {
  it("every seat answers the same snapshot, then sees the others next round", async () => {
    const ui = makeUI();
    const { room, fakes } = await openRoom({ a: ["a first", "a second"], b: ["b first", "b second"] }, ui, "parallel");
    await room.say("hello");
    expect(fakes.get("a")!.prompts[0]).not.toContain("[b]:");
    expect(fakes.get("b")!.prompts[0]).not.toContain("[a]:");
    expect(fakes.get("b")!.prompts[0]).toContain("Parallel discussion round");
    expect(speakers(room)).toEqual(["Corina:message", "a:message", "b:message"]);
    await room.continueRound();
    expect(fakes.get("a")!.prompts[1]).toContain("[b]: b first");
    expect(fakes.get("b")!.prompts[1]).toContain("[a]: a first");
    // Both streamed at once; each seat's events stay its own.
    expect(new Set(ui.events.map(([s]) => s))).toEqual(new Set(["a", "b"]));
  });

  it("refuses edits without asking the human, and allows them again in sequential mode", async () => {
    const ui = makeUI(["allow"]);
    const { room } = await openRoom({ a: ["ASK:Write x.ts", "ASK:Write y.ts"] }, ui, "parallel");
    await room.say("edit something");
    expect(ui.asked.length).toBe(0);
    expect(room.transcript.entries.at(-1)?.text).toBe("edit refused");
    expect(ui.lines).toContain("[a] deny by room: Write x.ts");
    room.setRoomMode("sequential");
    await room.say("try again");
    expect(ui.asked.length).toBe(1);
    expect(room.transcript.entries.at(-1)?.text).toBe("edited");
  });

  it("hand-offs from a parallel batch run afterwards", async () => {
    const { room, fakes } = await openRoom({ a: ["@c please", "a done"], b: ["b", "b done"], c: ["c replying"] }, makeUI(), "parallel");
    await room.say("@a @b go");
    expect(speakers(room).sort()).toEqual(["Corina:message", "a:message", "b:message", "c:message"].sort());
    expect(speakers(room).indexOf("c:message")).toBeGreaterThan(speakers(room).indexOf("a:message"));
    // c was handed a's reply.
    expect(fakes.get("c")!.prompts[0]).toContain("[a]: @c please");
  });
});
