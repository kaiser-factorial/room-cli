import { Box, Text, useInput, usePaste } from "ink";
import { useEffect, useRef, useState } from "react";
import { completionAt, insertChoice, isCommand, mentionHints, needsRoster, pageOf, tokenAt, type InputMember } from "../completion.js";
import { nameColour } from "../names.js";
import { directId, receiptDuration, type PostRef } from "../delivery.js";
import { sanitizeForTerminal } from "../terminal.js";

export type { InputMember } from "../completion.js";
export interface InputSpan { text: string; colour?: string }
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Recognize whole commands and room mentions, excluding emails and code. */
export function inputSpans(value: string, members: InputMember[], cursor?: number): InputSpan[] {
  const ranges: Array<{ start: number; end: number; colour: string }> = [];
  const command = /^(\s*)(\/\S+)/.exec(value);
  if (command && isCommand("native", command[2])) {
    ranges.push({ start: command[1].length, end: command[0].length, colour: "yellow" });
  }
  const mentions = /```[\s\S]*?(?:```|$)|`[^`\n]*(?:`|$)|(?:^|[\s(,;:>"'*_])(@([\w.-]+)!?)/g;
  for (const m of value.matchAll(mentions)) {
    if (!m[1]) continue;
    const key = m[2].toLowerCase();
    const name = members.some(c => c.name.toLowerCase() === key) ? key : key.replace(/\.+$/, "");
    const member = members.find(c => c.name.toLowerCase() === name);
    if (!member && name !== "all") continue;
    const start = m.index! + m[0].length - m[1].length;
    ranges.push({ start, end: start + (key === name ? m[1].length : 1 + name.length), colour: `ansi256(${member?.colour ?? nameColour(name)})` });
  }
  const token = cursor === undefined ? undefined : tokenAt(value, cursor);
  if (token && !ranges.some(r => r.start === token.start)) {
    ranges.push({ ...token, colour: token.prefix.startsWith("/") ? "yellow" : "cyan" });
  }
  const spans: InputSpan[] = [];
  let from = 0;
  for (const range of ranges.sort((a, b) => a.start - b.start)) {
    if (range.start < from) continue;
    if (range.start > from) spans.push({ text: value.slice(from, range.start) });
    spans.push({ text: value.slice(range.start, range.end), colour: range.colour });
    from = range.end;
  }
  if (from < value.length) spans.push({ text: value.slice(from) });
  return spans;
}

/** Text and its cursor are rendered separately, so styling never enters the submitted value. */
export function InputText({ value, members, cursor }: { value: string; members: InputMember[]; cursor?: number }) {
  let offset = 0;
  return (
    <Text>
      {inputSpans(value, members, cursor).map((span, i) => {
        const start = offset;
        offset += span.text.length;
        const at = cursor === undefined ? -1 : cursor - start;
        const selected = at >= 0 && at < span.text.length;
        const width = selected ? [...segmenter.segment(span.text.slice(at))][0].segment.length : 0;
        return (
          <Text key={i} color={span.colour} bold={!!span.colour}>
            {selected ? <>{span.text.slice(0, at)}<Text inverse>{span.text.slice(at, at + width)}</Text>{span.text.slice(at + width)}</> : span.text}
          </Text>
        );
      })}
      {cursor === value.length ? <Text inverse> </Text> : null}
    </Text>
  );
}

export interface DeliveryProps {
  roster?: () => InputMember[];
  watchPosts?: (show: (post: PostRef) => void) => () => void;
}

export function RoomInput({ value, onChange, onSubmit, members: chips, roster, watchPosts, human }: DeliveryProps & {
  value: string;
  onChange: (value: string) => void;
  onSubmit: (value: string) => void;
  members: InputMember[];
  human: string;
}) {
  // Ink can deliver several key events from one read before React renders.
  // Keep the in-progress edit synchronous so Down, Tab and text compose.
  const [state, setState] = useState({ value, at: value.length, selected: "", dismissed: false });
  const [live, setLive] = useState<InputMember[]>();
  const [receipt, setReceipt] = useState<number>();
  useEffect(() => watchPosts?.(post => setReceipt(directId(post))), [watchPosts]);
  useEffect(() => {
    if (!receipt) return;
    const timer = setTimeout(() => setReceipt(undefined), receiptDuration);
    return () => clearTimeout(timer);
  }, [receipt]);
  const showStatus = !state.dismissed && (!!receipt || needsRoster(state.value, state.at));
  useEffect(() => {
    if (!roster || !showStatus) { setLive(undefined); return; }
    const refresh = () => setLive(roster());
    refresh();
    const timer = setInterval(refresh, 1000);
    return () => clearInterval(timer);
  }, [roster, showStatus]);
  const members = live ?? chips;
  const latest = useRef(state);
  const update = (next: typeof state) => {
    setReceipt(undefined);
    latest.current = next;
    setState(next);
  };
  const edit = (value: string, at: number) => {
    update({ value, at, selected: "", dismissed: false });
    onChange(value);
  };
  const menu = ({ value, at, selected, dismissed }: typeof state) => {
    const match = dismissed ? undefined : completionAt(value, at, "native", members);
    const count = match?.choices.length ?? 0;
    return { match, count, picked: Math.max(0, match?.choices.findIndex(c => c.name === selected) ?? 0) };
  };
  const complete = () => {
    const { match, count, picked } = menu(latest.current);
    if (!match || !count) return;
    const result = insertChoice(latest.current.value, match, match.choices[picked]);
    edit(result.value, result.cursor);
  };
  const insert = (input: string) => {
    const { value, at } = latest.current;
    const text = sanitizeForTerminal(input);
    if (text) edit(value.slice(0, at) + text + value.slice(at), at + text.length);
  };
  // Bracketed paste stays literal, even when it contains tabs or newlines.
  usePaste(insert);
  useInput((input, key) => {
    const { value, at } = latest.current;
    const { match, count, picked } = menu(latest.current);
    const move = (at: number) => update({ value, at, selected: "", dismissed: false });
    const boundaries = [...segmenter.segment(value)].map((s) => s.index).concat(value.length);
    const previous = boundaries.findLast((n) => n < at) ?? 0;
    const next = boundaries.find((n) => n > at) ?? value.length;
    if (key.ctrl) {
      if (input === "a") move(0);
      else if (input === "u") edit(value.slice(at), 0);
      else if (input === "k") edit(value.slice(0, at), at);
      else if (input === "w") {
        const before = value.slice(0, at).replace(/\S+\s*$/, "");
        edit(before + value.slice(at), before.length);
      }
      // Ctrl+E and Ctrl+C belong to the room, never to the draft.
      return;
    }
    if (key.escape) { update({ ...latest.current, dismissed: true }); return; }
    if (key.meta || key.super || key.pageUp || key.pageDown) return;
    if (key.upArrow || key.downArrow) {
      if (match && count) {
        const next = (picked + (key.upArrow ? -1 : 1) + count) % count;
        update({ ...latest.current, selected: match.choices[next].name });
      }
      return;
    }
    if (key.tab) { complete(); return; }
    if (key.return) {
      // Completing a partial command never executes it on the same keypress.
      if (count && (!match?.exact || picked !== 0)) { complete(); return; }
      edit("", 0);
      onSubmit(value);
      return;
    }
    if (key.home) { move(0); return; }
    if (key.end) { move(value.length); return; }
    if (key.leftArrow) { move(previous); return; }
    if (key.rightArrow) { move(next); return; }
    if (key.backspace) { edit(value.slice(0, previous) + value.slice(at), previous); return; }
    if (key.delete) { edit(value.slice(0, at) + value.slice(next), at); return; }
    for (const [i, text] of input.split("\t").entries()) {
      if (i) complete();
      insert(text);
    }
  });
  const { match, count, picked } = menu(state);
  const page = match && count ? pageOf(match, picked) : undefined;
  const rows = page?.rows ?? (!match && showStatus ? mentionHints(value, members, receipt) : []);
  return (
    <Box flexDirection="column">
      {(rows.length > 0 || match?.notice) && (
        <Box flexDirection="column" marginTop={1}>
          {page && <Text dimColor wrap="truncate-end">{page.title}</Text>}
          {rows.map((c, i) => (
            <Text key={c.name} inverse={page && page.from + i === picked} wrap="truncate-end">
              {page && page.from + i === picked ? "› " : "  "}<Text bold color={c.colour === undefined ? "yellow" : `ansi256(${c.colour})`}>{c.name}</Text>{c.args ? ` ${c.args}` : ""}
              {c.tone ? <Text color={`ansi256(${c.tone})`}>{`  ● ${c.description}`}</Text> : <Text dimColor>{`  ${c.description}`}</Text>}
            </Text>
          ))}
          {match?.notice && <Text color="yellow" wrap="truncate-end">{match.notice}</Text>}
        </Box>
      )}
      <Box><Text bold>{`${human}> `}</Text><InputText value={value} members={members} cursor={state.at} /></Box>
    </Box>
  );
}
