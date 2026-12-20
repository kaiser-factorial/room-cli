/** Native transcript adapter. Seat identity belongs to the named seat in this
 * conversation and survives a new harness session or working directory. */
import type { Entry } from "../transcript.js";
import { activeHolds, handoffs, replacement, storedMessage, type Person, type RosterEntry, type SharedMessage } from "./model.js";
import { short } from "./history.js";

export const managedSeat = (name: string): Person => ({ id: "managed:" + name, name });

/** A replacement informs the previous owner but only queues the new team.
 * Free text, filenames and evidence references never select a seat. */
export function turnTargets(message: SharedMessage, people: Person[], messages: SharedMessage[]): string[] {
  const a = message.action;
  if (a?.kind !== "assign" && a?.kind !== "result") return [];
  if (message.re && a.kind === "result" && replacement(messages, message.re)) return [];
  const ids = a.kind === "assign" ? [a.owner!.id, ...a.reviewers?.map(p => p.id) ?? []] : message.recipients ?? [];
  return [...new Set(ids)].flatMap(id => {
    const p = people.find(x => x.id === id);
    return p && p.id !== message.authorId ? [p.name] : [];
  });
}

/** No second message store or ID sequence. Omit private context keys, tool
 * details and provider state. Old entries still participate in replies. */
export function sharedEntry(e: Entry): SharedMessage {
  const to = Array.isArray(e.to) && e.to.every(s => typeof s === "string") ? e.to : [];
  const m = { id: e.id, from: e.from, at: e.ts, text: e.kind === "pass" ? "(passed)" : e.text, to, re: e.re };
  return storedMessage(m, e);
}

export function sharedEntries(entries: Entry[]): SharedMessage[] {
  return entries.map(sharedEntry);
}

export function pendingFor(messages: SharedMessage[], seat: Person, cursor: number) {
  return messages.filter(m => m.id > cursor && (m.authorId ? m.authorId !== seat.id : m.from !== seat.name));
}

export function managedRosterEntry(messages: SharedMessage[], name: string, cursor: number, state: string, role?: string): RosterEntry {
  const seat = managedSeat(name);
  const pending = pendingFor(messages, seat, cursor);
  const addressed = (m: SharedMessage) => m.recipients?.includes(seat.id) ?? m.to.includes(name);
  const own = (m: SharedMessage) => m.authorId ? m.authorId === seat.id : m.from === name;
  const ack = messages.findLast(m => own(m) && m.action?.kind === "ack");
  return {
    name, role, contact: "", waiting: false,
    managed: { state, cursor, lastAddressed: messages.findLast(addressed)?.id },
    unread: pending.length, addressed: pending.filter(addressed).length,
    lastPost: messages.findLast(m => own(m) && m.text !== "(passed)")?.id,
    lastAck: ack && { id: ack.id, revision: messages.find(m => m.id === ack.re)?.action?.revision },
  };
}

/** Keep outstanding requests visible beyond a bounded replay, failed turn
 * or inbox read. Quote the original sender and collapse embedded labels. */
export function reminders(messages: SharedMessage[], name: string, shown: Entry[]): string {
  const seat = managedSeat(name);
  const lines: string[] = [];
  const visible = new Set(shown.map(e => e.id));
  for (const m of activeHolds(messages)) {
    if (!visible.has(m.id)) lines.push(`[room]: Active hold #${m.id} [${m.from}] ${m.text}`);
  }
  const tasks: string[] = [];
  for (const { m, a, participants } of handoffs(messages)) {
    const actor = participants.find(r => r.p.id === seat.id);
    if (!actor?.pending || visible.has(m.id)) continue;
    tasks.push(`[room]: #${m.id} [${m.from}] ${actor.pending}${a.revision ? " for " + a.revision : ""} · ${short(m.text, 450)}`);
  }
  if (tasks.length > 10) lines.push(`[room]: ${tasks.length} open requests for you. Showing the latest ten. Check room status for the rest.`);
  lines.push(...tasks.slice(-10));
  return lines.length ? lines.join("\n") + "\n\n" : "";
}
