import { replyId } from "@kaiser-factorial/room-protocol";

export const coordinationHelp = [
  "/status · /work TEXT · /assign NAME TEXT [--rev REV] [--reviewers A,B] [--branch B] [--files a,b] [--replace ID]",
  "/ack ID [TEXT] · /result ID TEXT [--rev REV] [--ref ID] [--evidence REF] · /cancel ID REASON",
].join("\n");

export function historyArgs(line: string): { before?: number; after?: number; limit?: number; thread?: number } {
  const m = /^\/(?:history|thread\s+#?([1-9]\d*))(?:\s+(before|after)\s+#?(\d+))?(?:\s+(\d+))?$/.exec(line);
  if (!m || [m[1], m[3], m[4]].some(v => v && !Number.isSafeInteger(+v)) || m[4] === "0")
    throw new Error("Use /history [before|after ID] [limit] or /thread ID [before|after ID] [limit]");
  return { ...(m[1] ? { thread: +m[1] } : {}), ...(m[2] ? { [m[2]]: +m[3] } : {}), ...(m[4] ? { limit: +m[4] } : {}) };
}

export function commandId(s: string): number {
  if (!/^#?[1-9]\d*$/.test(s)) throw new Error("Expected a message ID like #42");
  return replyId(Number(s.replace(/^#/, "")));
}

export function coordinationArgs(line: string): Record<string, unknown> | undefined {
  const command = /^\/(assign|ack|work|result|cancel|hold|replace|release)(?:\s+([\s\S]*))?$/.exec(line);
  if (!command) return;
  const kind = command[1];
  const [head, ...options] = (command[2] ?? "").split(/\s+--/);
  const args: Record<string, unknown> = { kind };
  const first = /^(\S+)(?:\s+([\s\S]*))?$/.exec(head);
  if (kind === "hold" || kind === "work") args.text = head;
  else {
    if (kind === "assign") args.owner = first?.[1];
    else args.id = commandId(first?.[1] ?? "");
    args.text = first?.[2] ?? "";
  }
  for (const option of options) {
    const match = /^(\w+)\s+(.+)$/.exec(option);
    if (!match) throw new Error(`Invalid option --${option}`);
    const [, key, value] = match;
    if (key === "rev" && ["assign", "work", "result"].includes(kind)) args.revision = value;
    else if (key === "until" && ["hold", "replace"].includes(kind)) args.condition = value;
    else if (key === "replace" && kind === "assign") args.id = commandId(value);
    else if (key === "ref" && kind === "result") args.ref = commandId(value);
    else if ((key === "evidence" && kind === "result") || (key === "branch" && kind === "assign")) args[key] = value;
    else if (["build", "audience", "scope", "transfer"].includes(key) && ["assign", "work", "result"].includes(kind)) args[key] = value;
    else if (["files", "reviewers"].includes(key) && kind === "assign") args[key] = value.split(",").map(s => s.trim());
    else throw new Error(`Unknown option --${key} for /${kind}`);
  }
  return args;
}

/** Explicit whole-reply form for seats without Room tools. Ordinary slash
 * text, quoted examples, streams and mixed prose cannot become actions. */
export function finalActions(reply: string) {
  const lines = reply.split(/\r?\n/);
  if (!lines.every(line => line.startsWith("[coordinate] /"))) return;
  const actions = lines.map(line => {
    const args = coordinationArgs(line.slice("[coordinate] ".length));
    if (!args) throw new Error("Unknown coordination action");
    return args;
  });
  if (actions.length === 1) return actions;
  const [ack, result] = actions;
  if (actions.length === 2 && ack.kind === "ack" && result.kind === "result" && ack.id === result.id) return actions;
  throw new Error("Send one action or an acknowledgement and result for the same assignment");
}
