import { createInterface, emitKeypressEvents, type Interface, type Key } from "node:readline";
import { PassThrough } from "node:stream";
import { completionAt, insertChoice, isCommand, pageOf, tokenAt, type InputMember, type PromptMode } from "./completion.js";
import { TerminalNames } from "./names.js";
import { sanitizeForTerminal } from "./terminal.js";

type Roster = () => InputMember[] | Promise<InputMember[]>;
const up = (rows: number) => rows ? `\x1b[${rows}A` : "";
const right = (cols: number) => cols ? `\x1b[${cols}C` : "";

export function styledDraft(line: string, cursor: number, mode: PromptMode, names: TerminalNames): string {
  const plain = sanitizeForTerminal(line);
  if (!names.enabled || plain !== line) return plain;
  const token = tokenAt(line, cursor);
  const command = /^(\s*)(\/\S+)/.exec(line);
  const end = command && (isCommand(mode, command[2]) || token?.prefix.startsWith("/")) ? command[0].length : 0;
  const head = end ? command![1] + "\x1b[1;33m" + command![2] + "\x1b[22;39m" : "";
  if (token?.prefix === "@" && token.end === cursor)
    return head + names.highlight(line.slice(end, token.start)) + "\x1b[1;36m@\x1b[22;39m" + names.highlight(line.slice(cursor));
  return head + names.highlight(line.slice(end));
}

/** Readline retains editing, history and the actual string sent to Room. A
 * separate input stream lets the picker consume only its own navigation keys.
 * Pipes (including SSH control frames) never pass through this key handler. */
export class DraftPrompt {
  readonly rl: Interface;
  private readonly interactive: boolean;
  private paintPending = false;
  private active = false;
  private dismissed = false;
  private selected = 0;
  private members: InputMember[] = [];
  private poll?: NodeJS.Timeout;
  private fetching = false;
  private closed = false;
  private padded = false;

  constructor(
    private readonly mode: PromptMode,
    private readonly names: TerminalNames,
    private readonly roster: Roster,
    prompt = "> ",
    private readonly io: Pick<NodeJS.Process, "stdin" | "stdout"> = process,
  ) {
    const input = io.stdin;
    this.interactive = !!(input.isTTY && io.stdout.isTTY && process.env.TERM !== "dumb");
    if (!this.interactive) {
      this.rl = createInterface({ input, output: this.io.stdout, prompt, terminal: false });
      return;
    }
    const keys = new PassThrough();
    this.rl = createInterface({ input: keys, output: this.io.stdout, prompt, terminal: true });
    const raw = input.isRaw;
    input.setRawMode(true);
    emitKeypressEvents(input);
    const keypress = (text: string | undefined, key: Key) => this.handle(text, key);
    const end = () => this.rl.close();
    const resize = () => this.paint();
    input.on("keypress", keypress);
    input.once("end", end);
    this.io.stdout.on("resize", resize);
    input.resume();
    this.rl.on("line", () => this.suspend());
    this.rl.once("close", () => {
      this.suspend();
      this.closed = true;
      input.off("keypress", keypress);
      input.off("end", end);
      this.io.stdout.off("resize", resize);
      input.setRawMode(raw);
      input.pause();
      keys.destroy();
    });
  }

  prompt(): void {
    if (this.closed) return;
    this.active = this.interactive;
    this.rl.prompt(true);
    this.checkRoster();
    this.paint();
  }

  suspend(): void {
    this.active = false;
    this.selected = 0;
    this.dismissed = false;
    this.padded = false;
    this.stopPolling();
  }

  /** Clear the draft and suggestions together, then restore the original
   * caret after a complete incoming post or status update. */
  writeAbove(text: string, pad = true): boolean {
    if (!this.active) return false;
    const rows = this.rl.getCursorPos().rows + (this.padded ? 1 : 0);
    this.padded = pad && !!text.trim();
    this.io.stdout.write("\r" + up(rows) + "\x1b[J" + text + (text.endsWith("\n") ? "" : "\n") + (this.padded ? "\n" : ""));
    this.paint(true);
    return true;
  }

  private stopPolling() {
    clearInterval(this.poll);
    this.poll = undefined;
    this.members = [];
  }

  private checkRoster() {
    if (!this.active || !tokenAt(this.rl.line, this.rl.cursor)?.prefix.startsWith("@")) return this.stopPolling();
    if (!this.poll) {
      this.poll = setInterval(this.refresh, 1000);
      this.refresh();
    }
  }

  private refresh = () => {
    if (this.fetching || !this.active) return;
    const result = this.roster();
    if (Array.isArray(result)) {
      this.update(result);
      return;
    }
    this.fetching = true;
    const current = this.poll;
    void result.catch(() => []).then(members => {
      this.fetching = false;
      if (!this.closed && this.poll) {
        if (this.poll !== current) this.refresh();
        else this.update(members);
      }
    });
  };

  private update(members: InputMember[]) {
    if (JSON.stringify(this.members) === JSON.stringify(members)) return;
    this.members = members;
    for (const m of members) this.names.add(m.name, m.colour);
    this.selected = 0;
    this.paint();
  }

  private match() {
    if (this.dismissed) return;
    const match = completionAt(this.rl.line, this.rl.cursor, this.mode, this.members);
    if (match?.choices.length && !(this.fetching && !this.members.length && match.prefix.startsWith("@"))) return match;
  }

  private handle(text: string | undefined, key: Key) {
    const rl = this.rl;
    if (!this.active) return rl.write(text, key);
    const enter = key.name === "return" || key.name === "enter";
    const match = enter || key.name === "up" || key.name === "down" || key.name === "tab" ? this.match() : undefined;
    // Node reports a standalone Esc with meta=true.
    if (key.name === "escape") {
      this.dismissed = true;
      this.stopPolling();
      return this.paint();
    }
    if (match && !key.ctrl && !key.meta) {
      const n = match.choices.length;
      if (key.name === "up" || key.name === "down") {
        this.selected = (this.selected + (key.name === "up" ? -1 : 1) + n) % n;
        return this.paint();
      }
      if (key.name === "tab" || (enter && (!match.exact || this.selected !== 0))) {
        const result = insertChoice(rl.line, match, match.choices[this.selected]);
        // Update both readline coordinates together, including when editing
        // between two words. Prompt refresh also resets wrapped-line layout.
        Object.assign(rl, { line: result.value, cursor: result.cursor });
        rl.prompt(true);
        this.selected = 0;
        this.stopPolling();
        return this.paint();
      }
    }
    if (key.name === "tab") return;
    if (enter || (key.ctrl && ["c", "d"].includes(key.name ?? ""))) {
      this.dismissed = true;
      this.paint();
    }
    rl.write(text, key);
    if (enter || this.closed || !this.active) return;
    this.selected = 0;
    this.dismissed = false;
    this.checkRoster();
    // A paste can emit hundreds of keypresses synchronously. Paint once
    // per input batch instead of retransmitting the entire growing draft.
    if (!this.paintPending) {
      this.paintPending = true;
      queueMicrotask(() => {
        this.paintPending = false;
        this.paint();
      });
    }
  }

  private paint(fresh = false) {
    if (!this.active) return;
    const rl = this.rl;
    const pos = rl.getCursorPos();
    const cursor = rl.cursor;
    // Readline measures tabs, graphemes and wide glyphs in terminal cells.
    Object.assign(rl, { cursor: rl.line.length });
    const end = rl.getCursorPos();
    Object.assign(rl, { cursor });
    const width = (this.io.stdout.columns || 80) - 1;
    const size = Math.min(6, (this.io.stdout.rows || 24) - end.rows - 4);
    const rows: string[] = [];
    const match = this.match();
    if (match && size > 0 && width >= 10) {
      const page = pageOf(match, this.selected, size);
      const clip = (text: string, n: number) => text.length <= n ? text : text.slice(0, Math.max(0, n - 1)) + "…";
      const styled = (s: string, code: string) => this.names.enabled ? `\x1b[${code}m${s}\x1b[0m` : s;
      rows.push(styled(clip(page.title, width), "2"));
      for (const [i, choice] of page.rows.entries()) {
        const focus = page.from + i === this.selected;
        const label = clip(choice.name, width - 2);
        const detail = (choice.args ? " " + choice.args : "") + "  " + choice.description;
        const rest = width - label.length - 2;
        const colour = choice.colour === undefined ? "33" : "38;5;" + choice.colour;
        rows.push((focus ? "› " : "  ") + styled(label, (focus ? "7;" : "") + "1;" + colour) +
          (rest > 0 ? styled(clip(detail, rest), "2") : ""));
      }
    }
    const draft = rl.getPrompt() + styledDraft(rl.line, cursor, this.mode, this.names);
    // Move back by relative rows (saving the cursor fails if the menu
    // scrolled the terminal). No escape codes are stored in rl.line.
    this.io.stdout.write("\r" + (fresh ? "" : up(pos.rows)) + "\x1b[J" + draft +
      (end.cols === 0 ? "\r\n" : "") + rows.map(row => "\r\n" + row).join("") +
      "\r" + up(rows.length + end.rows - pos.rows) + right(pos.cols));
  }
}
