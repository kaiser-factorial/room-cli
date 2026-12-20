import { Box, Text, useInput } from "ink";
import { useState } from "react";
import { SLASH_COMMANDS } from "../../commands.js";
import { nameColour } from "../names.js";
import { sanitizeForTerminal } from "../terminal.js";

export interface InputMember { name: string; colour?: number }
export interface InputSpan { text: string; colour?: string }
const commandNames = new Set(SLASH_COMMANDS.flatMap((c) => [c.name, ...(c.aliases ?? [])]));
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Recognize whole commands and room mentions, excluding emails and code. */
export function inputSpans(value: string, members: InputMember[]): InputSpan[] {
  const ranges: Array<{ start: number; end: number; colour: string }> = [];
  const command = /^(\s*)(\/\S+)/.exec(value);
  if (command && commandNames.has(command[2])) {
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
      {inputSpans(value, members).map((span, i) => {
        const start = offset;
        offset += span.text.length;
        const at = cursor === undefined ? -1 : cursor - start;
        const selected = at >= 0 && at < span.text.length;
        const width = selected ? [...segmenter.segment(span.text.slice(at))][0].segment.length : 0;
        return (
          <Text key={i} color={span.colour} bold={!!span.colour && span.text.startsWith("@")}>
            {selected ? <>{span.text.slice(0, at)}<Text inverse>{span.text.slice(at, at + width)}</Text>{span.text.slice(at + width)}</> : span.text}
          </Text>
        );
      })}
      {cursor === value.length ? <Text inverse> </Text> : null}
    </Text>
  );
}

export function RoomInput({ value, onChange, onSubmit, members, human }: {
  value: string;
  onChange: (value: string) => void;
  onSubmit: (value: string) => void;
  members: InputMember[];
  human: string;
}) {
  const [cursor, setCursor] = useState(value.length);
  const [selected, setSelected] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const prefix = /^\s*(\/[^\s]*)$/.exec(value)?.[1];
  const matches = !dismissed && prefix
    ? SLASH_COMMANDS.filter((c) => c.name.startsWith(prefix) || c.aliases?.some((a) => a.startsWith(prefix)))
    : [];
  const picked = Math.min(selected, Math.max(0, matches.length - 1));
  const edit = (text: string, at: number) => {
    onChange(text);
    setCursor(at);
    setSelected(0);
    setDismissed(false);
  };
  const complete = () => {
    const c = matches[picked];
    if (!c) return;
    const text = `${value.match(/^\s*/)?.[0] ?? ""}${c.name} `;
    edit(text, text.length);
  };
  useInput((input, key) => {
    const at = Math.min(cursor, value.length);
    const boundaries = [...segmenter.segment(value)].map((s) => s.index).concat(value.length);
    const previous = boundaries.findLast((n) => n < at) ?? 0;
    const next = boundaries.find((n) => n > at) ?? value.length;
    if (key.ctrl) {
      if (input === "a") setCursor(0);
      else if (input === "u") edit(value.slice(at), 0);
      else if (input === "k") edit(value.slice(0, at), at);
      else if (input === "w") {
        const before = value.slice(0, at).replace(/\S+\s*$/, "");
        edit(before + value.slice(at), before.length);
      }
      // Ctrl+E and Ctrl+C belong to the room, never to the draft.
      return;
    }
    if (key.meta || key.super || key.pageUp || key.pageDown) return;
    if (key.escape) { setDismissed(true); return; }
    if (key.upArrow || key.downArrow) {
      if (matches.length) setSelected((picked + (key.upArrow ? -1 : 1) + matches.length) % matches.length);
      return;
    }
    if (key.tab) { complete(); return; }
    if (key.return) {
      // Completing a partial command never executes it on the same keypress.
      if (matches.length && prefix && !commandNames.has(prefix)) { complete(); return; }
      edit("", 0);
      onSubmit(value);
      return;
    }
    if (key.home) { setCursor(0); return; }
    if (key.end) { setCursor(value.length); return; }
    if (key.leftArrow) { setCursor(previous); return; }
    if (key.rightArrow) { setCursor(next); return; }
    if (key.backspace) { edit(value.slice(0, previous) + value.slice(at), previous); return; }
    if (key.delete) { edit(value.slice(0, at) + value.slice(next), at); return; }
    const text = sanitizeForTerminal(input);
    if (text) edit(value.slice(0, at) + text + value.slice(at), at + text.length);
  });
  const from = Math.floor(picked / 6) * 6;
  return (
    <Box flexDirection="column">
      {matches.length > 0 ? (
        <Box flexDirection="column" marginTop={1}>
          <Text dimColor>{`Commands ${from + 1}–${Math.min(from + 6, matches.length)} of ${matches.length} · ↑↓ choose · Tab complete · Esc dismiss`}</Text>
          {matches.slice(from, from + 6).map((c, i) => (
            <Text key={c.name} inverse={from + i === picked}>
              {from + i === picked ? "› " : "  "}<Text color="yellow">{c.name}</Text>{c.args ? ` ${c.args}` : ""}<Text dimColor>{`  ${c.description}`}</Text>
            </Text>
          ))}
        </Box>
      ) : null}
      <Box><Text bold>{`${human}> `}</Text><InputText value={value} members={members} cursor={Math.min(cursor, value.length)} /></Box>
    </Box>
  );
}
