/**
 * The canonical room transcript: one JSON object per line, append-only.
 * Seats never read this file; the room reads it to build each seat's delta.
 */
import { resolveReply } from "@kaiser-factorial/room-protocol";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { dirname } from "node:path";
import type { Step } from "./activity.js";
import { replacement, type SharedMessage } from "./coordination/model.js";

export type EntryKind = "message" | "pass" | "commit" | "system";

/** Optional on old transcripts. Never copy a provider session or endpoint. */
type Routing = Partial<Pick<SharedMessage, "authorId" | "recipients" | "to" | "action">>;

export interface Entry extends Routing {
  /** Monotonic, 1-based. Cursors are entry ids. */
  id: number;
  ts: string;
  /** Seat name, the human's name, or "room" for system and commit entries. */
  from: string;
  kind: EntryKind;
  /** A join or leave event visible to participants. Other system entries stay local. */
  presence?: boolean;
  text: string;
  /** Id of the entry this message is replying to, when given with /re. */
  re?: number;
  /** The turn this entry closes, in order, when the seat made tool calls in it. */
  steps?: { seat: string; items: Step[] };
  /** Older rooms: the turn's tool calls, unordered. Read, no longer written. */
  activity?: { seat: string; lines: string[] };
  /** Room-owned native context key; never a provider session id. */
  contextId?: string;
}

export class Transcript {
  readonly entries: Entry[] = [];
  private readonly observers = new Set<(entry: Entry) => void>();

  onAppend(observer: (entry: Entry) => void): () => void {
    this.observers.add(observer);
    return () => this.observers.delete(observer);
  }
  /** Lines that did not parse on open, e.g. a torn last line after a crash. */
  skipped = 0;

  private constructor(readonly path: string) {}

  static open(path: string): Transcript {
    const t = new Transcript(path);
    // An archived room: unpack its transcript to go on appending.
    if (!existsSync(path) && existsSync(path + ".gz")) {
      writeFileSync(path, gunzipSync(readFileSync(path + ".gz")), { mode: 0o600 });
      rmSync(path + ".gz");
    }
    if (existsSync(path)) {
      for (const line of readFileSync(path, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line) as Entry;
          if (typeof e.id !== "number" || typeof e.from !== "string" || typeof e.text !== "string") throw new Error("shape");
          t.entries.push(e);
        } catch {
          t.skipped += 1;
        }
      }
    } else {
      mkdirSync(dirname(path), { recursive: true });
    }
    if (existsSync(path)) chmodSync(path, 0o600);
    return t;
  }

  get last(): number {
    return this.entries.length ? this.entries[this.entries.length - 1].id : 0;
  }

  append(from: string, kind: EntryKind, text: string, steps?: Entry["steps"], contextId?: string, re?: number, routing?: Routing & { presence?: boolean }): Entry {
    const entry: Entry = { id: this.last + 1, ts: new Date().toISOString(), from, kind, text };
    if (routing) {
      const { authorId, recipients, to, action } = routing;
      Object.assign(entry, { authorId, recipients, to, action });
      if (routing.presence && kind === "system" && from === "room") entry.presence = true;
    }
    if (re !== undefined) entry.re = re;
    if (steps?.items.some((i) => "tool" in i)) entry.steps = steps;
    if (contextId) entry.contextId = contextId;
    appendFileSync(this.path, JSON.stringify(entry) + "\n", { mode: 0o600 });
    this.entries.push(entry);
    for (const observer of this.observers) observer(entry);
    return entry;
  }

  /** Entries after `cursor`, oldest first. */
  since(cursor: number): Entry[] {
    return this.entries.filter((e) => e.id > cursor);
  }
}

/** renderDelta can read the original text from interleaved tool steps instead
 * of entry.text. Count those steps in a fresh seat's historical context budget
 * and shorten a copy only. The live request and wake bypass this function. */
export function historyExcerpt(entry: Entry, hasTools: boolean): { entry: Entry; size: number } {
  const steps = entry.steps?.items ?? [];
  const legacy = entry.activity?.lines ?? [];
  const trace = steps.reduce((n, s) => n + 24 + ("tool" in s ? s.tool : s.text).length, 0);
  const size = Math.max(entry.text.length, trace) + legacy.reduce((n, line) => n + line.length + 5, 0);
  if (size <= 2000) return { entry, size };
  const recover = hasTools ? "use show for full text" : "ask for full text in the room";
  const notice = `[entry #${entry.id} shortened, ${recover}]`;
  const text = entry.text.length > 2000 ? entry.text.slice(0, 2000) + "… " + notice : entry.text;
  const toolNote = (steps.length || legacy.length) && text === entry.text ? { seat: entry.steps?.seat ?? entry.activity!.seat, lines: [notice] } : undefined;
  return { entry: { ...entry, text, steps: undefined, activity: toolNote }, size: text.length + (toolNote ? notice.length : 0) };
}

/** A line that looks like a speaker label, e.g. `[Corina]: ...` or `  [room]: ...`. */
const LABEL_LINE = /^(\s*)((?:#\d+\s+)?\[[^\]\n]+\](?: ↳ #\d+)?:)/;

/**
 * Seats are untrusted participants. A line inside a seat's message that
 * looks like a label is quoted so the next seat reads it as that seat's
 * text, not as the human or the room speaking.
 */
export function neutralizeLabels(text: string): string {
  return text
    .split("\n")
    .map((line) => (LABEL_LINE.test(line) ? `> ${line}` : line))
    .join("\n");
}

/**
 * Render a delta for one seat as the `[Name]: text` block the web app uses.
 * The seat's own entries are skipped: its harness already holds them.
 * `trusted` names whose text is rendered verbatim (the human, the room).
 * `numbered` labels the entire handoff or just the post that triggered a wake.
 */
export function renderDelta(entries: Entry[], forSeat: string, trusted: string[] = [], currentContextId?: string, includeUnscopedOwn = false, numbered: boolean | number = false, allEntries?: Entry[]): string {
  const lines: string[] = [];
  for (const e of entries) {
    const includeEntryIds = numbered === true || numbered === e.id;
    const ownContext = e.from === forSeat && (currentContextId === undefined || e.contextId === currentContextId || (!e.contextId && !includeUnscopedOwn));
    const skipOwn = ownContext && (e.kind === "message" || e.kind === "pass");
    // Keep ordinary handoffs on one line. Actions and tool sequences need
    // an explicit header for supersession and multi-part activity.
    const inline = includeEntryIds && !e.action && !e.steps && !e.activity;
    if (!inline && (includeEntryIds || e.action) && !skipOwn) {
      const changed = e.action && allEntries && replacement(allEntries, e.id);
      lines.push(`[room]: Transcript entry #${e.id}` + (changed ? ` (superseded by #${changed.id})` : ""));
    }
    if (e.activity && (e.activity.seat !== forSeat || !ownContext)) {
      lines.push(`[room]: ${e.activity.seat}'s tool calls this turn:\n${e.activity.lines.map((l) => `  - ${l}`).join("\n")}`);
    }
    if (skipOwn) continue;
    // Another seat's turn with tool calls reads in the order it happened: each call is
    // the room's line, what the seat said between them is the seat's.
    if (e.steps && (e.steps.seat !== forSeat || !ownContext)) {
      const seat = e.steps.seat;
      const own = e.kind === "message" && e.from === seat && !e.action;
      const turn = e.steps.items
        .filter((i) => own || "tool" in i)
        .map((i) => ("tool" in i ? `[room]: ${seat} tool: ${i.tool}` : `[${seat}]: ${neutralizeLabels(i.text)}`));
      if (e.kind === "pass") turn.push(`[room]: ${seat} passed.`);
      if (e.kind === "system" || e.kind === "commit") turn.push(`[room]: ${e.text}`);
      if (turn.length) lines.push(turn.join("\n"));
      if (!e.action) continue;
    }
    switch (e.kind) {
      case "message": {
        if (e.re !== undefined && allEntries) {
          const parent = resolveReply(e.re, id => allEntries.find(p => p.id === id));
          if (parent) lines.push(`[room]: (↳ re #${e.re} [${parent.from}]: ${parent.text.split("\n")[0].slice(0, 120)})`);
        }
        lines.push(`${inline ? `#${e.id} ` : ""}[${e.from}]${e.re !== undefined ? ` ↳ #${e.re}` : ""}: ${trusted.includes(e.from) ? e.text : neutralizeLabels(e.text)}`);
        break;
      }
      case "pass":
        lines.push(`[room]: ${inline ? `#${e.id} ` : ""}${e.from} passed.`);
        break;
      case "commit":
      case "system":
        lines.push(`[room]: ${inline ? `Transcript entry #${e.id} · ` : ""}${e.presence ? neutralizeLabels(e.text) : e.text}`);
        break;
    }
  }
  return lines.join("\n\n");
}
