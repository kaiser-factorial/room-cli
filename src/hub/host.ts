/**
 * `room host <name>`: the human's side of a hosted room. Prints what members
 * post, as markdown, and posts what the human types. Members are sessions
 * that joined through `room mcp`; nothing here starts or stops them.
 */
import { parsePost, resolveReply } from "@kaiser-factorial/room-protocol";
import { DraftPrompt } from "../ui/draft.js";
import { pickerMembers } from "../ui/delivery.js";
import { remoteRoster, speakerGaps } from "./draft.js";
import { TerminalNames, terminalColour } from "../ui/names.js";
import { MarkdownLines } from "../ui/markdown.js";
import { sanitizeForTerminal } from "../ui/terminal.js";
import { continuation, receipt, short } from "../coordination/history.js";
import { checkIn } from "../coordination/wake.js";
import { rosterLine, type RosterEntry } from "../coordination/model.js";
import { coordinationArgs, coordinationHelp, historyArgs } from "../coordination/commands.js";
import { callHub } from "./client.js";
import { probeHub, Hub, readHubFile, type HubHistoryPage, type HubMessage, type HubPin } from "./hub.js";

function pinLine(p: HubPin): string { return `#${p.id} [${sanitizeForTerminal(p.author)}]: ${sanitizeForTerminal(p.text)}`; }
export function messageLine(m: HubMessage): string {
  const snippet = m.reSnippet ? ` (${sanitizeForTerminal(m.reSnippet.from)}: "${sanitizeForTerminal(short(m.reSnippet.text, 60))}")` : "";
  const reTag = m.re !== undefined ? ` ↳ #${m.re}${snippet}` : "";
  const to = m.to.length ? " → " + sanitizeForTerminal(m.to.join(", ")) : "";
  const changed = m.supersededBy ? " [superseded by " + sanitizeForTerminal(m.supersededBy) + "]" : "";
  return `#${m.id} [${sanitizeForTerminal(m.from)}]${to}${reTag}: ${sanitizeForTerminal(m.text)}${changed}`;
}

function pinCommand(line: string): { action: "add" | "list" | "remove"; value?: string } | undefined {
  const m = /^\/pin\s+(add|list|remove)(?:\s+([\s\S]+))?$/.exec(line);
  return m ? { action: m[1] as "add" | "list" | "remove", value: m[2]?.trim() } : undefined;
}

export { parsePost } from "@kaiser-factorial/room-protocol";

export async function runHost(name: string, human: string, o: { colour?: boolean; history?: number; topic?: string } = {}): Promise<void> {
  const hub = new Hub(name, human, process.env, o.topic);
  const info = await hub.start();
  const colour = o.colour ?? terminalColour();
  const names = new TerminalNames(colour);
  names.add(human);
  const print = (text: string) => console.log(names.display(text));
  const muted = (text: string) => colour ? `\x1b[38;5;244m${text}\x1b[39m` : text;
  const draft = new DraftPrompt("host", names, () => pickerMembers(hub.pickerRoster()),
    colour ? "\x1b[2m›\x1b[22m " : "> ");
  const { rl } = draft;
  const gap = speakerGaps();
  const show = (m: HubMessage) => {
    for (const target of m.to) names.add(target);
    const padding = gap(m.from);
    if (m.from === human) return;
    names.add(m.from);
    const md = new MarkdownLines({ enabled: colour, prose: text => names.highlight(text) });
    const safeFrom = sanitizeForTerminal(m.from);
    const safeText = sanitizeForTerminal(m.text);
    const parent = m.re !== undefined ? resolveReply(m.re, id => hub.messages.find(p => p.id === id)) : undefined;
    if (parent) names.add(parent.from);
    const parentSnippet = parent ? ` (${sanitizeForTerminal(parent.from)}: "${sanitizeForTerminal(short(parent.text, 60))}")` : "";
    const reTag = m.re !== undefined ? muted(` ↳ #${m.re}`) + names.highlight(parentSnippet) : "";
    const body = safeText.split("\n").map((l) => md.line(l));
    const head = m.from === "room" ? muted("· ") + names.display(safeText) : `#${m.id} ${names.highlight(safeFrom)}>${reTag} ${body[0]}`;
    const output = padding + head + "\n" + (m.from === "room" ? "" : body.slice(1).map((l) => `  ${l}\n`).join(""));
    if (!draft.writeAbove(output, m.from !== "room")) process.stdout.write(output);
  };
  const requestedHistory = o.history ?? 10;
  const count = Number.isSafeInteger(requestedHistory) && requestedHistory >= 0 ? Math.min(requestedHistory, 50) : 10;
  const earlier = hub.recent(count);
  print(`room ${name} is hosted (127.0.0.1:${info.port}). Ask a session to join it: "join the room ${name}".`);
  if (o.topic) print(`Topic: ${o.topic}`);
  const help = ["Use @name or /re #ID TEXT · /post TEXT for literal commands · /history · /thread ID · /who · /pin add|list|remove · /quit",
    "/hold TEXT --until CONDITION · /replace ID TEXT --until CONDITION · /release ID REASON",
    "/wake NAME · /wake pause · /wake resume (opted-in participants only)", coordinationHelp].join("\n");
  print(help);
  if (hub.pins.length) print("Pinned notes:\n" + hub.pins.map(pinLine).join("\n"));
  const holds = hub.activeHolds();
  if (holds.length) print("Active holds:\n" + holds.map(messageLine).join("\n"));
  if (earlier.length) {
    console.log(muted(`· the last ${earlier.length} messages:`));
    for (const m of earlier) (m.from === human ? print(gap(m.from) + messageLine(m)) : show(m));
  }
  const unsubscribe = hub.onMessage(m => {
    if (m.from === human) draft.posted(m);
    show(m);
  });
  if (process.stdout.isTTY) draft.prompt();
  await new Promise<void>((resolve) => {
    rl.on("line", (line) => {
      const t = line.trim();
      if (t === "/quit" || t === "/exit") return rl.close();
      try {
        if (t === "/help") print(help);
        else if (t === "/who") {
          const w = hub.who(true);
          print(w.length ? w.map(m => rosterLine(m)).join("\n") : "nobody has joined yet");
        } else if (t === "/status") print(hub.status());
        else if (t === "/wake pause" || t === "/wake resume") {
          hub.pauseWakes(t === "/wake pause");
          print(t === "/wake pause" ? "New wakes paused." : "Wakes resumed for unread work.");
        } else if (t.startsWith("/wake ")) {
          const name = t.slice(6).trim().replace(/^@/, "");
          const target = hub.who().find(m => m.name.toLowerCase() === name.toLowerCase());
          if (!target?.wake) throw new Error("Choose a connected participant with wake enabled. Check /who.");
          print(receipt(hub.post(human, checkIn(target.name))));
        } else if (t.startsWith("/history") || t.startsWith("/thread")) {
          const args = historyArgs(t);
          const page = hub.history(args);
          print((page.messages.map(messageLine).join("\n\n") || "No entries in that range.") + continuation(page, args));
        } else if (t.startsWith("/pin")) {
          const pin = pinCommand(t === "/pins" ? "/pin list" : t);
          if (!pin) print("Use /pin add <text>, /pin list, or /pin remove <id>.");
          else if (pin.action === "list") print(hub.pins.length ? hub.pins.map(pinLine).join("\n") : "No pinned notes.");
          else if (pin.action === "add") print(`Pinned ${pinLine(hub.pin(pin.value ?? ""))}`);
          else {
            const id = Number(pin.value?.replace(/^#/, ""));
            print(/^#?[1-9]\d*$/.test(pin.value ?? "") && hub.unpin(id) ? `Unpinned #${id}. No release posted.` : "Choose an active pin ID.");
          }
        } else if (t) {
          const action = coordinationArgs(t);
          if (action) print(receipt(hub.coordinate(action)));
          else {
            const { text, re } = t.startsWith("/post ") ? { text: t.slice(6), re: undefined } : parsePost(t);
            if (t.startsWith("/") && !t.startsWith("/post ") && re === undefined) throw new Error(help);
            print(receipt(hub.post(human, text, re)));
          }
        }
      } catch (err) { print((err as Error).message); }
      if (process.stdout.isTTY) draft.prompt();
    });
    const close = () => rl.close();
    process.once("SIGTERM", close);
    rl.once("close", () => {
      // The closing entry must not try to prompt a terminal that has already closed.
      unsubscribe();
      process.off("SIGTERM", close);
      resolve();
    });
  });
  try { hub.post("room", `${human} closed the room.`); }
  finally { await hub.stop(); }
  // A controller may keep its input pipe open until the child exits.
  if (!process.stdin.isTTY) process.stdin.unref?.();
  print(`Reopen shared room with: room host ${name}`);
}

/** A second human terminal can read and post to a currently hosted room. */
export async function runAttachedHost(name: string, human: string, o: { history?: number } = {}): Promise<void> {
  const info = readHubFile(name);
  if (!info || !await probeHub(info)) throw new Error(`room ${name} is not hosted; open it with room host ${name}`);
  // The live descriptor key is also available to MCP clients. Never use it to
  // impersonate the host's human or change human-owned pins.
  const joined = await callHub<{ token: string; name: string }>(info, "join", { as: `${human}-terminal`, harness: "terminal" });
  let first: HubHistoryPage;
  try { first = await callHub<HubHistoryPage>(info, "history", { limit: o.history ?? 10 }); }
  catch (err) {
    await callHub(info, "leave", { token: joined.token }, 2000).catch(() => undefined);
    throw err;
  }
  let seen = first.lastId;
  const names = new TerminalNames();
  names.add(info.human);
  names.add(joined.name);
  const draft = new DraftPrompt("attach", names, () => remoteRoster(info, joined.name, joined.token));
  const { rl } = draft;
  const gap = speakerGaps();
  const print = (text: string) => {
    const display = names.display(text);
    if (!draft.writeAbove(display)) console.log(display);
  };
  print(`Attached to shared room ${name} as ${joined.name}. The host human is ${info.human}. Tag with @name; /re <id> <text> to reply; /history, /who, /pin list, /quit to leave this view.`);
  if (first.messages.length) print(first.messages.map(m => gap(m.from) + messageLine(m)).join("\n"));
  let closed = false;
  rl.once("close", () => { closed = true; });
  let polling = false;
  const poll = async () => {
    if (polling) return;
    polling = true;
    try {
      const r = await callHub<HubHistoryPage>(info, "history", { after: seen, limit: 50 }, 1500);
      if (!closed && r.messages.length) {
        seen = r.messages.at(-1)!.id;
        print(r.messages.map(m => gap(m.from) + messageLine(m)).join("\n"));
      }
    } catch {
      print(`Room ${name} is no longer hosted.`);
      rl.close();
    } finally { polling = false; }
  };
  const timer = setInterval(() => void poll(), 1000);
  if (process.stdout.isTTY) draft.prompt();
  await new Promise<void>((resolve) => {
    rl.on("line", (line) => {
      const t = line.trim();
      if (t === "/quit" || t === "/exit") return rl.close();
      const run = async () => {
        if (t === "/who") {
          const w = await callHub<{ human: string; members: RosterEntry[] }>(info, "who", { offline: true, token: joined.token });
          print([`- ${w.human} (human)`, ...w.members.map(m => rosterLine(m))].join("\n"));
        } else if (t === "/status") {
          print((await callHub<{ text: string }>(info, "status", { token: joined.token })).text);
        } else if (t.startsWith("/history") || t.startsWith("/thread")) {
          const args = historyArgs(t);
          const page = await callHub<HubHistoryPage>(info, "history", args);
          print((page.messages.map(messageLine).join("\n\n") || "No entries in that range.") + continuation(page, args));
        } else if (t.startsWith("/pin")) {
          const p = pinCommand(t);
          if (p?.action === "list") {
            const r = await callHub<{ pins: HubPin[] }>(info, "pins");
            print(r.pins.length ? r.pins.map(pinLine).join("\n") : "No pinned notes.");
          } else print("Only the original host terminal can add or remove pinned notes. Use /pin list here.");
        } else if (t) {
          const action = coordinationArgs(t);
          const post = t.startsWith("/post ") ? { text: t.slice(6), re: undefined } : parsePost(t);
          if (!action && t.startsWith("/") && !t.startsWith("/post ") && post.re === undefined) throw new Error("Use /re ID TEXT or /post TEXT.");
          const m = await callHub<HubMessage>(info, action ? "coordinate" : "post", { ...(action ?? post), token: joined.token });
          draft.posted(m);
          print(receipt(m));
        }
      };
      void run().catch((err) => print((err as Error).message)).finally(() => { if (!closed && process.stdout.isTTY) draft.prompt(); });
    });
    rl.once("close", resolve);
    process.once("SIGTERM", () => rl.close());
  });
  clearInterval(timer);
  if (!process.stdin.isTTY) process.stdin.unref?.();
  await callHub(info, "leave", { token: joined.token }, 2000).catch(() => undefined);
  const stillLive = readHubFile(name);
  if (info.managedId) {
    print(stillLive && await probeHub(stillLive) ? `Reattach with: room attach ${name}` :
      `Reopen with: room resume ${info.managedId} --hybrid-as ${name}`);
    return;
  }
  print(stillLive && await probeHub(stillLive) ? `Open this live room with: room → Past rooms → ${name}` : `Reopen shared room with: room host ${name}`);
}
