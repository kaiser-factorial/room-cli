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

// Short explanations for the built-in taxonomy. Custom branches describe
// themselves using only their live, filtered children. No skill files are read.
const guides = new Map(Object.entries({
  engineering: "Build, test, secure and ship software",
  "engineering/security": "Review access, credentials, permissions and privacy",
  "engineering/testing": "Check behavior, reproduce bugs and verify fixes",
  "engineering/release": "Manage Git, CI and deployments",
  "engineering/apps": "Build apps and integrate APIs",
  "engineering/code": "Implement and maintain code",
  design: "Design interfaces and create media",
  "design/interface": "Layout, components, interaction and accessibility",
  "design/media": "Images, sound, video and animation",
  data: "Analyze data and work with models",
  "data/analysis": "Query, analyze and visualize datasets",
  "data/models": "Train and evaluate models",
  research: "Find sources and investigate scientific questions",
  "research/science": "Explore scientific methods and databases",
  "research/sources": "Find literature, verify sources and manage citations",
  writing: "Write content and prepare files",
  "writing/files": "Work with documents, PDFs, slides and spreadsheets",
  "writing/content": "Draft, edit and structure written material",
  tools: "Use agent, browser and workspace integrations",
  "tools/agents": "Coordinate agents, skills and MCP connections",
  "tools/browser": "Browse and interact with web pages",
  "tools/workspace": "Organize messages, meetings and project work",
  other: "Skills outside the named topics",
}));

function guide(path: string, group: Skill[]): string {
  const children = [...new Set(group.map(s => topicOf(s).slice(path.length + 1).split("/")[0]).filter(Boolean))].sort();
  const list = (names: string[]) => names.slice(0, 4).join(", ").slice(0, 80) + (names.length > 4 ? " …" : "");
  const blurb = guides.get(path);
  if (children.length) return blurb ?? `Includes ${list(children)}`;
  if (blurb) return blurb;
  const descriptions = [...new Set(group.map(s => plain(s.description)).filter(Boolean))];
  if (descriptions.length) {
    const text = descriptions.slice(0, 2).join(" · ");
    return text.length > 80 ? text.slice(0, 79) + "…" : text;
  }
  const sources = [...new Set(group.flatMap(originsOf).map(o => plain(o.harness)))].sort();
  return `${path.split("/").at(-1)!.replaceAll("-", " ")} skills from ${list(sources)}`;
}

export type SkillRow = { path: string; count: number; summary: string; pinned?: boolean; single?: Skill } | { skill: Skill };

export function skillBranch(all: Skill[], filter: SkillFilter = {}, options: {
  expandUpTo?: number; overview?: boolean; keepFolders?: boolean; pinned?: ReadonlyMap<string, string>;
} = {}): {
  rows: SkillRow[]; count: number; summary?: string;
} {
  const path = filter.path ?? "";
  if (path && !validTopic(path)) throw new Error("Use a listed topic path, e.g. engineering/testing.");
  const prefix = path ? path + "/" : "";
  const hits = filterSkills(all, filter).map(skill => ({ skill, topic: topicOf(skill) }))
    .filter(hit => hit.topic === path || hit.topic.startsWith(prefix));
  const count = hits.length;
  // A search jumps straight to results in this subtree. Avoid a pointless
  // sequence of single choices when every skill belongs to the same topic.
  // Custom leaves derive their overview from descriptions already shown in a
  // normal listing. Avoid repeating those descriptions above the same rows.
  const needsGuide = options.overview || guides.has(path) || hits.some(hit => hit.topic !== path);
  const summary = path && count && needsGuide ? guide(path, hits.map(h => h.skill)) : undefined;
  const smallBranch = path && count <= (options.expandUpTo ?? 0);
  const singleTopic = !options.keepFolders && hits.every(hit => hit.topic === hits[0].topic);
  if (!options.overview && (filter.query?.trim() || smallBranch || singleTopic))
    return { count, summary, rows: hits.map(({ skill }) => ({ skill })) };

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
    const pinned = !!options.pinned?.size && group.some(s => options.pinned?.has(s.id ?? s.name));
    return { path, count: group.length, summary: guide(path, group), pinned, single: !options.overview && group.length === 1 ? group[0] : undefined };
  });
  return { count, summary, rows: options.overview ? folders : [...folders, ...leaves] };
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
export function describeSkills(all: Skill[], filter: SkillFilter & { details?: boolean; summary?: boolean } = {}, pinned?: ReadonlyMap<string, string>): string {
  if (!all.length) return "No skills are shared in this room.";
  // Once a seat follows a topic, show everything that fits on one page.
  // The interactive pickers still navigate one folder at a time.
  const pageSize = 8;
  const { rows, count, summary } = skillBranch(all, filter, { expandUpTo: pageSize, overview: filter.summary, pinned });
  if (!count) return "No matching skills. Omit path for all topics or try a shorter query.";
  const start = filter.offset ?? 0;
  if (!Number.isSafeInteger(start) || start < 0 || start >= Math.max(1, rows.length))
    throw new Error(`Use an offset from 0 to ${Math.max(0, rows.length - 1)}.`);
  const page = rows.slice(start, start + pageSize);
  const end = start + page.length;
  const lines = [`${count} of ${all.length} active skills in Room · ${filter.path || "all topics"}` +
    (rows.length && (!filter.summary || rows.length > pageSize) ? ` · ${start + 1}–${end} of ${rows.length} entries` : "")];
  if (summary) lines.push(summary);
  if (filter.summary) {
    const direct = count - rows.reduce((sum, row) => sum + ("path" in row ? row.count : 0), 0);
    if (direct && rows.length) lines.push(`${direct} directly in this topic.`);
    for (const row of page)
      if ("path" in row) lines.push(`${row.path} (${row.count}) · ${row.summary}${row.pinned ? " · contains your pinned skill" : ""}`);
    if (end < rows.length) lines.push(`Next page · repeat with offset=${end}`);
    return lines.join("\n");
  }
  for (const row of page) {
    const s = "skill" in row ? row.skill : filter.path && row.single;
    if ("path" in row && !s) lines.push(`- ${row.count} · skills({"path":"${row.path}"}) · ${row.summary}`);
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
