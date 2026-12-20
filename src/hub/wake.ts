/** Host-side wake routing. No process handles, credentials or harness commands. */
import { wakeEvent, wakeOutcomes, type WakeEvent, type WakeReceipt } from "@kaiser-factorial/room-protocol";
import { HOST, replacement, type Person, type SharedMessage } from "../coordination/model.js";

export interface Subscription {
  adapter: string;
  allowed?: string[];
  since: number;
}

export interface WakeLog {
  id: number;
  outcome: WakeReceipt["outcome"] | "claimed" | "limited";
  /** Recent peer dispatches and counts for the last 64 reply chains. */
  recent: number[];
  threads: [number, number][];
}

export function subscribe(raw: unknown, people: Person[], since: number, prior?: Subscription): Subscription | undefined {
  if (raw === undefined) return;
  const r = raw as { version?: unknown; adapter?: unknown; from?: unknown };
  if (!r || r.version !== 1 || typeof r.adapter !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(r.adapter))
    throw new Error("Invalid wake registration");
  if (prior) return { ...prior, adapter: r.adapter };
  if (r.from !== undefined && (!Array.isArray(r.from) || !r.from.length || r.from.length > 50))
    throw new Error("Specify 1–50 trusted wake senders");
  const allowed = r.from?.map((name: unknown) => {
    if (name === "host") return HOST;
    const p = people.find(p => typeof name === "string" && p.name.toLowerCase() === name.toLowerCase());
    if (!p) throw new Error("Unknown wake sender. Use host or a connected name from /who.");
    return p.id;
  });
  return { adapter: r.adapter, since, allowed };
}

export interface WakeMember {
  id: string;
  cursor: number;
  subscription?: Subscription;
  wakeLog?: WakeLog;
}

/** A single pending notification covers all unread work. New incoming posts
 * during a burst need no second prompt. Failed dispatches are never replayed. */
export function pendingWake(m: WakeMember, messages: SharedMessage[]): WakeEvent | undefined {
  const sub = m.subscription;
  if (!sub) return;
  const log = m.wakeLog;
  const floor = Math.max(m.cursor, sub.since, log?.id ?? 0);
  for (let i = messages.length - 1; i >= 0 && messages[i].id > floor; i--) {
    const msg = messages[i];
    const event = wakeEvent(msg, m.id, sub.allowed);
    if (!event) continue;
    if (msg.action?.kind === "assign" && replacement(messages, msg.id)) continue;
    if (msg.action?.kind === "result" && msg.re && replacement(messages, msg.re)) continue;
    if (log && log.id > m.cursor && log.outcome !== "failed" && log.outcome !== "limited" && msg.authorId !== HOST) continue;
    return event;
  }
}

/** Bound both long reply chains and fast unthreaded ping-pong. A host
 * direction resets both limits. Persist a claim before any external effect. */
export function claimWake(m: WakeMember, messages: SharedMessage[], event: WakeEvent): WakeLog {
  const previous = m.wakeLog;
  let root = event.id;
  let reset = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.id > event.id) continue;
    if (msg.id === root && msg.re) root = msg.re;
    if (msg.id > (previous?.id ?? 0) && msg.authorId === HOST && msg.recipients?.includes(m.id)) {
      if (msg.id === event.id) return { id: event.id, outcome: "claimed", recent: [], threads: [] };
      reset = true;
    }
    if (msg.id <= root && msg.id <= (previous?.id ?? event.id)) break;
  }
  const now = Date.now();
  const recent = reset ? [] : (previous?.recent ?? []).filter(time => now - time < 60_000);
  const threads = new Map<number, number>(reset ? [] : previous?.threads);
  const count = threads.get(root) ?? 0;
  const limited = recent.length >= 6 || count >= 6;
  if (!limited) {
    recent.push(now);
    threads.delete(root);
    threads.set(root, count + 1);
  }
  return { id: event.id, outcome: limited ? "limited" : "claimed", recent, threads: [...threads].slice(-64) };
}

export function finishWake(m: WakeMember, receipt: { id: number; outcome: unknown }): WakeLog {
  const outcome = wakeOutcomes.find(value => value === receipt.outcome);
  if (!m.subscription || !m.wakeLog || m.wakeLog.id !== receipt.id || m.wakeLog.outcome !== "claimed" ||
      !outcome) throw new Error("No matching wake claim or invalid receipt");
  return { ...m.wakeLog, outcome };
}
