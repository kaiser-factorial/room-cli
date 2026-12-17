/**
 * `room host <name>`: the human's side of a hosted room. Prints what members
 * post, as markdown, and posts what the human types. Members are sessions
 * that joined through `room mcp`; nothing here starts or stops them.
 */
import { parsePost, resolveReply } from "@kaiser-factorial/room-protocol";
import { createInterface } from "node:readline";
import { HARNESS_COLOURS } from "../ui/colours.js";
import { MarkdownLines } from "../ui/markdown.js";
import { sanitizeForTerminal } from "../ui/repl.js";
import { historyArgs } from "./participant.js";
import { callHub } from "./client.js";
import { probeHub, Hub, readHubFile, short, type HubHistoryPage, type HubMessage, type HubPin } from "./hub.js";

function pinLine(p: HubPin): string { return `#${p.id} [${sanitizeForTerminal(p.author)}]: ${sanitizeForTerminal(p.text)}`; }
export function messageLine(m: HubMessage): string {
  const snippet = m.reSnippet ? ` (${sanitizeForTerminal(m.reSnippet.from)}: "${sanitizeForTerminal(short(m.reSnippet.text, 60))}")` : "";
  const reTag = m.re !== undefined ? ` ↳ #${m.re}${snippet}` : "";
  return `#${m.id} [${sanitizeForTerminal(m.from)}]${reTag}: ${sanitizeForTerminal(m.text)}`;
}

function pinCommand(line: string): { action: "add" | "list" | "remove"; value?: string } | undefined {
  const m = /^\/pin\s+(add|list|remove)(?:\s+([\s\S]+))?$/.exec(line);
  return m ? { action: m[1] as "add" | "list" | "remove", value: m[2]?.trim() } : undefined;
}

export { parsePost } from "@kaiser-factorial/room-protocol";

export async function runHost(name: string, human: string, o: { colour?: boolean; history?: number; topic?: string } = {}): Promise<void> {
  const hub = new Hub(name, human, process.env, o.topic);
  const info = await hub.start();
  const colour = o.colour ?? (process.stdout.isTTY && !process.env.NO_COLOR);
  const paint = (who: string, t: string) => {
    if (!colour) return t;
    const c = who === human ? 15 : who === "room" ? 244 : (HARNESS_COLOURS[who.replace(/\d+$/, "").toLowerCase()] ?? 180);
    return `\u001b[38;5;${c}m${t}\u001b[39m`;
  };
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: colour ? "\u001b[2m›\u001b[22m " : "> " });
  const show = (m: HubMessage) => {
    if (m.from === human) return;
    const md = new MarkdownLines({ enabled: !!colour });
    const safeFrom = sanitizeForTerminal(m.from);
    const safeText = sanitizeForTerminal(m.text);
    const parent = m.re !== undefined ? resolveReply(m.re, id => hub.messages.find(p => p.id === id)) : undefined;
    const parentSnippet = parent ? ` (${sanitizeForTerminal(parent.from)}: "${sanitizeForTerminal(short(parent.text, 60))}")` : "";
    const reTag = m.re !== undefined ? paint("room", ` ↳ #${m.re}${parentSnippet}`) : "";
    const body = safeText.split("\n").map((l) => md.line(l));
    const head = m.from === "room" ? paint("room", `· ${safeText}`) : `#${m.id} ${paint(m.from, `${safeFrom}>`)}${reTag} ${body[0]}`;
    // On a terminal, clear the half-typed prompt line first; piped output gets plain lines.
    process.stdout.write(`${process.stdout.isTTY ? "\r\u001b[K" : ""}${head}\n${m.from === "room" ? "" : body.slice(1).map((l) => `  ${l}\n`).join("")}`);
    if (process.stdout.isTTY) rl.prompt(true);
  };
  const requestedHistory = o.history ?? 10;
  const count = Number.isSafeInteger(requestedHistory) && requestedHistory >= 0 ? Math.min(requestedHistory, 50) : 10;
  const earlier = count ? hub.history({ limit: count }).messages : [];
  console.log(`room ${name} is hosted (127.0.0.1:${info.port}). Ask a session to join it: "join the room ${name}".`);
  if (o.topic) console.log(`Topic: ${o.topic}`);
  console.log("Tag with @name; /re <id> <text> to reply; /history for earlier messages; /who to see members; /pin add|list|remove for shared notes; /quit to close.");
  if (earlier.length) {
    console.log(paint("room", `· the last ${earlier.length} messages:`));
    for (const m of earlier) (m.from === human ? console.log(messageLine(m)) : show(m));
  }
  const unsubscribe = hub.onMessage(show);
  if (process.stdout.isTTY) rl.prompt();
  await new Promise<void>((resolve) => {
    rl.on("line", (line) => {
      const t = line.trim();
      if (t === "/quit" || t === "/exit") return rl.close();
      if (t === "/who") {
        const w = hub.who();
        console.log(w.length ? w.map((m) => `- ${sanitizeForTerminal(m.name)}${m.harness ? ` (${sanitizeForTerminal(m.harness)})` : ""}${m.waiting ? " [waiting]" : ""}: ${m.unread} unread`).join("\n") : "nobody has joined yet");
      } else if (t.startsWith("/history")) {
        try { console.log(hub.history(historyArgs(t)).messages.map(messageLine).join("\n") || "No entries in that range."); }
        catch (err) { console.log(sanitizeForTerminal((err as Error).message)); }
      } else if (t.startsWith("/pin")) {
        const pin = pinCommand(t);
        if (!pin) console.log("Use /pin add <text>, /pin list, or /pin remove <id>.");
        else if (pin.action === "list") console.log(hub.pins.length ? hub.pins.map(pinLine).join("\n") : "No pinned notes.");
        else if (pin.action === "add") {
          try { console.log(`Pinned ${pinLine(hub.pin(pin.value ?? ""))}`); }
          catch (err) { console.log((err as Error).message); }
        } else {
          const id = Number(pin.value);
          console.log(Number.isSafeInteger(id) && hub.unpin(id) ? `Unpinned #${id}.` : `No pinned note #${sanitizeForTerminal(pin.value ?? "")}.`);
        }
      } else if (t) {
        const { text, re } = parsePost(t);
        if (/^\/re(?:\s|$)/.test(t) && re === undefined) {
          console.log("Use /re ID TEXT");
          if (process.stdout.isTTY) rl.prompt();
          return;
        }
        try { console.log(`Posted (#${hub.post(human, text, re).id}).`); }
        catch (err) { console.log(sanitizeForTerminal((err as Error).message)); }
      }
      if (process.stdout.isTTY) rl.prompt();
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
  console.log(`Reopen shared room with: room host ${name}`);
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
  console.log(`Attached to shared room ${name} as ${sanitizeForTerminal(joined.name)}. The host human is ${sanitizeForTerminal(info.human)}. Tag with @name; /re <id> <text> to reply; /history, /who, /pin list, /quit to leave this view.`);
  if (first.messages.length) console.log(first.messages.map(messageLine).join("\n\n"));
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "> " });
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
        for (const m of r.messages) console.log(messageLine(m));
        if (process.stdout.isTTY) rl.prompt(true);
      }
    } catch {
      console.log(`Room ${name} is no longer hosted.`);
      rl.close();
    } finally { polling = false; }
  };
  const timer = setInterval(() => void poll(), 1000);
  if (process.stdout.isTTY) rl.prompt();
  await new Promise<void>((resolve) => {
    rl.on("line", (line) => {
      const t = line.trim();
      if (t === "/quit" || t === "/exit") return rl.close();
      const run = async () => {
        if (t === "/who") {
          const w = await callHub<{ human: string; members: Array<{ name: string; unread: number; waiting: boolean }> }>(info, "who");
          console.log([`- ${sanitizeForTerminal(w.human)} (human)`, ...w.members.map((m) => `- ${sanitizeForTerminal(m.name)}${m.waiting ? " [waiting]" : ""}: ${m.unread} unread`)].join("\n"));
        } else if (t.startsWith("/history")) {
          const page = await callHub<HubHistoryPage>(info, "history", historyArgs(t));
          console.log(page.messages.map(messageLine).join("\n") || "No entries in that range.");
        } else if (t.startsWith("/pin")) {
          const p = pinCommand(t);
          if (p?.action === "list") {
            const r = await callHub<{ pins: HubPin[] }>(info, "pins");
            console.log(r.pins.length ? r.pins.map(pinLine).join("\n") : "No pinned notes.");
          } else console.log("Only the original host terminal can add or remove pinned notes. Use /pin list here.");
        } else if (t) {
          const { text, re } = parsePost(t);
          if (/^\/re(?:\s|$)/.test(t) && re === undefined) throw new Error("Use /re ID TEXT");
          await callHub(info, "post", { token: joined.token, text, re });
        }
      };
      void run().catch((err) => console.log(sanitizeForTerminal((err as Error).message))).finally(() => { if (!closed && process.stdout.isTTY) rl.prompt(); });
    });
    rl.once("close", resolve);
    process.once("SIGTERM", () => rl.close());
  });
  clearInterval(timer);
  await callHub(info, "leave", { token: joined.token }, 2000).catch(() => undefined);
  const stillLive = readHubFile(name);
  console.log(stillLive && await probeHub(stillLive) ? `Open this live room with: room → Past rooms → ${name}` : `Reopen shared room with: room host ${name}`);
}
