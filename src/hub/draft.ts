import type { Interface } from "node:readline";
import type { TerminalNames } from "../ui/names.js";
import { sanitizeForTerminal } from "../ui/terminal.js";

/** Readline owns the buffer, editing and cursor. Repaint a single visible
 * draft after edits, without writing styling into the submitted line. */
export function highlightDraft(rl: Interface, names: TerminalNames): void {
  if (!names.enabled || !process.stdin.isTTY || !process.stdout.isTTY) return;
  const paint = () => {
    const line = rl.line;
    if (!line || rl.cursor !== line.length || rl.getCursorPos().rows || /[\t\r\n]/.test(line)) return;
    const safe = sanitizeForTerminal(line);
    if (safe !== line) return;
    const styled = names.highlight(safe);
    if (styled !== line) process.stdout.write("\r" + rl.getPrompt() + styled);
  };
  process.stdin.on("keypress", paint);
  rl.once("close", () => process.stdin.off("keypress", paint));
}
