import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Room } from "../src/room.js";
import type { Skill } from "../src/skills.js";
import { browseSkillsInRepl } from "../src/ui/skill-picker.js";
import { skillTextRows } from "../src/ui/skill-text.js";
import { LineSource, ReplUI, runRepl } from "../src/ui/repl.js";
import { App } from "../src/ui/tui/app.js";
import { TuiStore } from "../src/ui/tui/store.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const tick = () => new Promise((resolve) => setTimeout(resolve, 30));
const strip = (text: string | undefined) => (text ?? "").replace(/\u001b\[[0-9;]*m/g, "");

function skills(count: number): Skill[] {
  const root = mkdtempSync(join(tmpdir(), "room-skill-picker-"));
  roots.push(root);
  return Array.from({ length: count }, (_, i) => {
    const name = `skill-${String(i).padStart(2, "0")}`;
    const dir = join(root, name);
    mkdirSync(dir);
    writeFileSync(join(dir, "SKILL.md"), Array.from({ length: 30 }, (_, n) => `${name} instruction ${n}`).join("\n"));
    return { name, description: `Description of ${name}`, harness: "codex", dir };
  });
}

describe("/skills terminal browsers", () => {
  it("traverses the same topics in the TUI and REPL without reading until selection", async () => {
    const all = skills(3).map((s, i) => ({ ...s, category: ["game/audio", "game/input", "writing/files"][i] }));
    const ui = render(<App store={new TuiStore()} human="Human" room="r" seats={() => []} flags={() => []} onSubmit={() => {}} skills={() => all} />);
    const type = async (text: string) => { ui.stdin.write(text); await tick(); };
    await tick();
    await type("/skills");
    await type("\r");
    expect(strip(ui.lastFrame())).toContain("game/");
    expect(strip(ui.lastFrame())).not.toContain("skill-00");
    await type("\r");
    expect(strip(ui.lastFrame())).toContain("input/");
    await type("\u001b[B");
    await type("\r");
    expect(strip(ui.lastFrame())).toContain("game/input");
    expect(strip(ui.lastFrame())).not.toContain("instruction 0");
    await type("\r");
    expect(strip(ui.lastFrame())).toContain("skill-01 instruction 0");
    await type("\u001b");
    await type("\u001b");
    expect(strip(ui.lastFrame())).toContain("› input/");
    ui.unmount();
    const responses = ["2", "1", "q", "b", "b", "q"];
    const lines: string[] = [];
    const room = { skillLibrary: { active: all } } as unknown as Room;
    await browseSkillsInRepl(room, "/skills --path game", async () => responses.shift() ?? null, line => lines.push(line));
    expect(lines.join("\n")).toContain("skill-01 instruction 0");
    expect(lines.join("\n")).not.toContain("skill-00 instruction");
    expect(lines.join("\n")).toContain("writing/");
  });

  it("keeps the TUI list bounded, filters while typing, and pages selected instructions", async () => {
    const all = skills(24);
    const store = new TuiStore();
    store.seatEvent("busy", { type: "text", text: "LIVE_SEAT_TEXT\n".repeat(25) });
    const sent: string[] = [];
    const ui = render(<App store={store} human="Corina" room="r" seats={() => []} flags={() => []} onSubmit={(text) => sent.push(text)} skills={() => all} />);
    await tick();
    ui.stdin.write("/skills");
    await tick();
    ui.stdin.write("\r");
    await tick();
    let frame = strip(ui.lastFrame());
    expect(frame).toContain("Skills in this room");
    expect(frame).not.toContain("LIVE_SEAT_TEXT");
    expect(frame).toContain("1–8 shown");
    expect(frame).toContain("skill-07");
    expect(frame).not.toContain("skill-08");
    expect(sent).toEqual([]);

    ui.stdin.write("\u001b[A");
    await tick();
    frame = strip(ui.lastFrame());
    expect(frame).toContain("17–24 shown");
    expect(frame).toContain("skill-23");
    ui.stdin.write("\r");
    await tick();
    expect(strip(ui.lastFrame())).toContain("skill-23 instruction 0");
    expect(strip(ui.lastFrame())).not.toContain("skill-23 instruction 29");
    ui.stdin.write("\u001b[6~");
    await tick();
    expect(strip(ui.lastFrame())).toContain("skill-23 instruction 9");
    ui.stdin.write("\u001b");
    await tick();
    ui.stdin.write("skill-04");
    await tick();
    frame = strip(ui.lastFrame());
    expect(frame).toContain("1 match");
    expect(frame).toContain("skill-04");
    expect(frame).not.toContain("skill-23");

    const decision = store.ask({ seat: "codex", sessionId: "s", toolCallId: "t", title: "Edit", options: [] });
    await tick();
    expect(strip(ui.lastFrame())).toContain("? codex wants: Edit");
    ui.stdin.write("d");
    expect(await decision).toBe("deny");
    await tick();
    expect(strip(ui.lastFrame())).toContain("1 match");
    ui.stdin.write("\u001b");
    await tick();
    expect(strip(ui.lastFrame())).toContain("Corina>");
    expect(strip(ui.lastFrame())).toContain("LIVE_SEAT_TEXT");
    ui.unmount();
  });

  it("can page through every character of a long instruction paragraph", async () => {
    const all = skills(1);
    const longLine = "A".repeat(2200);
    const paragraph = longLine + "\nEND_OF_LONG_INSTRUCTION";
    writeFileSync(join(all[0].dir, "SKILL.md"), paragraph);
    const rows = skillTextRows(longLine, 80);
    expect(rows.every((row) => row.length <= 72)).toBe(true);
    expect(rows.join("")).toBe(longLine);
    const ui = render(<App store={new TuiStore()} human="Corina" room="r" seats={() => []} flags={() => []} onSubmit={() => {}} skills={() => all} />);
    await tick();
    ui.stdin.write("/skills");
    await tick();
    ui.stdin.write("\r");
    await tick();
    ui.stdin.write("\r");
    await tick();
    expect(strip(ui.lastFrame())).not.toContain("END_OF_LONG_INSTRUCTION");
    for (let i = 0; i < 4; i++) { ui.stdin.write("\u001b[6~"); await tick(); }
    expect(strip(ui.lastFrame())).toContain("END_OF_LONG_INSTRUCTION");
    ui.unmount();
  });

  it("browses six REPL rows at a time and reads selected instructions in pages", async () => {
    const all = skills(14);
    const room = { skillLibrary: { active: all } } as unknown as Room;
    const answers = ["n", "2", "n", "n", "q", "q"];
    const output: string[] = [];
    await browseSkillsInRepl(room, "/skills", async () => answers.shift() ?? null, (line) => output.push(line));
    const first = output.slice(0, output.indexOf("Choose 1–6, n/p page, type a search, or q close."));
    expect(first).toHaveLength(7);
    expect(first.join("\n")).toContain("skill-05");
    expect(first.join("\n")).not.toContain("skill-06");
    expect(output.join("\n")).toContain("skill-07 instruction 0");
    expect(output.join("\n")).toContain("skill-07 instruction 19");
  });

  it("consumes a queued close command after a pasted /skills in the REPL", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const rl = createInterface({ input, output, terminal: true });
    const lines = new LineSource(rl, output);
    const room = { opts: { name: "r", human: "Corina", seats: [] }, skillLibrary: { active: [] } } as unknown as Room;
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const done = runRepl(room, lines, new ReplUI(lines, false));
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      input.write("/skills\nq\n/quit\n");
      await Promise.race([done, new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error("queued q was not consumed")), 1000); })]);
    } finally {
      if (timeout) clearTimeout(timeout);
      stdout.mockRestore();
      rl.close();
      input.end();
    }
  });
});
