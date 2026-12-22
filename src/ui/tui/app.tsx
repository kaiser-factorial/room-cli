/**
 * The room in Ink. Finished blocks go to <Static>, so they land in the
 * terminal's own scrollback (scroll, search, and copy work as usual); what
 * is still happening is redrawn below them: each seat mid-turn, a status
 * bar with what every seat is doing, and the input, or a seat's question.
 */
import { Box, Static, Text, useInput } from "ink";
import { useEffect, useState } from "react";
import { THOUGHT_BRIEF, type Block, type Part, type ThoughtMode, type TuiStore } from "./store.js";
import { nameColour, TerminalNames } from "../names.js";
import { renderMarkdown } from "../markdown.js";
import { InputText, RoomInput, type DeliveryProps } from "./input.js";
import { SkillPicker } from "./skill-picker.js";
import { ThoughtView } from "./thoughts.js";
import { parseSkillArguments } from "../../skill-commands.js";
import type { Skill, SkillFilter } from "../../skills.js";

export interface SeatChip {
  name: string;
  joined?: boolean;
  /** 256-colour index, when the seat has one. */
  colour?: number;
  benched: boolean;
  background: boolean;
}

export interface AppProps extends DeliveryProps {
  store: TuiStore;
  human: string;
  room: string;
  /** Seats and flags, read on every redraw. */
  seats: () => SeatChip[];
  flags: () => string[];
  onSubmit: (text: string) => void;
  /** Active skills offered by /skills; selected instructions are read without activation. */
  skills?: () => Skill[];
  /** Lines a live block keeps on screen; the rest scrolls into view when it finishes. */
  liveLines?: number;
}

const colourOf = (chip?: SeatChip) => (chip ? `ansi256(${chip.colour ?? nameColour(chip.name)})` : "cyan");

function PartView({ part, thoughts = "brief", names }: { part: Part; thoughts?: ThoughtMode; names?: TerminalNames }) {
  if (part.type === "tool") return <Text dimColor>{part.line}</Text>;
  if (part.type === "thought") {
    if (thoughts === "off") return null;
    const flat = part.text.replace(/\s+/g, " ").trim();
    const text = thoughts === "full" ? part.text.trimEnd() : flat.length > THOUGHT_BRIEF ? `${flat.slice(0, THOUGHT_BRIEF - 1)}…` : flat;
    return <Text dimColor italic>{`thinking: ${text}`}</Text>;
  }
  return <Text dimColor={part.dim}>{renderMarkdown(part.text.replace(/\n+$/, ""), { enabled: !process.env.NO_COLOR, prose: text => names?.highlight(text) ?? text })}</Text>;
}

/** Only the last `max` lines of a growing block, so a long reply does not push the input off screen. */
function tail(parts: Part[], max: number): { parts: Part[]; hidden: number } {
  const lines = parts.map((p) => (p.type !== "tool" ? p.text.split("\n").length : 1));
  let total = 0;
  let from = parts.length;
  while (from > 0 && total + lines[from - 1] <= max) total += lines[--from];
  if (from === parts.length && parts.length) {
    // One part longer than the window: show its end.
    const last = parts.at(-1)!;
    if (last.type !== "tool") {
      const all = last.text.split("\n");
      return { parts: [{ type: last.type, text: all.slice(-max).join("\n") }], hidden: all.length - max + parts.length - 1 };
    }
  }
  const hidden = lines.slice(0, from).reduce((a, b) => a + b, 0);
  return { parts: parts.slice(from), hidden };
}

export function BlockView({ block, chip, human, live, maxLines, thoughts = "brief", chips = [] }: { block: Block; chip?: SeatChip; human: string; live?: boolean; maxLines?: number; thoughts?: ThoughtMode; chips?: SeatChip[] }) {
  const names = new TerminalNames(!process.env.NO_COLOR);
  names.add(human);
  for (const c of chips) names.add(c.name, c.colour);
  if (block.kind === "status") return <Text dimColor>{`  [room] ${(block.parts[0] as { text: string }).text}`}</Text>;
  if (block.kind === "pass") return <Text dimColor italic>{`  ${(block.parts[0] as { text: string }).text}`}</Text>;
  if (block.kind === "info") {
    return (
      <Box flexDirection="column" marginTop={1}>
        {block.parts.map((p, i) => (
          <PartView key={i} part={p} names={names} />
        ))}
      </Box>
    );
  }
  if (block.kind === "human") {
    return (
      <Box marginTop={1}>
        <Text bold color={`ansi256(${nameColour(human)})`}>{`${human}> `}</Text>
        {block.re !== undefined && <Text dimColor>{`↳ #${block.re} `}</Text>}
        <InputText value={(block.parts[0] as { text: string }).text} members={chips} />
      </Box>
    );
  }
  const parts = block.parts.flatMap((p): Part[] => {
    if (p.type !== "thought") return [p];
    if (thoughts === "off") return [];
    return [{ ...p, text: thoughts === "brief" ? p.text.replace(/\s+/g, " ").trim() : p.text }];
  });
  if (!parts.length) return null;
  const shown = live && maxLines ? tail(parts, maxLines) : { parts, hidden: 0 };
  const colour = colourOf(chip);
  return (
    <Box
      flexDirection="column"
      marginTop={1}
      borderStyle={block.bg ? "bold" : undefined}
      borderLeft={block.bg}
      borderRight={false}
      borderTop={false}
      borderBottom={false}
      borderColor={colour}
      paddingLeft={block.bg ? 1 : 0}
    >
      <Text>
        <Text bold color={colour}>
          {block.seat}
        </Text>
        {block.bg ? <Text dimColor> (background)</Text> : null}
        {live ? <Text dimColor> …</Text> : null}
      </Text>
      {shown.hidden > 0 ? <Text dimColor>{`  ⋮ ${shown.hidden} more lines above`}</Text> : null}
      {shown.parts.map((p, i) => (
        <PartView key={i} part={p} thoughts={thoughts} names={names} />
      ))}
    </Box>
  );
}

function StatusBar({ chips, doing, flags, room }: { chips: SeatChip[]; doing: Map<string, string>; flags: string[]; room: string }) {
  return (
    <Box marginTop={1} flexWrap="wrap" columnGap={2}>
      <Text dimColor>{room}</Text>
      {chips.map((c) => {
        const now = c.joined ? "joined" : c.benched ? "benched" : doing.get(c.name) ?? (c.background ? "working (bg)" : "idle");
        const busy = !c.joined && now !== "idle" && now !== "benched";
        return (
          <Text key={c.name}>
            <Text color={c.benched ? "gray" : colourOf(c)} bold>
              {busy ? "● " : "○ "}
              {c.name}
            </Text>
            <Text dimColor>{` ${now}`}</Text>
          </Text>
        );
      })}
      {flags.map((f) => (
        <Text key={f} dimColor>
          {f}
        </Text>
      ))}
    </Box>
  );
}

function QuestionBar({ store, chips }: { store: TuiStore; chips: SeatChip[] }) {
  const ask = store.asks[0];
  useInput((input, key) => {
    if (!ask || key.ctrl || key.meta) return;
    const choice = ({ a: "allow", A: "allow_always", d: "deny", c: "cancel" } as const)[input as "a" | "A" | "d" | "c"];
    if (choice) ask.resolve(choice);
  });
  if (!ask) return null;
  const chip = chips.find((c) => c.name === ask.req.seat);
  return (
    <Box flexDirection="column" marginTop={1} borderStyle="round" borderColor={colourOf(chip)} paddingX={1}>
      <Text>
        <Text bold>? </Text>
        <Text bold color={colourOf(chip)}>
          {ask.req.seat}
        </Text>
        {ask.req.kind === "limit" ? ` ${ask.req.title}` : ` wants: ${ask.req.title}${ask.req.kind ? ` [${ask.req.kind}]` : ""}`}
        {store.asks.length > 1 ? <Text dimColor>{`  (+${store.asks.length - 1} waiting)`}</Text> : null}
      </Text>
      {ask.preview.slice(0, 12).map((l, i) => (
        <Text key={i} dimColor>
          {l}
        </Text>
      ))}
      <Text dimColor>{ask.req.kind === "limit" ? "a let it through · d hold" : "a allow · A always (room rule) · d deny · c cancel turn"}</Text>
    </Box>
  );
}

export function App({ store, human, room, seats, roster, watchPosts, flags, onSubmit, skills, liveLines = 14 }: AppProps) {
  const [, setTick] = useState(0);
  const [value, setValue] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [skillFilter, setSkillFilter] = useState<SkillFilter | undefined>();
  const submit = (text: string) => {
    if (skills && /^\/skills(?:\s|$)/.test(text.trim())) {
      try {
        const parsed = parseSkillArguments(text.trim().split(/\s+/).slice(1));
        if (parsed.summary) return onSubmit(text);
        setSkillFilter({ ...parsed.filter, query: parsed.rest.join(" ") });
      } catch (err) {
        store.status((err as Error).message);
      }
      return;
    }
    onSubmit(text);
  };
  useInput((input, key) => {
    if (key.ctrl && input === "e") setExpanded((v) => !v);
  });
  useEffect(() => {
    const redraw = () => setTick((t) => t + 1);
    store.on("change", redraw);
    return () => {
      store.off("change", redraw);
    };
  }, [store]);
  const chips = seats();
  const chipOf = (b: Block) => chips.find((c) => c.name === b.seat);
  const asking = store.asks.length > 0;
  return (
    <>
      <Static items={[...store.finished]}>
        {(b) => <BlockView key={b.id} block={b} chip={chipOf(b)} chips={chips} human={human} thoughts={store.thoughts} />}
      </Static>
      {skillFilter ? null : expanded && !asking ? <ThoughtView store={store} members={chips} /> : [...store.live.values()].map((b) => (
        <BlockView key={b.id} block={b} chip={chipOf(b)} chips={chips} human={human} live maxLines={liveLines} thoughts={store.thoughts} />
      ))}
      <StatusBar chips={chips} doing={store.doing} flags={flags()} room={room} />
      {asking ? (
        <QuestionBar store={store} chips={chips} />
      ) : !skillFilter ? (
        <Box flexDirection="column">
          <RoomInput
            value={value}
            onChange={setValue}
            onSubmit={submit}
            members={chips}
            roster={roster}
            watchPosts={watchPosts}
            human={human}
          />
          <Text dimColor>{`@ people · / commands · Ctrl+E ${expanded ? "collapse" : "expand"} thinking`}</Text>
        </Box>
      ) : null}
      {skillFilter ? <SkillPicker skills={skills?.() ?? []} filter={skillFilter} onClose={() => setSkillFilter(undefined)} active={!asking} /> : null}
    </>
  );
}

/** Ctrl+C, handed to the room: the first cancels a running round, a second quits. */
export function Interrupts({ onInterrupt }: { onInterrupt: () => void }) {
  useInput((input, key) => {
    if (key.ctrl && input === "c") onInterrupt();
  });
  return null;
}
