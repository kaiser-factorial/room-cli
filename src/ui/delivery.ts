import { HOST, type RosterEntry } from "../coordination/model.js";
import type { Transcript } from "../transcript.js";
import type { SeatConfig } from "../seat/types.js";
import { NAMED_COLOURS as colours, seatColour } from "./colours.js";
import type { InputMember } from "./completion.js";

const positiveId = (n?: number): n is number => Number.isSafeInteger(n) && n! > 0;

export const receiptDuration = 30_000;
export type PostRef = { id: number; to?: string[] };

/** Only observe successfully appended human posts, never keystrokes or a
 * rejected/held draft. Attach terminals have their own sender identity. */
export function onHumanPost(transcript: Transcript, show: (post: PostRef) => void) {
  return transcript.onAppend(entry => {
    if (entry.authorId === HOST && entry.kind === "message") show(entry);
  });
}

export function directId(post: PostRef) {
  return post.to?.length && !post.to.includes("all") ? post.id : undefined;
}

/** Show current availability separately from evidence about the sender's
 * last direct post. Never attach a different post's wake to this one. */
function statusFor(m: RosterEntry) {
  const { managed, wake, delivery } = m;
  const parts: string[] = [];
  let tone = colours.green;
  if (m.disconnected) {
    parts.push("offline", "reconnect");
    tone = colours.amber;
  } else if (managed) {
    const [state, muted] = managed.state.split(", ");
    const queued = /^queued \(\d+\)$/.test(state);
    const label = state === "idle" ? "ready" : state === "answering" ? "working" :
      state === "working in the background" ? "background" : state === "benched" || queued ? state : "unknown";
    parts.push("native", label);
    if (label !== "ready") tone = label === "benched" || label === "unknown" ? colours.amber : colours.teal;
    if (muted) parts.push("muted");
    if (wake?.state === "paused") {
      parts.push("wakes paused");
      tone = colours.amber;
    }
  } else {
    parts.push("joined");
    if (m.waiting) parts.push("waiting");
    if (wake?.acceptsSender === false) parts.push("no wake from you");
    else if (wake?.state === "listening") parts.push("listening");
    else if (wake?.state === "registered") parts.push("registered");
    else if (wake?.state === "paused") parts.push("wakes paused");
    else parts.push("wake off");
    if (wake?.state !== "listening" || wake.acceptsSender === false) tone = m.waiting ? colours.teal : colours.amber;
  }

  if (delivery && positiveId(delivery.id)) {
    const last = wake?.last;
    const outcome = last?.id === delivery.id ? last.outcome.split(" · ").at(-1) : undefined;
    // Stop reasons can come from a harness. Keep control bytes and arbitrary
    // protocol text out of the terminal, including in plain-text mode.
    const result = outcome && /^[a-z][a-z _-]{0,28}$/.test(outcome) ? outcome : undefined;
    const receipt = managed ? result ?? (delivery.cursorPassed ? "cursor passed" : "pending")
      : delivery.cursorPassed ? "read" : "unread";
    parts.push(`#${delivery.id} ${receipt}`);
    if (!managed && result) parts.push(`wake ${result}`);
    if (positiveId(delivery.reply)) parts.push(`reply #${delivery.reply}`);
    if (result && ["failed", "uncertain", "limited", "resume-warning", "cancelled"].includes(result)) tone = colours.red;
  } else if (positiveId(m.addressed)) {
    parts.push(`${m.addressed} addressed`);
  }
  return { description: parts.join(" · "), tone };
}

export function pickerMembers(rows: RosterEntry[], seats: readonly SeatConfig[] = []): InputMember[] {
  const active = new Set(rows.filter(m => !m.disconnected).map(m => m.name.toLowerCase()));
  return rows.filter(m => /^[\w.-]+$/.test(m.name) && (!m.disconnected || !active.has(m.name.toLowerCase()))).map(m => {
    const config = seats.find(s => s.name === m.name);
    return {
      name: m.name, colour: config && seatColour(config), joined: !m.managed,
      offline: m.disconnected, status: statusFor(m), deliveryId: m.delivery?.id,
    };
  });
}
