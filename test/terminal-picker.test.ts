import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { completionAt, insertChoice, mentionHints, needsRoster, tokenAt, type InputMember } from "../src/ui/completion.js";
import { pickerMembers, receiptDuration } from "../src/ui/delivery.js";
import { DraftPrompt, styledDraft } from "../src/ui/draft.js";
import { TerminalNames } from "../src/ui/names.js";
import { LineSource } from "../src/ui/repl.js";
import { sanitizeForTerminal } from "../src/ui/terminal.js";
import { speakerGaps } from "../src/hub/draft.js";

const members = [{ name: "Claude", colour: 173 }, { name: "Mac-Coding", joined: true }, { name: "QA.1", joined: true }];
const names = (text: string, mode: "native" | "host" | "attach" | "join") =>
  completionAt(text, text.length, mode, members)?.choices.map(c => c.name);

describe("Room draft matching", () => {
  it("keeps offline names unselectable and never autocompletes @Al to a broadcast", () => {
    const roster = [{ name: "Alice", offline: true }];
    const match = completionAt("@Al", 3, "host", roster)!;
    expect(match.notice).toContain("reconnect to mention @Alice");
    expect(match.choices).toEqual([]);
    expect(completionAt("@all", 4, "host", roster)?.exact).toBe(true);
    expect(needsRoster("a@b.com", 7)).toBe(false);
    expect(needsRoster("\x60@QA.1\x60", 7)).toBe(false);
  });

  it("shows compact, safe direct status hints, only for the matching post or drafted names", () => {
    const base = { unread: 0, addressed: 0, contact: "", waiting: false };
    const roster = pickerMembers([
      { ...base, name: "QA.1", delivery: { id: 7, cursorPassed: true }, wake: { adapter: "test", state: "listening", last: { id: 7, outcome: "failed" } } },
      { ...base, name: "Coding", delivery: { id: 8, cursorPassed: false }, wake: { adapter: "test", state: "registered", last: { id: 8, outcome: "\x1b[2J" } } },
      { ...base, name: "Bad\nName" },
    ]);
    expect(roster).toHaveLength(2);
    expect(mentionHints("@qa.1. @QA.1 \x60@Coding\x60", roster)).toMatchObject([
      { name: "@QA.1", description: "joined · listening · #7 read · wake failed" },
    ]);
    expect(mentionHints("", roster, 8)).toMatchObject([{ name: "@Coding", description: "joined · registered · #8 unread" }]);
    expect(mentionHints("", roster, 11)).toEqual([]);
  });

  it("filters the live room roster case-insensitively, respecting name boundaries and single recipients", () => {
    expect(names("Thanks, @", "host")).toEqual(["@Claude", "@Mac-Coding", "@QA.1", "@all"]);
    expect(names("@mAc-", "native")).toEqual(["@Mac-Coding"]);
    expect(names("/post @claude, @qa.", "join")).toEqual(["@QA.1"]);
    expect(names("/wake @", "host")).not.toContain("@all");
    expect(names("/assign @", "native")).not.toContain("@all");
    for (const s of ["me@QA", "see /st", "/tmp/path", "a/@Mac", "`@Cl", "```js\n@Mac", "x@@", "@Claude!"])
      expect(tokenAt(s, s.length)).toBeUndefined();
  });

  it("replaces only the current token and preserves punctuation, whitespace, and Unicode", () => {
    const line = "👩‍💻 @cla @MaC-nope, this";
    const match = completionAt(line, line.indexOf("C-nope"), "native", members)!;
    const result = insertChoice(line, match, match.choices[0]);
    expect(result.value).toBe("👩‍💻 @cla @Mac-Coding, this");
    expect(result.cursor).toBe(result.value.indexOf(","));
    const dotted = completionAt("@Cl. Next", 3, "host", members)!;
    expect(insertChoice("@Cl. Next", dotted, dotted.choices[0]).value).toBe("@Claude. Next");
  });

  it("lists only operations available in the selected terminal and prioritizes exact matches", () => {
    expect(names("/re", "host")?.[0]).toBe("/re");
    expect(names("/q", "native")).toContain("/quit");
    expect(names("/q", "join")).toContain("/leave");
    expect(names("/", "host")).toContain("/hold");
    expect(names("/", "attach")).not.toContain("/hold");
    expect(names("/", "attach")).not.toContain("/wake");
    expect(names("/", "join")).toContain("/inbox");
    expect(names("/", "join")).not.toContain("/auto");
    expect(names("/", "native")).not.toContain("/inbox");
  });

  it("keeps ANSI out of submitted drafts, with command highlights and roster colors", () => {
    const colors = new TerminalNames(true);
    colors.add("Mac-Coding", 159);
    const line = "/re 8 @Mac-Coding hello";
    const styled = styledDraft(line, line.length, "host", colors);
    expect(styled).toContain("\x1b[1;33m/re");
    expect(styled).toContain("\x1b[1;38;5;159m@Mac-Coding");
    expect(sanitizeForTerminal(styled)).toBe(line);
    expect(styledDraft(line, line.length, "native", new TerminalNames(false))).toBe(line);
    expect(styledDraft("x@y \u001b[2J", 4, "join", colors)).toBe("x@y ");
  });

  it("leaves one blank line for a change of speaker", () => {
    const gap = speakerGaps();
    expect(["room", "A", "A", "room", "B", "C", "C"].map(gap)).toEqual(["", "", "", "", "\n", "\n", ""]);
  });
});

const prompts: DraftPrompt[] = [];
afterEach(() => {
  for (const p of prompts.splice(0)) p.rl.close();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
function terminal(tty = true, read: () => InputMember[] | Promise<InputMember[]> = () => members, colour = true) {
  // Node reads TERM directly when deciding how to interpret control keys.
  vi.stubEnv("TERM", "xterm-256color");
  const stdin = Object.assign(new PassThrough(), {
    isTTY: tty, isRaw: false, setRawMode(raw: boolean) { this.isRaw = raw; return this; },
  });
  const stdout = Object.assign(new PassThrough(), { isTTY: tty, columns: 80, rows: 18 });
  let output = "";
  stdout.on("data", chunk => { output += chunk.toString(); });
  const roster = vi.fn(read);
  const editor = new DraftPrompt("native", new TerminalNames(colour), roster, "> ",
    { stdin, stdout } as unknown as NodeJS.Process);
  prompts.push(editor);
  const sent: string[] = [];
  editor.rl.on("line", line => sent.push(line));
  const frame = () => output.split("\x1b[J").at(-1)!;
  const type = async (input: string) => { stdin.write(input); await new Promise(resolve => setImmediate(resolve)); };
  return { stdin, stdout, editor, sent, type, frame, roster };
}

describe("readline picker", () => {
  it("selects the first seat on open, follows a selection across roster refreshes and keeps receipts out of the draft", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    let current: InputMember[] = members;
    const { editor, type, sent, frame, roster } = terminal(true, () => current, false);
    editor.prompt();
    await type("@");
    expect(frame()).toContain("› @Claude");
    await type("\x1b[B");
    current = [{ name: "Mac-Coding", deliveryId: 8, status: { description: "#8 unread · wake queued", tone: 77 } }, ...members.slice(0, 1)];
    vi.advanceTimersByTime(1000);
    expect(frame()).toContain("› @Mac-Coding  ● #8 unread · wake queued");
    await type("\thello");
    expect(frame()).toContain("● #8 unread");
    await type("\r");
    expect(sent).toEqual(["@Mac-Coding hello"]);
    current = [{ name: "Mac-Coding", deliveryId: 9, status: { description: "#9 unread", tone: 77 } }];
    editor.posted({ id: 9, to: ["Mac-Coding"] });
    editor.prompt();
    expect(frame()).toContain("#9 unread");
    current[0] = { ...current[0], status: { description: "#9 read · reply #10", tone: 77 } };
    vi.advanceTimersByTime(1000);
    expect(frame()).toContain("#9 read · reply #10");
    vi.advanceTimersByTime(receiptDuration);
    expect(frame()).not.toContain("#9");
    roster.mockClear();
    vi.advanceTimersByTime(1000);
    expect(roster).not.toHaveBeenCalled();
  });

  it("removes stale options on remote failure and recovers without initially focusing @all", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let fail = false;
    const { editor, type, frame } = terminal(true, async () => {
      if (fail) throw new Error("offline");
      return members;
    }, false);
    editor.prompt();
    await type("@");
    expect(frame()).toContain("› @Claude");
    fail = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(frame()).toContain("Roster unavailable");
    expect(frame()).not.toContain("@all");
    fail = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(frame()).toContain("› @Claude");
  });

  it("preserves selection across incoming output and submits the completed text once", async () => {
    const { editor, type, sent, frame, stdin } = terminal();
    editor.prompt();
    await type("ask @");
    expect(frame()).toContain("Mention 1–4");
    await type("\x1b[B");
    expect(editor.writeAbove("new post\n")).toBe(true);
    expect(frame()).toContain("@Mac-Coding");
    await type("\t");
    expect(editor.rl.line).toBe("ask @Mac-Coding ");
    expect(sent).toEqual([]);
    await type("ready\r");
    expect(sent).toEqual(["ask @Mac-Coding ready"]);
    editor.rl.close();
    expect(stdin.isRaw).toBe(false);
    expect(stdin.listenerCount("keypress")).toBe(0);
  });

  it("dismisses with a standalone meta-Escape and edits mid-draft without changing the suffix", async () => {
    const { editor, type, sent, frame, stdin } = terminal();
    editor.prompt();
    await type("/st");
    expect(frame()).toContain("/status");
    stdin.emit("keypress", undefined, { name: "escape", meta: true });
    expect(frame()).not.toContain("choose");
    expect(editor.rl.line).toBe("/st");
    await type("\x15@Ma please");
    await type("\x01\x1b[C\x1b[C\x1b[C\t");
    expect(editor.rl.line).toBe("@Mac-Coding please");
    await type("now \r");
    expect(sent).toEqual(["@Mac-Coding now please"]);
  });

  it("separates completion from execution and keeps up-arrow history when dismissed", async () => {
    const { editor, type, sent } = terminal();
    editor.prompt();
    await type("/sta\r");
    expect(sent).toEqual([]);
    expect(editor.rl.line).toBe("/status ");
    await type("\r");
    editor.prompt();
    await type("\x1b[A");
    expect(editor.rl.line).toBe("/status ");
    await type("\x15/who\r");
    expect(sent).toEqual(["/status ", "/who"]);
  });

  it("suspends suggestions during a permission question and restores the draft", async () => {
    const { editor, stdout, type, frame } = terminal();
    const lines = new LineSource(editor.rl, stdout, editor);
    const human = lines.ask("Human> ", true, true);
    await type("@Ma");
    const perm = lines.ask("Allow? ", false);
    await type("/");
    expect(frame()).not.toContain("Commands 1");
    await type("\x15d\r");
    expect(await perm).toBe("d");
    expect(editor.rl.line).toBe("@Ma");
    await type("\tgo\r");
    expect(await human).toBe("@Mac-Coding go");
  });

  it("does not interpret input on pipes or start roster requests", async () => {
    const { sent, type, roster, frame } = terminal(false);
    await type("/st\n@Ma\tgo\n");
    expect(sent).toEqual(["/st", "@Ma\tgo"]);
    expect(roster).not.toHaveBeenCalled();
    expect(frame()).toBe("");
  });
});
