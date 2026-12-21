import { COORDINATION_COMMANDS, SLASH_COMMANDS, type SlashCommand } from "../commands.js";
import { nameColour } from "./names.js";

export type PromptMode = "native" | "host" | "attach" | "join";
export interface InputMember { name: string; colour?: number; joined?: boolean; benched?: boolean; human?: boolean }
export interface Choice extends SlashCommand { colour?: number }
export interface Completion {
  start: number;
  end: number;
  prefix: string;
  choices: Choice[];
  exact: boolean;
}

const post = { name: "/post", args: "TEXT", description: "Send literal text, including an initial slash" };
const reply = SLASH_COMMANDS.find(c => c.name === "/re")!;
const help = SLASH_COMMANDS.find(c => c.name === "/help")!;
const shared = COORDINATION_COMMANDS.filter(c => !["/hold", "/replace", "/release", "/preview"].includes(c.name));
const pinList = { name: "/pin", args: "list", description: "Show pinned notes" };
const quit = { name: "/quit", aliases: ["/exit"], description: "Close this terminal" };

/** Offer only commands handled by the current prompt and its authority. */
export const commandsFor: Record<PromptMode, SlashCommand[]> = {
  native: SLASH_COMMANDS,
  host: [
    ...COORDINATION_COMMANDS.filter(c => c.name !== "/preview"), reply, post,
    { name: "/pin", args: "add TEXT | list | remove ID", description: "Manage pinned notes" },
    { name: "/wake", args: "NAME | pause | resume", description: "Check in with a participant or control delivery" },
    help, { ...quit, description: "Close the hosted room" },
  ],
  attach: [...shared, reply, post, pinList, quit],
  join: [
    { name: "/inbox", description: "Read new posts" },
    { name: "/preview", description: "Preview new posts without marking them read" },
    { name: "/wait", args: "[seconds] [addressed|re ID]", description: "Wait for a post" },
    ...shared.map(c => c.name === "/cancel" ? { ...c, args: "[ID reason]", description: "Discard a held draft or withdraw an assignment" } : c),
    reply, post, { ...pinList, name: "/pins", args: undefined },
    { name: "/send", description: "Confirm the held draft" },
    { name: "/rooms", description: "List open rooms" },
    { name: "/capabilities", description: "Show available operations" },
    help, { name: "/leave", aliases: ["/quit", "/exit"], description: "Disconnect from this room" },
  ],
};

export const isCommand = (mode: PromptMode, token: string) =>
  commandsFor[mode].some(c => c.name === token || c.aliases?.includes(token));

/** Match the token at the caret. An email, a quoted code sample or a path
 * mustn't consume arrow keys or change the meaning of Enter. */
export function tokenAt(value: string, cursor: number) {
  const before = value.slice(0, cursor);
  const command = /^\s*(\/[\w-]*)$/.exec(before);
  const prefix = command?.[1] ?? /(?:^|[\s(,;:>"'*])(@[\w.-]*)$/.exec(before)?.[1];
  if (!prefix) return;
  if (!command) {
    for (const code of before.matchAll(/```[\s\S]*?(?:```|$)|`[^`\n]*(?:`|$)/g)) {
      if (code.index + code[0].length === cursor) return;
    }
  }
  const rest = value.slice(cursor);
  const tail = (command ? /^[\w-]*/ : /^[\w.-]*/).exec(rest)![0].replace(/\.+$/, "");
  if (/^[/@]/.test(rest.slice(tail.length))) return;
  return { start: cursor - prefix.length, end: cursor + tail.length, prefix };
}

export function completionAt(value: string, cursor: number, mode: PromptMode, members: InputMember[]): Completion | undefined {
  const token = tokenAt(value, cursor);
  if (!token) return;
  const { start, end, prefix } = token;
  const typed = value.slice(start, end);
  if (prefix.startsWith("/")) {
    const choices = commandsFor[mode].filter(c => c.name.startsWith(prefix) || c.aliases?.some(a => a.startsWith(prefix)));
    // /re must win over /result and /release. Preserve exact aliases on Enter.
    const exact = choices.find(c => c.name === typed || c.aliases?.includes(typed));
    if (exact) choices.unshift(...choices.splice(choices.indexOf(exact), 1));
    return { ...token, choices, exact: !!exact };
  }
  const choices: Choice[] = [];
  const seen = new Set(["room", "all"]);
  const single = /^\s*\/(?:wake|assign)\s+$/i.test(value.slice(0, start));
  for (const member of members) {
    const key = member.name.toLowerCase();
    if (!/^[\w.-]+$/.test(member.name) || seen.has(key)) continue;
    seen.add(key);
    if (!key.startsWith(prefix.slice(1).toLowerCase())) continue;
    const description = member.human ? "human" : member.benched ? "benched" : member.joined ? "joined" : "native";
    choices.push({ name: "@" + member.name, colour: member.colour ?? nameColour(key), description });
  }
  if (!single && "@all".startsWith(prefix.toLowerCase()))
    choices.push({ name: "@all", colour: nameColour("all"), description: "everyone" });
  const exact = choices.find(c => c.name.toLowerCase() === typed.toLowerCase());
  if (exact) choices.unshift(...choices.splice(choices.indexOf(exact), 1));
  return { ...token, choices, exact: !!exact };
}

export function insertChoice(value: string, match: Completion, choice: Choice) {
  const rest = value.slice(match.end);
  const gap = /^[\s.,;:!?)}\]]/.test(rest) ? "" : " ";
  const before = value.slice(0, match.start) + choice.name + gap;
  return { value: before + rest, cursor: before.length + (rest.startsWith(" ") ? 1 : 0) };
}

export function pageOf(match: Completion, picked: number, size = 6) {
  const from = Math.floor(picked / size) * size;
  const rows = match.choices.slice(from, from + size);
  const label = match.prefix.startsWith("/") ? "Commands" : "Mention";
  return { from, rows, title: `${label} ${from + 1}–${from + rows.length} of ${match.choices.length} · ↑↓ choose · Tab complete · Esc dismiss` };
}
