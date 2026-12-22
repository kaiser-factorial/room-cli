import { Box, Text, useInput } from "ink";
import { useState } from "react";
import { originsOf, readSkill, skillLabel, type Skill, type SkillFilter } from "../../skills.js";
import { parentTopic, skillBranch } from "../../skill-tree.js";
import { sanitizeForTerminal } from "../terminal.js";
import { skillTextRows } from "../skill-text.js";

const LIST_ROWS = 8;
const DETAIL_ROWS = 12;

/** A bounded view of active skills. Searching and reading a skill never imports or activates it. */
export function SkillPicker({ skills, filter, onClose, active = true }: {
  skills: Skill[];
  filter: SkillFilter;
  onClose: () => void;
  active?: boolean;
}) {
  const [query, setQuery] = useState(filter.query ?? "");
  const [path, setPath] = useState(filter.path ?? "");
  const [trail, setTrail] = useState<number[]>([]);
  const [selected, setSelected] = useState(filter.offset ?? 0);
  const [detail, setDetail] = useState<string[] | undefined>();
  const [detailTitle, setDetailTitle] = useState("");
  const [scroll, setScroll] = useState(0);
  const { rows: matches, count } = skillBranch(skills, { ...filter, path, query });
  const picked = Math.min(selected, Math.max(0, matches.length - 1));
  const listStart = Math.floor(picked / LIST_ROWS) * LIST_ROWS;

  useInput((input, key) => {
    if (!active) return;
    if (key.escape) {
      if (detail) setDetail(undefined);
      else if (path) {
        setPath(parentTopic(path));
        setQuery("");
        setSelected(trail.at(-1) ?? 0);
        setTrail(trail.slice(0, -1));
      }
      else onClose();
      return;
    }
    if (detail) {
      const max = Math.max(0, detail.length - DETAIL_ROWS);
      if (key.upArrow) setScroll((n) => Math.max(0, n - 1));
      else if (key.downArrow) setScroll((n) => Math.min(max, n + 1));
      else if (key.pageUp) setScroll((n) => Math.max(0, n - DETAIL_ROWS));
      else if (key.pageDown) setScroll((n) => Math.min(max, n + DETAIL_ROWS));
      else if (key.home) setScroll(0);
      else if (key.end) setScroll(max);
      return;
    }
    if (key.upArrow || key.downArrow) {
      if (matches.length) setSelected((picked + (key.upArrow ? -1 : 1) + matches.length) % matches.length);
      return;
    }
    if (key.pageUp || key.pageDown) {
      setSelected(Math.max(0, Math.min(matches.length - 1, picked + (key.pageUp ? -LIST_ROWS : LIST_ROWS))));
      return;
    }
    if (key.return) {
      const row = matches[picked];
      if (!row) return;
      if ("path" in row) {
        setTrail([...trail, picked]);
        setPath(row.path);
        setSelected(0);
        return;
      }
      const { skill } = row;
      setDetailTitle(skillLabel(skill, skills));
      try {
        setDetail(skillTextRows(sanitizeForTerminal(readSkill(skill))));
      } catch (err) {
        setDetail([(err as Error).message]);
      }
      setScroll(0);
      return;
    }
    if (key.ctrl && input === "u") {
      setQuery("");
      setSelected(0);
      return;
    }
    if (key.backspace || key.delete) {
      setQuery((q) => q.slice(0, -1));
      setSelected(0);
      return;
    }
    if (key.ctrl || key.meta || key.super || key.tab) return;
    const typed = sanitizeForTerminal(input).replace(/[\r\n]/g, "");
    if (typed) {
      setQuery((q) => q + typed);
      setSelected(0);
    }
  });

  if (!active) return null;

  if (detail) {
    const last = Math.min(detail.length, scroll + DETAIL_ROWS);
    return (
      <Box flexDirection="column" marginTop={1} borderStyle="round" borderColor="yellow" paddingX={1}>
        <Text bold wrap="truncate-end">{detailTitle}</Text>
        <Text dimColor>{`Instructions ${detail.length ? scroll + 1 : 0}–${last} of ${detail.length} · ↑↓ scroll · PgUp/PgDn page · Esc back`}</Text>
        {detail.slice(scroll, last).map((line, i) => <Text key={scroll + i} wrap="wrap">{line || " "}</Text>)}
      </Box>
    );
  }

  return (
    <Box flexDirection="column" marginTop={1} borderStyle="round" borderColor="yellow" paddingX={1}>
      <Text bold wrap="truncate-end">{`Skills in this room · ${path || "all topics"} · ${count} skill${count === 1 ? "" : "s"}`}</Text>
      <Text wrap="truncate-end">{`Search: ${query}`}<Text inverse> </Text></Text>
      <Text dimColor>{`${matches.length} match${matches.length === 1 ? "" : "es"}${matches.length ? ` · ${listStart + 1}–${Math.min(listStart + LIST_ROWS, matches.length)} shown` : ""} · ↑↓ choose · Enter open · Esc ${path ? "back" : "close"}`}</Text>
      {matches.length ? matches.slice(listStart, listStart + LIST_ROWS).map((row, i) => {
        const index = listStart + i;
        if ("path" in row) return (
          <Text key={row.path} inverse={index === picked} wrap="truncate-end">
            {index === picked ? "› " : "  "}<Text color="cyan" bold>{row.path.split("/").at(-1)}/</Text>{` · ${row.count} skill${row.count === 1 ? "" : "s"}`}
          </Text>
        );
        const { skill } = row;
        const sources = [...new Set(originsOf(skill).map((o) => o.harness))].join(", ");
        return (
          <Text key={skill.id ?? `${skill.name}:${index}`} inverse={index === picked} wrap="truncate-end">
            {index === picked ? "› " : "  "}<Text color="yellow">{skillLabel(skill, skills)}</Text>{` · ${sources} · ${skill.description || "No description"}`}
          </Text>
        );
      }) : <Text dimColor>No matching skills. Type another search or press Ctrl+U to clear.</Text>}
    </Box>
  );
}
