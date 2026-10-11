import { Box, Text, measureElement, useInput, useStdout, type DOMElement } from "ink";
import { useLayoutEffect, useRef, useState } from "react";
import type { TuiStore } from "./store.js";
import type { InputMember } from "./input.js";

/** A bounded, scrollable view: finished transcript blocks already in scrollback stay intact. */
export function ThoughtView({ store, members }: { store: TuiStore; members: InputMember[] }) {
  const { stdout } = useStdout();
  const content = useRef<DOMElement>(null);
  const [height, setHeight] = useState(0);
  const [scroll, setScroll] = useState<number | null>(null);
  const page = Math.max(4, Math.min(16, (stdout.rows ?? 24) - 10));
  const max = Math.max(0, height - page);
  const top = scroll === null ? max : Math.min(scroll, max);
  const blocks = [...store.finished, ...store.live.values()].sort((a, b) => a.id - b.id);
  const traces = blocks.flatMap((b) => b.parts.flatMap((p, i) => p.type === "thought" && p.text.trim()
    ? [{ id: `${b.id}-${i}`, seat: b.seat, bg: b.bg, text: p.text }]
    : []));
  // Measure Ink's wrapped output, including wide characters and terminal resizes.
  useLayoutEffect(() => {
    if (content.current) setHeight(measureElement(content.current).height);
  });
  useInput((_input, key) => {
    if (key.pageUp) setScroll(Math.max(0, top - page));
    else if (key.pageDown) setScroll(top + page >= max ? null : top + page);
  });
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold>Thinking traces</Text>
      <Text dimColor>{`Ctrl+E collapse · PgUp/PgDn scroll${height ? ` · lines ${top + 1}–${Math.min(top + page, height)} of ${height}` : ""}`}</Text>
      {traces.length ? (
        <Box flexDirection="column" height={Math.min(page, height || page)} overflowY="hidden">
          <Box ref={content} flexDirection="column" flexShrink={0} marginTop={-top}>
            {traces.map((trace) => {
              const member = members.find((m) => m.name === trace.seat);
              return (
                <Box key={trace.id} flexDirection="column" flexShrink={0}>
                  <Text bold color={member?.colour === undefined ? "cyan" : `ansi256(${member.colour})`}>{`${trace.seat}${trace.bg ? " (background)" : ""} thinking:`}</Text>
                  <Text>{trace.text.trimEnd()}</Text>
                </Box>
              );
            })}
          </Box>
        </Box>
      ) : <Text dimColor>No thinking traces received yet.</Text>}
    </Box>
  );
}
