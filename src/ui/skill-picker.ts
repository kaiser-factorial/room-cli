/** Compact line-oriented skill browser for terminals running the streaming REPL. */
import type { Room } from "../room.js";
import { parseSkillArguments } from "../skill-commands.js";
import { filterSkills, originsOf, readSkill, skillLabel, type Skill } from "../skills.js";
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
  const list = () => filterSkills(all, { ...parsed.filter, query });

  for (;;) {
    const matches = list();
    offset = matches.length ? Math.min(Math.floor(offset / LIST_ROWS) * LIST_ROWS, Math.floor((matches.length - 1) / LIST_ROWS) * LIST_ROWS) : 0;
    const shown = matches.slice(offset, offset + LIST_ROWS);
    write(`${matches.length} active skills${query ? ` matching "${query}"` : ""}; ${shown.length ? `${offset + 1}–${offset + shown.length} shown` : "none shown"}.`);
    for (const [index, skill] of shown.entries()) {
      const source = [...new Set(originsOf(skill).map((o) => o.harness))].join(", ");
      const summary = `${index + 1}. ${skillLabel(skill, all)} · ${source} · ${skill.description || "No description"}`;
      write(summary.length > 110 ? summary.slice(0, 109) + "…" : summary);
    }
    write("Choose 1–6, n/p page, type a search, or q close.");
    const answer = (await ask("skills> "))?.trim();
    if (answer === undefined || answer === "q" || answer === "/quit") return;
    if (answer === "n") { offset += LIST_ROWS; continue; }
    if (answer === "p") { offset = Math.max(0, offset - LIST_ROWS); continue; }
    if (/^[1-6]$/.test(answer)) {
      const skill = shown[Number(answer) - 1];
      if (skill) await readSelectedSkill(skill, ask, write);
      continue;
    }
    if (answer === "") {
      if (shown[0]) await readSelectedSkill(shown[0], ask, write);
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
