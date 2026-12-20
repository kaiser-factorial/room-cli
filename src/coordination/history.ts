import { replyId, resolveReply } from "@kaiser-factorial/room-protocol";
import { replacement, type SharedMessage as HubMessage } from "./model.js";

export interface HistoryOptions { before?: number; after?: number; limit?: number; thread?: number }

export interface HistoryPage {
  messages: HubMessage[];
  hasMore: boolean;
  lastId: number;
}

/** A caller may supply its own filtered unread batch for recovery. Replies
 * and supersession always resolve against the complete public transcript. */
export function historyPage(all: HubMessage[], o: HistoryOptions = {}, unread?: HubMessage[]): HistoryPage {
  if (o.before !== undefined && o.after !== undefined) throw new Error("use before or after, not both");
  for (const n of [o.before, o.after]) if (n !== undefined && (!Number.isSafeInteger(n) || n < 0)) throw new Error("history cursor must be a nonnegative integer");
  if (o.limit !== undefined && (!Number.isSafeInteger(o.limit) || o.limit < 1)) throw new Error("history limit must be a positive integer");
  const limit = Math.min(o.limit ?? 20, 50);
  const after = o.after;
  const before = o.before;
  let source = all;
  if (o.thread !== undefined) {
    const ids = new Set([replyId(o.thread)]);
    source = source.filter(m => {
      if (!ids.has(m.id) && !(m.re && ids.has(m.re))) return false;
      ids.add(m.id);
      return true;
    });
  }
  const picked = unread ?? (after !== undefined
    ? source.filter(m => m.id > after)
    : before !== undefined ? source.filter(m => m.id < before) : source);
  const messages = unread || after !== undefined ? picked.slice(0, limit) : picked.slice(-limit);
  return { messages: annotated(all, messages), hasMore: picked.length > messages.length, lastId: all.at(-1)?.id ?? 0 };
}

export function annotated(all: HubMessage[], messages: HubMessage[]): HubMessage[] {
  return messages.map((m) => {
    const changed = replacement(all, m.id);
    if (changed) m = { ...m, supersededBy: `#${changed.id} ${changed.text}` };
    if (m.re === undefined) return m;
    const reSnippet = resolveReply(m.re, id => all.find(p => p.id === id));
    return reSnippet ? { ...m, reSnippet } : m;
  });
}

export function short(text: string, n: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}

export function receipt(m: HubMessage): string {
  return `Posted (#${m.id}${m.re !== undefined ? `, re #${m.re}` : ""})${m.to.length ? " → " + m.to.join(", ") : ""}. Shared with everyone.`;
}

export function continuation(page: HistoryPage, args: HistoryOptions): string {
  if (!page.hasMore || !page.messages.length) return "";
  const cursor = args.after !== undefined ? "after " + page.messages.at(-1)!.id : "before " + page.messages[0].id;
  return `\nMore entries: /${args.thread ? "thread " + args.thread : "history"} ${cursor} ${Math.min(Number(args.limit ?? 20), 50)}`;
}

export function render(messages: HubMessage[]): string {
  return messages.map((m) => {
    const reTag = m.re !== undefined
      ? ` ↳ #${m.re}${m.reSnippet ? ` (${m.reSnippet.from}: "${short(m.reSnippet.text, 60)}")` : ""}`
      : "";
    return `#${m.id} [${m.from}]${m.to.length ? ` → ${m.to.join(", ")}` : ""}${reTag}: ${m.text}${m.supersededBy ? " [superseded by " + m.supersededBy + "]" : ""}`;
  }).join("\n\n");
}
