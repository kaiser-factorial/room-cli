/** Compact line-oriented skill browser for terminals running the streaming REPL. */
import type { Room } from "../room.js";
import { parseSkillArguments } from "../skill-commands.js";
import { originsOf, readSkill, skillLabel, type Skill } from "../skills.js";
import { parentTopic, skillBranch } from "../skill-tree.js";
import { sanitizeForTerminal } from "./terminal.js";
import { skillTextRows } from "./skill-text.js";

const LIST_ROWS = 6;
const DETAIL_ROWS = 12;

export async function browseSkillsInRepl(room: Room, text: string, ask: (prompt: string) => Promise<string | null>, write: (line: string) => void): Promise<void> {
  let parsed: ReturnType<typeof parseSkillArguments>;
  try {
    parsed = parseSkillArguments(text.trim().split(/\s+/).slice(1));
  } catch (err) {
    write((err as Error).message);
    return;
  }
  const all = room.skillLibrary.active;
  let query = parsed.rest.join(" ");
  let offset = parsed.filter.offset ?? 0;
  let path = parsed.filter.path ?? "";
  const trail: number[] = [];

  for (;;) {
    const { rows: matches, count, summary } = skillBranch(all, { ...parsed.filter, path, query });
    offset = matches.length ? Math.min(Math.floor(offset / LIST_ROWS) * LIST_ROWS, Math.floor((matches.length - 1) / LIST_ROWS) * LIST_ROWS) : 0;
    const shown = matches.slice(offset, offset + LIST_ROWS);
    write(`${count} active skill${count === 1 ? "" : "s"}${path ? ` · ${path}` : ""}${query ? ` matching "${query}"` : ""} · ${shown.length ? `${offset + 1}–${offset + shown.length} shown` : "none shown"}.`);
    if (summary) write(summary);
    for (const [index, row] of shown.entries()) {
      if ("path" in row) {
        write(`${index + 1}. ${row.path}/ · ${row.count} skill${row.count === 1 ? "" : "s"} · ${row.summary}`);
        continue;
      }
      const { skill } = row;
      const source = [...new Set(originsOf(skill).map((o) => o.harness))].join(", ");
      const summary = `${index + 1}. ${skillLabel(skill, all)} · ${source} · ${skill.description || "No description"}`;
      write(summary.length > 110 ? summary.slice(0, 109) + "…" : summary);
    }
    write(`Choose 1–6, n/p page, ${path ? "b back, " : ""}type a search, or q close.`);
    const answer = (await ask("skills> "))?.trim();
    if (answer === undefined || answer === "q" || answer === "/quit") return;
    if (answer === "n") { offset += LIST_ROWS; continue; }
    if (answer === "p") { offset = Math.max(0, offset - LIST_ROWS); continue; }
    if (answer === "b" && path) {
      offset = trail.pop() ?? 0;
      path = parentTopic(path);
      query = "";
      continue;
    }
    if (/^[1-6]$/.test(answer) || answer === "") {
      const row = shown[answer ? Number(answer) - 1 : 0];
      if (!row) continue;
      if ("path" in row) {
        trail.push(offset);
        path = row.path;
        offset = 0;
      } else await readSelectedSkill(row.skill, ask, write);
      continue;
    }
    query = answer === "/clear" ? "" : answer.replace(/^\//, "");
    offset = 0;
  }
}

async function readSelectedSkill(skill: Skill, ask: (prompt: string) => Promise<string | null>, write: (line: string) => void): Promise<void> {
  let body: string[];
  try {
    body = skillTextRows(sanitizeForTerminal(readSkill(skill)));
  } catch (err) {
    write((err as Error).message);
    return;
  }
  let offset = 0;
  for (;;) {
    const shown = body.slice(offset, offset + DETAIL_ROWS);
    write(`Instructions ${body.length ? offset + 1 : 0}–${offset + shown.length} of ${body.length}:`);
    for (const line of shown) write(line);
    write("n/p page, q return to skills.");
    const answer = (await ask("skill> "))?.trim();
    if (answer === undefined || answer === "q" || answer === "") return;
    if (answer === "n") offset = Math.min(Math.max(0, body.length - DETAIL_ROWS), offset + DETAIL_ROWS);
    else if (answer === "p") offset = Math.max(0, offset - DETAIL_ROWS);
  }
}
