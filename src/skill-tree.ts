import { filterSkills, nameMatches, originsOf, plain, resolveSkill, skillLabel, type Skill, type SkillFilter } from "./skills.js";

// Use only catalog metadata. Topics are labels, never directory names to open.
export function validTopic(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,39}(?:\/[a-z0-9][a-z0-9-]{0,39}){0,2}$/.test(value);
}

// Try the name before the description so a passing mention does not displace
// a good match. Keep the top level small, even with many harnesses installed.
const topics: [string, RegExp][] = [
  ["engineering/security", /\b(security|auth|credentials|permissions|audit|privacy)\b/],
  ["engineering/testing", /\b(test(s|ing)?|verification|benchmark|e2e|debug(ging)?|troubleshooting|lint|dogfood|code review|sdlc review)\b/],
  ["engineering/release", /\b(gh|github|git|pr|ci|cicd|deploy\w*|release|hosting|vercel)\b/],
  ["engineering/apps", /\b(firebase|react|next(js)?|api|android|ios|iphone|xcode|middleware|sdk|webhook|turbopack)\b/],
  ["design/interface", /\b(frontend|a11y|accessibility|design|gui|ui|ux|shadcn|widget|layout|css)\b/],
  ["design/media", /\b(image(gen|s)?|video|audio|music|animation|voice|3d|threejs|game(s)?|creative|illustration|imagine)\b/],
  ["data/analysis", /\b(data|sql|sqlite|matlab|statistics|visuali[zs]\w*|chart(s)?|analytics)\b/],
  ["data/models", /\b(ml|training|train|fine tuning|models?|inference|ai|dspy|axolotl|unsloth)\b/],
  ["research/science", /\b(database|protein|genom\w*|cheminformatics|biomolecular|alphagenome|alphafold|biology|chemistry|molecul\w*|sequence|rdkit|pymol|foldseek|ucsc)\b/],
  ["research/sources", /\b(research|literature|citations?|arxiv|scholar|legal|papers?|search|investigat\w*)\b/],
  ["writing/files", /\b(pdf(s)?|documents?|docs?|docx|ocr|pptx|xlsx|presentations?|slides?|sheets?|excel|spreadsheets?)\b/],
  ["writing/content", /\b(writing|write|editorial|article(s)?|teach(er|ing)?|learn|style|template|outlines?|brainstorm)\b/],
  ["tools/agents", /\b(agents?|harness|mcp|skills?|plugins?|marketplace|codex|claude|hermes|room|memory|subagent|journal|orchestrat\w*)\b/],
  ["tools/browser", /\b(browser|browse|chrome|devtools|playwright|computer use|web pages?)\b/],
  ["tools/workspace", /\b(calendar|mail|email|inbox|meeting|slack|linear|notion|obsidian|airtable|kanban|workspace|workflow|planning|tasks?|productivity)\b/],
  ["engineering/code", /\b(code|coding|repo(sitory)?|implement\w*|programming|cli|terminal|shell|project|package|build|app(s)?)\b/],
];

export function topicOf(skill: Skill): string {
  if (validTopic(skill.category)) return skill.category;
  for (const field of [skill.name, skill.description.slice(0, 300)]) {
    const text = field.toLowerCase().replace(/[-_.:/]+/g, " ");
    const match = topics.find(([, re]) => re.test(text));
    if (match) return match[0];
  }
  return "other";
}

/** A short map for the first turn, never skill names, descriptions or instructions. */
export function topicSummary(skills: Skill[]): string {
  const topics = [...new Set(skills.map(s => topicOf(s).split("/")[0]))].sort();
  const shown: string[] = [];
  for (const topic of topics) {
    if (shown.length >= 10 || shown.join(", ").length + topic.length > 110) break;
    shown.push(topic);
  }
  return shown.join(", ") + (shown.length < topics.length ? " …" : "");
}

export type SkillRow = { path: string; count: number; single?: Skill } | { skill: Skill };

export function skillBranch(all: Skill[], filter: SkillFilter = {}, expandUpTo = 0): { rows: SkillRow[]; count: number } {
  const path = filter.path ?? "";
  if (path && !validTopic(path)) throw new Error("Use a listed topic path, e.g. engineering/testing.");
  const prefix = path ? path + "/" : "";
  const hits = filterSkills(all, filter).map(skill => ({ skill, topic: topicOf(skill) }))
    .filter(hit => hit.topic === path || hit.topic.startsWith(prefix));
  const count = hits.length;
  // A search jumps straight to results in this subtree. Avoid a pointless
  // sequence of single choices when every skill belongs to the same topic.
  if (filter.query?.trim() || (path && count <= expandUpTo) || hits.every(hit => hit.topic === hits[0].topic))
    return { count, rows: hits.map(({ skill }) => ({ skill })) };

  const groups = new Map<string, Skill[]>();
  const leaves: SkillRow[] = [];
  for (const { skill, topic } of hits) {
    if (topic === path) leaves.push({ skill });
    else {
      const child = prefix + topic.slice(prefix.length).split("/")[0];
      const group = groups.get(child) ?? [];
      group.push(skill);
      groups.set(child, group);
    }
  }
  const folders = [...groups.keys()].sort().map(path => {
    const group = groups.get(path)!;
    return { path, count: group.length, single: group.length === 1 ? group[0] : undefined };
  });
  return { count, rows: [...folders, ...leaves] };
}

export function parentTopic(path: string): string {
  return path.split("/").slice(0, -1).join("/");
}

/** A known topic/name can be opened in one call. Only select from active
 * metadata. Literal registered names (including slashes) keep their meaning. */
export function resolveTopicSkill(all: Skill[], name: string, source?: string): Skill {
  const path = parentTopic(name);
  if (!validTopic(path) || all.some(s => nameMatches(s, name)))
    return resolveSkill(all, name, source);
  return resolveSkill(all.filter(s => topicOf(s) === path), name.slice(path.length + 1), source);
}

/** Small, paged tool responses. Never read a skill body or import a package. */
export function describeSkills(all: Skill[], filter: SkillFilter & { details?: boolean } = {}): string {
  if (!all.length) return "No skills are shared in this room.";
  // Once a seat follows a topic, show everything that fits on one page.
  // The interactive pickers still navigate one folder at a time.
  const pageSize = 8;
  const { rows, count } = skillBranch(all, filter, pageSize);
  if (!count) return "No matching skills. Omit path for all topics or try a shorter query.";
  const start = filter.offset ?? 0;
  if (!Number.isSafeInteger(start) || start < 0 || start >= rows.length)
    throw new Error(`Use an offset from 0 to ${rows.length - 1}.`);
  const page = rows.slice(start, start + pageSize);
  const end = start + page.length;
  const lines = [`${count} of ${all.length} active skills · ${filter.path || "all topics"} · ${start + 1}–${end} of ${rows.length} entries`];
  for (const row of page) {
    const s = "skill" in row ? row.skill : filter.path && row.single;
    if ("path" in row && !s) lines.push(`- ${row.count} · skills({"path":"${row.path}"})`);
    if (s) {
      // Names must be unique across the whole library, not only this page.
      const unique = !all.some(other => other !== s && (other.id === s.name || nameMatches(other, s.name)));
      const name = unique && s.name.length <= 80 ? s.name : s.id ?? s.name;
      const sources = [...new Set(originsOf(s).map(o => o.harness))].join(", ");
      const label = name === s.name ? "" : plain(skillLabel(s, all)).slice(0, 100) + " · ";
      const topic = topicOf(s);
      const branch = filter.path && topic !== filter.path ? topic + " · " : "";
      lines.push(`- ${branch}${label}skill(${JSON.stringify({ name })}) · ${plain(s.description).slice(0, 100) || "no description"} (${sources})`);
      if (filter.details) lines.push(`  id=${s.id ?? s.name} · sources=${originsOf(s).map(o => o.id).join(", ")}`);
    }
  }
  if (page.some(row => "path" in row && !(filter.path && row.single))) lines.push("Follow a topic or search with query.");
  if (end < rows.length) lines.push(`Next page · repeat with offset=${end}`);
  return lines.join("\n");
}
