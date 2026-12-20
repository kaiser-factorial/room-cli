/** Shared coordination is a projection of numbered posts. Only the host creates
 * these fields, never a participant's text or a client-supplied author. */
import { replyId, type HubMessage } from "@kaiser-factorial/room-protocol";

export interface Person { id: string; name: string }
export const HOST = "host";
export interface SharedMessage extends HubMessage {
  authorId?: string;
  recipients?: string[];
  action?: Action;
  /** Render-time only. */
  supersededBy?: string;
}

export const actions = ["assign", "ack", "result", "work", "cancel", "hold", "release", "replace"] as const;
export type Kind = typeof actions[number];
export interface Action {
  kind: Kind;
  owner?: Person;
  revision?: string;
  evidence?: string;
  ref?: number;
  branch?: string;
  files?: string[];
  build?: string;
  audience?: string;
  scope?: string;
  transfer?: string;
  condition?: string;
  reviewers?: Person[];
}

export function storedMessage(m: HubMessage, raw: SharedMessage): SharedMessage {
  const out: SharedMessage = { ...m };
  if (typeof raw.authorId === "string") out.authorId = raw.authorId;
  if (Array.isArray(raw.recipients) && raw.recipients.every(id => typeof id === "string")) out.recipients = raw.recipients;
  const a = raw.action;
  if (a && actions.includes(a.kind) && out.authorId) {
    const person = (p?: Person) => typeof p?.id === "string" && typeof p.name === "string";
    if (a.kind === "assign" && !person(a.owner)) return out;
    if (a.reviewers !== undefined && (!Array.isArray(a.reviewers) || !a.reviewers.every(person))) return out;
    if (a.files !== undefined && (!Array.isArray(a.files) || !a.files.every(f => typeof f === "string"))) return out;
    out.action = a;
  }
  return out;
}

export interface RosterEntry {
  wake?: { adapter: string; state: "listening" | "registered" | "paused"; last?: { id: number; outcome: string; read: boolean } };
  name: string;
  harness?: string;
  unread: number;
  addressed: number;
  waiting: boolean;
  contact: string;
  lastPost?: number;
  lastAck?: { id: number; revision?: string };
  role?: string;
  disconnected?: boolean;
}

function when(at: string): string {
  const s = Math.max(0, Math.floor((Date.now() - Date.parse(at)) / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : at;
}

export function rosterLine(m: RosterEntry, me?: string): string {
  const role = !m.disconnected && m.name === me ? " (you)" : "";
  const state = m.disconnected ? " [disconnected]" : m.waiting ? " [waiting]" : "";
  const last = m.wake?.last;
  return `- ${m.name}${role}${state}: ${m.unread} unread` +
    (m.addressed === undefined ? "" : ` · ${m.addressed} addressed`) +
    (m.role ? ` · role ${m.role}` : "") +
    (m.wake ? ` · wake ${m.wake.adapter} ${m.wake.state}` : "") +
    (last ? ` · #${last.id} ${last.outcome} (${last.read ? "read" : "unread"})` : "") +
    (m.contact ? ` · ${state ? "" : "idle · "}last contact ${when(m.contact)}` : "") +
    (m.lastPost ? ` · last post #${m.lastPost}` : "") +
    (m.lastAck ? ` · last ack #${m.lastAck.id}${m.lastAck.revision ? " for " + m.lastAck.revision : ""}` : "");
}

const closedBy = (m: SharedMessage) => m.action && ["cancel", "assign", "release", "replace"].includes(m.action.kind);
export function replacement(messages: SharedMessage[], id: number): SharedMessage | undefined {
  return messages.find(m => m.re === id && closedBy(m));
}

function field(v: unknown, label: string, max = 200): string | undefined {
  if (v === undefined) return;
  if (typeof v !== "string" || !v.trim() || v.length > max || /[\r\n\0]/.test(v)) throw new Error(`Invalid ${label}`);
  return v.trim();
}

function list(v: unknown, label: string): string[] | undefined {
  if (v === undefined) return;
  if (!Array.isArray(v) || !v.length || v.length > 20) throw new Error(`Expected 1–20 ${label}`);
  return [...new Set(v.map(s => {
    const entry = field(s, label);
    if (!entry) throw new Error(`Invalid ${label}`);
    return entry;
  }))];
}

export function prepareAction(
  args: Record<string, unknown>, actor: Person, people: Person[], messages: SharedMessage[], pins: { id: number }[],
): { action: Action; text: string; re?: number; to: Person[] } {
  const kind = args.kind as Kind;
  if (!actions.includes(kind)) throw new Error("Unknown room action");
  const a: Action = { kind };
  const re = args.id === undefined ? undefined : replyId(args.id);
  const parent = re === undefined ? undefined : messages.find(m => m.id === re);
  const task = parent?.action?.kind === "assign" ? parent.action : undefined;
  const resolve = (name: unknown) => {
    const p = people.find(p => p.name.toLowerCase() === String(name).replace(/^@/, "").toLowerCase());
    if (!p) throw new Error(`No connected participant named ${name}. Check /who.`);
    return p;
  };
  const to: Person[] = [];
  const body = String(args.text ?? "").trim();
  if (!body && kind !== "ack") throw new Error(`Provide text for /${kind}`);
  if (re !== undefined && !parent) throw new Error(`No message #${re}`);
  if (kind === "work" && re !== undefined) throw new Error("Use /work TEXT");
  const parts: string[] = [kind.toUpperCase()];
  if (kind === "hold" || kind === "release" || kind === "replace") {
    if (actor.id !== HOST) throw new Error("Only the host terminal can change holds");
    if (kind !== "hold") {
      if (!parent || (!["hold", "replace"].includes(parent.action?.kind ?? "") && !pins.some(p => p.id === re)))
        throw new Error("Choose an active hold or pinned note");
      if (replacement(messages, parent.id)) throw new Error("That hold has already changed");
    } else if (re !== undefined) throw new Error("Use /replace ID to change a hold");
    if (kind !== "release") {
      a.condition = field(args.condition, "release condition", 500);
      if (!a.condition) throw new Error("Provide a release condition with --until");
      parts.push(`until ${a.condition}`);
    }
  } else if (kind === "assign" || kind === "cancel") {
    if (kind === "cancel" || re !== undefined) {
      if (!task || !parent) throw new Error("Choose an assignment ID");
      if (parent.authorId !== actor.id && actor.id !== HOST) throw new Error("Only the sender or host can change that assignment");
      if (replacement(messages, parent.id)) throw new Error("That assignment was already superseded");
      to.push(task.owner!, ...task.reviewers ?? []);
    }
    if (kind === "assign") {
      a.owner = resolve(args.owner);
      a.reviewers = list(args.reviewers, "reviewers")?.map(resolve);
      to.push(a.owner, ...a.reviewers ?? []);
      parts.push(a.owner.name);
      if (a.reviewers) parts.push("review " + a.reviewers.map(p => p.name).join(", "));
      a.branch = field(args.branch, "branch");
      a.files = list(args.files, "files");
      if (a.branch) parts.push("branch " + a.branch);
      if (a.files) parts.push("files " + a.files.join(", "));
    }
  } else if (kind === "ack" || kind === "result") {
    if (!task || !parent) throw new Error("Choose an assignment ID");
    if (![task.owner!, ...task.reviewers ?? []].some(p => p.id === actor.id)) throw new Error("Only the assigned participant or a named reviewer can report");
    if (kind === "ack") {
      if (replacement(messages, parent.id)) throw new Error("That assignment was superseded");
      const prior = messages.find(m => m.re === re && m.authorId === actor.id && m.action?.kind === "ack");
      if (prior) throw new Error(`Already acknowledged in #${prior.id}`);
    }
    to.push({ id: parent.authorId!, name: parent.from }, task.owner!, ...task.reviewers ?? []);
    if (kind === "result") {
      a.evidence = field(args.evidence, "evidence reference", 500);
      if (a.evidence) parts.push("evidence " + a.evidence);
      if (args.ref !== undefined) {
        a.ref = replyId(args.ref);
        if (!messages.some(m => m.id === a.ref && m.from !== "room")) throw new Error("Unknown result post");
        parts.push(`see #${a.ref}`);
      }
    }
  }
  if (kind === "assign" || kind === "result" || kind === "work") {
    a.revision = field(args.revision, "revision");
    if (a.revision) parts.push("revision " + a.revision);
    for (const key of ["build", "audience", "scope", "transfer"] as const) {
      a[key] = field(args[key], key);
      if (a[key]) parts.push(key + " " + a[key]);
    }
    if (a.scope?.toLowerCase() === "loopback") parts.push("only on the serving computer");
  }
  const targets = new Map(to.filter(p => p.id !== actor.id).map(p => [p.id, people.find(x => x.id === p.id) ?? p]));
  return { text: parts.join(" · ") + (body ? " — " + body : ""), action: a, re, to: [...targets.values()] };
}

export function statusText(room: string, messages: SharedMessage[], people: Person[], roster: RosterEntry[], pins: { id: number; text: string; author: string; at: string }[]): string {
  const name = (p: Person) => people.find(x => x.id === p.id)?.name ?? `${p.name} (disconnected)`;
  const line = (m: SharedMessage) => `#${m.id} [${m.from} · ${when(m.at)}] ${m.text}`;
  const out = [`ROOM  ${room}`, "ACTIVE HOLDS"];
  const holds = messages.filter(m => ["hold", "replace"].includes(m.action?.kind ?? "") && !replacement(messages, m.id));
  out.push(...(holds.length ? holds.map(line) : ["None recorded."]));
  for (const pin of pins) out.push(`PIN #${pin.id} [${pin.author} · ${when(pin.at)}] ${pin.text}`);
  out.push("PARTICIPANTS · connection activity only", ...roster.map(m => rosterLine(m)));
  const work = new Map<string, SharedMessage>();
  for (const m of messages) if (m.action?.kind === "work") work.set(m.authorId!, m);
  out.push("LAST REPORTED WORK", ...[...work.values()].map(line), "HANDOFFS");
  const claims = new Map<string, SharedMessage>();
  const outstanding: string[] = [];
  for (const m of messages) {
    const a = m.action;
    if (a?.kind !== "assign") continue;
    const changed = replacement(messages, m.id);
    out.push(line(m) + (changed ? ` → superseded by #${changed.id} ${changed.text}` : ""));
    const responses = messages.filter(x => x.re === m.id && ["ack", "result"].includes(x.action?.kind ?? ""));
    for (const p of [a.owner!, ...a.reviewers ?? []]) {
      const reports = responses.filter(r => r.authorId === p.id);
      const ack = reports.find(r => r.action!.kind === "ack");
      const results = reports.filter(r => r.action!.kind === "result");
      const returned = results.some(r => !a.revision || r.action!.revision === a.revision);
      const pending = !ack ? "awaiting acknowledgement" : !returned ? "awaiting result" : "";
      out.push(`  ${name(p)} · ${ack ? "acknowledged #" + ack.id : "no acknowledgement"} · ${returned ? "result returned" : "no matching result"}`);
      if (!changed && pending) outstanding.push(`#${m.id} ${name(p)} · ${pending}${a.revision ? " for " + a.revision : ""}`);
      for (const r of reports) out.push(`    ${line(r)}` + (r.action!.kind === "result" && a.revision && r.action!.revision !== a.revision ? ` (does not cover ${a.revision})` : ""));
    }
    if (!changed) for (const file of a.files ?? []) {
      const prior = claims.get(file);
      if (prior && prior.action!.owner!.id !== a.owner!.id) out.push(`  Possible overlap: ${file} with #${prior.id} (${prior.action!.branch ?? "unspecified branch"})`);
      claims.set(file, m);
    }
  }
  out.push("OUTSTANDING", ...(outstanding.length ? outstanding : ["None recorded."]));
  return out.join("\n");
}
