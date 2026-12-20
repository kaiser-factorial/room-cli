/** Decide who is eligible before selecting a delivery mechanism. The only
 * thing passed to a dispatcher is a reference to an authoritative post. */
import { mentionsIn, wakeEvent, type WakeEvent } from "@kaiser-factorial/room-protocol";
import { replacement, type Person, type SharedMessage } from "./model.js";

export type WakeMode = "all" | "last" | "addressed";

export function untaggedAudience(mode?: WakeMode): string {
  return mode === "addressed" ? "nobody" : mode === "last" ? "whoever spoke last" : "everyone";
}

export function checkIn(name: string): string {
  return `@${name} Please check your Room inbox.`;
}

/** Never infer identity from a reused display name. A reply can explicitly
 * redirect to a live recipient even when the original author has left. */
export function replyAudience(
  parent: Pick<SharedMessage, "id" | "authorId" | "from">,
  actor: string | undefined, people: Person[], explicit: string[], text: string,
): string[] {
  const names = people.map(p => p.name.toLowerCase());
  const unknown = mentionsIn(text, names).filter(n => n.toLowerCase() !== "all" && !names.includes(n.toLowerCase()));
  if (unknown.length) throw new Error(`Not sent. Unresolved: @${unknown.join(", @")}. Would address ${explicit.join(", ") || parent.from}. Check /who and edit the reply.`);
  if (explicit.length) return explicit;
  const original = people.find(p => p.id === parent.authorId);
  if (!original) {
    const reused = names.includes(parent.from.toLowerCase());
    throw new Error(`Not sent. #${parent.id} author ${parent.from} ${!parent.authorId ? "has no recorded identity" : reused ? "has been replaced by a different seat" : "is disconnected"}. Check /who and explicitly tag the intended recipient.`);
  }
  return original.id === actor ? [] : [original.name];
}

type Link = Pick<SharedMessage, "id" | "re" | "action">;

export function addressedWake(
  message: SharedMessage, recipient: string, transcript: Link[], allowed?: readonly string[],
): WakeEvent | undefined {
  const event = wakeEvent(message, recipient, allowed);
  if (!event) return;
  const a = message.action;
  if (a?.kind === "assign") {
    // The old team receives the replacement notice in history, but only
    // the new owner and reviewers should be asked to start work.
    if (a.owner?.id !== recipient && !a.reviewers?.some(r => r.id === recipient)) return;
    if (replacement(transcript, message.id)) return;
  }
  if (a?.kind === "result" && message.re && replacement(transcript, message.re)) return;
  return event;
}

/** Push delivery uses the same decision as an individual polling subscriber.
 * Keep the specified order even when replacing a task with different roles. */
export function directedPlan(message: SharedMessage, people: Person[], transcript: Link[]) {
  const a = message.action;
  const ids = a?.kind === "assign" ? [a.owner!.id, ...(a.reviewers ?? []).map(p => p.id)] : message.recipients ?? [];
  const targets: string[] = [];
  let event: WakeEvent | undefined;
  for (const id of new Set(ids)) {
    const person = people.find(p => p.id === id);
    if (!person) continue;
    const next = addressedWake(message, id, transcript);
    if (!next) continue;
    event = next;
    targets.push(person.name);
  }
  return { targets, event };
}
