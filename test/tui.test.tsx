/** The TUI's store, and the Ink app rendered to a string frame. */
import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import { shortPath } from "../src/ui/render.js";
import { App } from "../src/ui/tui/app.js";
import { TuiStore } from "../src/ui/tui/store.js";
import { inputSpans } from "../src/ui/tui/input.js";
import { SLASH_COMMANDS } from "../src/commands.js";

const tick = () => new Promise((r) => setTimeout(r, 30));
const SGR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
const strip = (s: string | undefined) => (s ?? "").replace(SGR, "");

describe("TuiStore", () => {
  it("renders a pass as dim room activity rather than an agent message", async () => {
    const store = new TuiStore();
    store.pass("codex");
    expect(store.finished[0]).toMatchObject({ kind: "pass", seat: "codex", parts: [{ text: "codex: PASS" }] });
    const ui = render(<App store={store} human="Corina" room="r" seats={() => []} flags={() => []} onSubmit={() => {}} />);
    await tick();
    const frame = strip(ui.lastFrame());
    expect(frame).toContain("codex: PASS");
    expect(frame).not.toContain("[pass]");
    ui.unmount();
  });
  it("keeps provenance dim without dimming the skill title", () => {
    const store=new TuiStore();
    store.info([{text:"✓ pdf — Read PDFs"},{text:"    from claude / vendor",dim:true}]);
    expect(store.finished[0].parts[0]).toMatchObject({text:"✓ pdf — Read PDFs",dim:undefined});
    expect(store.finished[0].parts[1]).toMatchObject({text:"    from claude / vendor",dim:true});
  });
  it("retains every thinking chunk in brief and off modes, including finished turns", () => {
    const s = new TuiStore();
    const long = "A detailed thought. ".repeat(30);
    s.seatEvent("claude", { type: "thought", text: long });
    s.seatEvent("claude", { type: "thought", text: "The ending matters." });
    s.seatEvent("claude", { type: "stop", stopReason: "end_turn" });
    expect(s.finished[0].parts).toEqual([{ type: "thought", text: long + "The ending matters." }]);
    s.thoughts = "off";
    s.seatEvent("grok", { type: "thought", text: "Still available through Ctrl+E." }, true);
    expect(s.live.get("grok#bg")!.parts[0]).toEqual({ type: "thought", text: "Still available through Ctrl+E." });
  });

  it("keeps a seat's turn live while it runs, then moves it to scrollback in one piece", () => {
    const s = new TuiStore();
    s.seatEvent("grok", { type: "thought", text: "checking the parser before I answer" });
    s.seatEvent("grok", { type: "tool_call", id: "1", title: "Read parser.ts", kind: "read" });
    s.seatEvent("grok", { type: "tool_update", id: "1", status: "completed", content: [{ type: "text", text: "export {}" }] });
    s.seatEvent("grok", { type: "text", text: "It is fine." });
    expect(s.live.size).toBe(1);
    expect(s.doing.get("grok")).toBe("writing…");
    s.seatEvent("grok", { type: "stop", stopReason: "end_turn" });
    expect(s.live.size).toBe(0);
    expect(s.doing.has("grok")).toBe(false);
    expect(s.finished.at(-1)!.parts).toEqual([
      { type: "thought", text: "checking the parser before I answer" },
      { type: "tool", line: "· Read parser.ts → export {} #1" },
      { type: "text", text: "It is fine." },
    ]);
  });

  it("keeps a background seat's block apart from the same seat's foreground", () => {
    const s = new TuiStore();
    s.seatEvent("grok", { type: "text", text: "bg work" }, true);
    s.seatEvent("claude", { type: "text", text: "fg reply" });
    expect([...s.live.keys()]).toEqual(["grok#bg", "claude"]);
    expect(s.live.get("grok#bg")!.bg).toBe(true);
    expect(s.doing.get("grok")).toBe("writing (bg)");
  });

  it("queues questions and answers them in order", async () => {
    const s = new TuiStore();
    const req = (seat: string) => ({ seat, sessionId: "s", toolCallId: "t", title: "Edit x", kind: "edit", options: [] });
    const first = s.ask(req("a"));
    const second = s.ask(req("b"));
    expect(s.asks.map((a) => a.req.seat)).toEqual(["a", "b"]);
    s.asks[0].resolve("allow");
    expect(await first).toBe("allow");
    s.asks[0].resolve("deny");
    expect(await second).toBe("deny");
    expect(s.asks).toEqual([]);
  });
});

describe("TUI app", () => {
  const chips = () => [
    { name: "claude", colour: 173, benched: false, background: false },
    { name: "grok", colour: 15, benched: false, background: true },
  ];

  it("shows scrollback, live seats, what each seat is doing, and the input", async () => {
    const s = new TuiStore();
    s.human("Corina", "hi both");
    s.seatEvent("claude", { type: "text", text: "Hello!" });
    s.seatEvent("claude", { type: "stop", stopReason: "end_turn" });
    s.seatEvent("grok", { type: "tool_call", id: "1", title: "Execute `pnpm test`", kind: "execute" }, true);
    const ui = render(<App store={s} human="Corina" room="room main" seats={chips} flags={() => ["auto"]} onSubmit={() => {}} />);
    await tick();
    const frame = strip(ui.lastFrame());
    expect(frame).toContain("Corina> hi both");
    expect(frame).toMatch(/claude\s*\nHello!/);
    expect(frame).toContain("grok (background) …");
    expect(frame).toContain("· Execute `pnpm test` #1");
    expect(frame).toContain("○ claude idle");
    expect(frame).toContain("● grok (bg) · Execute `pnpm test`");
    expect(frame).toContain("auto");
    ui.unmount();
  });

  it("swaps the input for a question bar, answered with one key", async () => {
    const s = new TuiStore();
    const answer = s.ask({
      seat: "grok",
      sessionId: "s",
      toolCallId: "t",
      title: "Edit calc.py",
      kind: "edit",
      options: [],
      content: [{ type: "diff", path: "/x/.room/main/desks/grok/calc.py", oldText: "a - b\n", newText: "a + b\n" }],
    });
    const ui = render(<App store={s} human="Corina" room="room main" seats={chips} flags={() => []} onSubmit={() => {}} />);
    await tick();
    const frame = strip(ui.lastFrame());
    expect(frame).toContain("? grok wants: Edit calc.py [edit]");
    expect(frame).toContain("calc.py");
    expect(frame).not.toContain("/x/.room");
    expect(frame).toContain("-a - b");
    expect(frame).not.toContain("Corina>");
    ui.stdin.write("A");
    expect(await answer).toBe("allow_always");
    await tick();
    expect(strip(ui.lastFrame())).toContain("Corina>");
    ui.unmount();
  });

  it("shows a live roster, completed mention and confirmed delivery in Ink without changing submitted text", async () => {
    const got: string[] = [];
    let posted!: (post: { id: number; to: string[] }) => void;
    let id = 8;
    const roster = () => [
      { name: "claude", deliveryId: id, status: { description: "#" + id + " read · wake queued", tone: 77 } },
      { name: "Casey", offline: true },
    ];
    const ui = render(<App store={new TuiStore()} human="Corina" room="r" seats={chips} flags={() => []} roster={roster}
      watchPosts={show => { posted = show; return () => {}; }} onSubmit={text => got.push(text)} />);
    try {
      await tick();
      ui.stdin.write("@");
      await tick();
      expect(strip(ui.lastFrame())).toContain("› @claude  ● #8 read · wake queued");
      expect(strip(ui.lastFrame())).toContain("reconnect to mention @Casey");
      ui.stdin.write("\tgo");
      await tick();
      expect(strip(ui.lastFrame())).toContain("@claude  ● #8 read");
      ui.stdin.write("\r");
      await tick();
      expect(got).toEqual(["@claude go"]);
      expect(strip(ui.lastFrame())).not.toContain("#8");
      id = 9;
      posted({ id, to: ["claude"] });
      await tick();
      expect(strip(ui.lastFrame())).toContain("@claude  ● #9 read");
      ui.stdin.write("a");
      await tick();
      expect(strip(ui.lastFrame())).not.toContain("#9");
    } finally { ui.unmount(); }
  });

  it("sends typed lines on Enter", async () => {
    const got: string[] = [];
    const ui = render(<App store={new TuiStore()} human="Corina" room="r" seats={chips} flags={() => []} onSubmit={(t) => got.push(t)} />);
    await tick();
    ui.stdin.write("@grok look");
    await tick();
    ui.stdin.write("\r");
    await tick();
    expect(got).toEqual(["@grok look"]);
    ui.unmount();
  });

  it("picks native and joined participants in the same draft without sending on selection", async () => {
    const got: string[] = [];
    const store = new TuiStore();
    const seats = () => [...chips(), { name: "Mac-Coding", joined: true, benched: false, background: false }];
    const ui = render(<App store={store} human="Corina" room="r" seats={seats} flags={() => []} onSubmit={t => got.push(t)} />);
    await tick();
    ui.stdin.write("ask @");
    await tick();
    expect(strip(ui.lastFrame())).toContain("Mention 1–4");
    expect(strip(ui.lastFrame())).toContain("@Mac-Coding  joined");
    expect(strip(ui.lastFrame())).toContain("@all  everyone");
    store.posted("Mac-Coding", "incoming");
    await tick();
    for (const key of ["mAc", "\r", "@cl", "\t"]) { ui.stdin.write(key); await tick(); }
    expect(got).toEqual([]);
    expect(strip(ui.lastFrame())).toContain("Corina> ask @Mac-Coding @claude");
    ui.stdin.write("ready");
    await tick();
    ui.stdin.write("\r");
    await tick();
    expect(got).toEqual(["ask @Mac-Coding @claude ready"]);
    ui.unmount();
  });

  it("handles a batched arrow, Tab and text without posting a tab or completing a bracketed paste", async () => {
    const got: string[] = [];
    const ui = render(<App store={new TuiStore()} human="Operator" room="r" seats={chips} flags={() => []} onSubmit={t => got.push(t)} />);
    await tick();
    for (const key of ["hey @", "\x1b[B\tstatus", "\r", "\x1b[200~@cl\tstatus\x1b[201~", "\r"]) {
      ui.stdin.write(key);
      await tick();
    }
    expect(got).toEqual(["hey @grok status", "@cl\tstatus"]);
    ui.unmount();
  });

  it("filters all built-in commands, completes a selection, then submits plain text", async () => {
    const got: string[] = [];
    const ui = render(<App store={new TuiStore()} human="Corina" room="r" seats={chips} flags={() => []} onSubmit={(t) => got.push(t)} />);
    await tick();
    ui.stdin.write("/");
    await tick();
    expect(strip(ui.lastFrame())).toContain(`of ${SLASH_COMMANDS.length}`);
    expect(strip(ui.lastFrame())).toContain("/parallel");
    ui.stdin.write("\u001b[B");
    await tick();
    ui.stdin.write("\t");
    await tick();
    expect(strip(ui.lastFrame())).toContain("Corina> /sequential");
    expect(strip(ui.lastFrame())).not.toContain("Tab complete");
    expect(got).toEqual([]);
    ui.stdin.write("\r");
    await tick();
    expect(got).toEqual(["/sequential "]);
    ui.stdin.write("/comp");
    await tick();
    expect(strip(ui.lastFrame())).toContain("/compact <seat> [focus]");
    expect(strip(ui.lastFrame())).not.toContain("/parallel");
    ui.stdin.write("\r");
    await tick();
    expect(got).toHaveLength(1);
    expect(strip(ui.lastFrame())).toContain("Corina> /compact");
    ui.stdin.write("grok keep the parser");
    await tick();
    ui.stdin.write("\r");
    await tick();
    expect(got[1]).toBe("/compact grok keep the parser");
    ui.unmount();
  });

  it("pages through suggestions and dismisses them without changing the draft", async () => {
    const got: string[] = [];
    const ui = render(<App store={new TuiStore()} human="Corina" room="r" seats={chips} flags={() => []} onSubmit={(t) => got.push(t)} />);
    await tick();
    ui.stdin.write("/");
    await tick();
    // Up from the first item wraps to the last, exposing commands outside the first page.
    ui.stdin.write("\u001b[A");
    await tick();
    expect(strip(ui.lastFrame())).toContain("/quit");
    ui.stdin.write("\u001b");
    await tick();
    expect(strip(ui.lastFrame())).not.toContain("Tab complete");
    expect(strip(ui.lastFrame())).toContain("Corina> /");
    ui.stdin.write("parallel");
    await tick();
    ui.stdin.write("\r");
    await tick();
    expect(got).toEqual(["/parallel"]);
    ui.unmount();
  });

  it("Ctrl+E expands completed and streaming traces without altering the draft", async () => {
    const got: string[] = [];
    const s = new TuiStore();
    const long = "reasoning before the conclusion ".repeat(8);
    s.seatEvent("claude", { type: "thought", text: long });
    s.seatEvent("claude", { type: "thought", text: "COMPLETE TRACE END" });
    s.seatEvent("claude", { type: "stop", stopReason: "end_turn" });
    const ui = render(<App store={s} human="Corina" room="r" seats={chips} flags={() => []} onSubmit={(t) => got.push(t)} />);
    await tick();
    expect(strip(ui.lastFrame())).not.toContain("COMPLETE TRACE END");
    ui.stdin.write("@grok keep working");
    await tick();
    ui.stdin.write("\u0005");
    await tick();
    expect(strip(ui.lastFrame())).toContain("Thinking traces");
    expect(strip(ui.lastFrame())).toContain("COMPLETE TRACE END");
    s.seatEvent("grok", { type: "thought", text: "LIVE TRACE UPDATE" }, true);
    await tick();
    expect(strip(ui.lastFrame())).toContain("LIVE TRACE UPDATE");
    ui.stdin.write("\u0005");
    await tick();
    expect(strip(ui.lastFrame())).not.toContain("Thinking traces");
    ui.stdin.write("\r");
    await tick();
    expect(got).toEqual(["@grok keep working"]);
    ui.unmount();
  });

  it("scrolls long traces and keeps the input visible", async () => {
    const s = new TuiStore();
    const trace = Array.from({ length: 40 }, (_, i) => `trace line ${String(i).padStart(2, "0")}`).join("\n");
    s.seatEvent("claude", { type: "thought", text: trace });
    const ui = render(<App store={s} human="Corina" room="r" seats={chips} flags={() => []} onSubmit={() => {}} />);
    await tick();
    ui.stdin.write("\u0005");
    await tick();
    expect(strip(ui.lastFrame())).toContain("trace line 39");
    expect(strip(ui.lastFrame())).not.toContain("trace line 00");
    expect(strip(ui.lastFrame())).toContain("Corina>");
    for (let i = 0; i < 3; i++) { ui.stdin.write("\u001b[5~"); await tick(); }
    expect(strip(ui.lastFrame())).toContain("trace line 00");
    expect(strip(ui.lastFrame())).not.toContain("trace line 39");
    // While reading earlier lines, new chunks must not pull the viewport away.
    s.seatEvent("claude", { type: "thought", text: "\ntrace line 40" });
    await tick();
    expect(strip(ui.lastFrame())).toContain("trace line 00");
    for (let i = 0; i < 3; i++) { ui.stdin.write("\u001b[6~"); await tick(); }
    expect(strip(ui.lastFrame())).toContain("trace line 40");
    ui.unmount();
  });

  it("keeps a colored draft through a permission prompt and ignores control shortcuts as answers", async () => {
    const s = new TuiStore();
    const got: string[] = [];
    const ui = render(<App store={s} human="Corina" room="r" seats={chips} flags={() => []} onSubmit={(t) => got.push(t)} />);
    await tick();
    ui.stdin.write("@claude wait");
    await tick();
    const answer = s.ask({ seat: "grok", sessionId: "s", toolCallId: "t", title: "Edit", options: [] });
    await tick();
    ui.stdin.write("\u0005");
    ui.stdin.write("\u0001");
    await tick();
    expect(s.asks).toHaveLength(1);
    ui.stdin.write("d");
    expect(await answer).toBe("deny");
    await tick();
    expect(strip(ui.lastFrame())).toContain("Corina> @claude wait");
    ui.stdin.write("\r");
    await tick();
    expect(got).toEqual(["@claude wait"]);
    ui.unmount();
  });

  it("edits in the middle of a mention and preserves Unicode graphemes", async () => {
    const got: string[] = [];
    const ui = render(<App store={new TuiStore()} human="Corina" room="r" seats={chips} flags={() => []} onSubmit={(t) => got.push(t)} />);
    await tick();
    for (const key of ["@grok 👩‍💻", "\u001b[D", "\u001b[3~", "e\u0301", "\u007f", "ok", "\r"]) {
      ui.stdin.write(key);
      await tick();
    }
    expect(got).toEqual(["@grok ok"]);
    for (const key of ["@gok", "\u001b[D", "\u001b[D", "r", "\r"]) {
      ui.stdin.write(key);
      await tick();
    }
    expect(got[1]).toBe("@grok");
    ui.unmount();
  });
});

describe("input colors", () => {
  const members = [{ name: "claude", colour: 173 }, { name: "grok", colour: 15 }, { name: "custom", colour: 80 }];
  it("uses yellow for complete known commands and each member's actual color", () => {
    expect(inputSpans("/parallel", members)).toEqual([{ text: "/parallel", colour: "yellow" }]);
    expect(inputSpans("/q", members)).toEqual([{ text: "/q", colour: "yellow" }]);
    expect(inputSpans("/par", members)).toEqual([{ text: "/par" }]);
    expect(inputSpans("/parallel-extra", members)).toEqual([{ text: "/parallel-extra" }]);
    const text = "@claude hi @GROK! and @custom, @unknown";
    const spans = inputSpans(text, members);
    expect(spans.filter((s) => s.colour)).toEqual([
      { text: "@claude", colour: "ansi256(173)" },
      { text: "@GROK!", colour: "ansi256(15)" },
      { text: "@custom", colour: "ansi256(80)" },
    ]);
    expect(spans.map((s) => s.text).join("")).toBe(text);
  });
  it("leaves email addresses, code, and longer unknown names unhighlighted", () => {
    const text = "a@grok.com `@claude` ```\n@grok\n``` @grok-other /parallel";
    expect(inputSpans(text, members)).toEqual([{ text }]);
    expect(inputSpans("`@claude", members)).toEqual([{ text: "`@claude" }]);
  });
});

describe("shortPath", () => {
  it("reads a desk path relative to the desk", () => {
    expect(shortPath("/Users/c/p/.room/main/desks/grok/src/calc.py")).toBe("src/calc.py");
    expect(shortPath("/w/repo/a.ts", "/w/repo")).toBe("a.ts");
  });
});
