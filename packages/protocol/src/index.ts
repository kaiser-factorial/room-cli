/** Host-independent messages. The caller supplies identity, time and an authorized lookup. */
export interface HubMessage {
  id: number;
  from: string;
  text: string;
  at: string;
  /** Members tagged (@name), or ["all"]; empty when untagged. */
  to: string[];
  /** Id of the message this is a reply to, when given with the `re` post param. */
  re?: number;
  /** Populated on read (not stored): the parent's author and text for display. */
  reSnippet?: { from: string; text: string };
}

export type ReplySource<Id extends number | string> = { id: Id; from: string; text: string };
type Lookup<Id extends number | string> = (id: Id) => ReplySource<Id> | undefined;

export const MAX_POST_CHARS = 4000;

export function replyId(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw new Error("reply id must be a positive integer");
  return value;
}

/** Supply only the current conversation. Never trust a quote supplied by the sender. */
export function resolveReply<Id extends string | number>(re: Id, lookup: Lookup<Id>): HubMessage["reSnippet"] {
  const parent = lookup(re);
  if (!parent || parent.id !== re) return undefined;
  return { from: parent.from, text: parent.text };
}

/** Who a message tags: `@name` anywhere outside code, among the names given. */
export function tagsIn(text: string, names: readonly string[]): string[] {
  const plain = text.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ");
  if (/(?:^|[^\w@])@all\b/i.test(plain)) return ["all"];
  return names.filter((n) => new RegExp(`(?:^|[^\\w@])@${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(plain));
}

export function addressedTo(m: HubMessage, name: string): boolean {
  return m.to.includes("all") || m.to.some((t) => t.toLowerCase() === name.toLowerCase());
}

/** Parse `/re <N> <text>` → { re: N, text } or just { text } when no /re prefix. */
export function parsePost(line: string): { text: string; re?: number } {
  const m = /^\/re\s+(\d+)\s+([\s\S]+)$/.exec(line);
  if (m) return { text: m[2].trim(), re: Number(m[1]) };
  return { text: line };
}

/** A valid reply targets its author unless the sender explicitly tagged someone. */
export function createMessage(
  input: Pick<HubMessage, "id" | "from" | "at" | "text" | "re">,
  members: readonly string[],
  lookup: Lookup<number>,
): HubMessage {
  const { id, from, at, re } = input;
  const text = input.text.trim();
  if (!text) throw new Error("nothing to post");
  if (text.length > MAX_POST_CHARS) throw new Error(`a room post is limited to ${MAX_POST_CHARS} characters`);
  const msg: HubMessage = { id, from, text, at, to: tagsIn(text, members.filter(n => n !== from)) };
  if (re !== undefined) {
    const parent = resolveReply(replyId(re), lookup);
    if (!parent) throw new Error(`no message #${re} to reply to`);
    msg.re = re;
    if (!msg.to.length && parent.from !== from) msg.to = [parent.from];
  }
  return msg;
}

/** Read just the persisted fields. Display snippets are derived again on each read. */
export function readMessage(value: unknown): HubMessage | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { id, from, text, at, to, re } = value as Partial<HubMessage>;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 ||
      typeof from !== "string" || typeof text !== "string" || typeof at !== "string" ||
      !Array.isArray(to) || !to.every(t => typeof t === "string") ||
      (re !== undefined && (!Number.isSafeInteger(re) || re < 1))) return undefined;
  return { id, from, text, at, to, ...(re === undefined ? {} : { re }) };
}
