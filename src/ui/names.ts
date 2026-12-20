import { HARNESS_COLOURS } from "./colours.js";
import { sanitizeForTerminal } from "./terminal.js";

// Stable across terminals, roster order, history pages and reconnects.
const palette = [219, 111, 81, 215, 118, 141, 220, 153, 204, 151, 179, 117, 213, 114, 209];
export function nameColour(name: string): number {
  const key = name.toLowerCase();
  if (key === "all") return 214;
  const harness = key.replace(/\d+$/, "");
  if (Object.hasOwn(HARNESS_COLOURS, harness)) return HARNESS_COLOURS[harness];
  let hash = 0;
  for (const char of key) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
  return palette[hash % palette.length];
}

export function terminalColour(): boolean {
  return !!process.stdout.isTTY && !process.env.NO_COLOR && process.env.TERM !== "dumb";
}

/** Decorate display text only. Keep message bodies, routing and protocol fields plain. */
export class TerminalNames {
  private readonly colours = new Map<string, number>();

  constructor(readonly enabled = terminalColour()) {}

  add(name: string, colour = nameColour(name)): void {
    if (this.enabled && !/^(?:room|all)$/i.test(name)) this.colours.set(name.toLowerCase(), colour);
  }

  /** The plain CLI renderer also serves SSH, so learn labels at the display
   * boundary only. These hints have no effect on recipient resolution. */
  display(raw: string): string {
    const text = sanitizeForTerminal(raw);
    if (!this.enabled) return text;
    const labels = [
      /#\d+ \[([\w.-]+)/g,                                  // messages, pins and status
      /^- ([\w.-]+)(?= \(human\)|(?: \(you\))?(?: \[\w+\])?: \d+ unread)/gm,
      /^([\w.-]+) (?:joined|left|resumed)\b/gm,             // presence
      /↳ #\d+ \(([\w.-]+):/g,                              // quoted author
      /^(?:Joined|Resumed|Rejoined) [\w.-]+ as ([\w.-]+)/gm,
    ];
    for (const pattern of labels) for (const m of text.matchAll(pattern)) this.add(m[1]);
    for (const m of text.matchAll(/^- [\w.-]+ \((?:hybrid, )?hosted by ([\w.-]+)\): (.+)$/gm)) {
      this.add(m[1]);
      if (m[2] !== "nobody else yet") for (const seat of m[2].split(", ")) this.add(seat);
    }
    for (const m of text.matchAll(/(?:\]|Posted \([^)]+\)) → ([\w.-]+(?:, [\w.-]+)*)/g))
      for (const name of m[1].replace(/\.$/, "").split(", ")) this.add(name);
    return this.highlight(text);
  }

  /** Match complete names. Exclude code samples, emails and path segments.
   * Strip sentence punctuation only when it isn't part of a known name. */
  highlight(text: string): string {
    if (!this.enabled) return text;
    return text.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*(?:`|$)|(?<![\w@./+-])(@?)([\w.-]+)(?![\w@/-])/g,
      (whole, at: string | undefined, token: string | undefined) => {
        if (!token) return whole;
        const key = token.toLowerCase();
        const name = this.colours.has(key) ? key : key.replace(/\.+$/, "");
        if (!name) return whole;
        const colour = this.colours.get(name) ?? (at ? nameColour(name) : undefined);
        if (colour === undefined) return whole;
        const end = name.length + (at ? 1 : 0);
        return `\x1b[1;38;5;${colour}m${whole.slice(0, end)}\x1b[22;39m${whole.slice(end)}`;
      });
  }
}
