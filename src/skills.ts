/** Active native skills and a source-preserving, content-addressed catalog. */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parse as toml } from "smol-toml";
import { parse as yaml } from "yaml";
export interface SkillOrigin {
  id: string;
  name: string;
  harness: string;
  dir: string;
  file: string;
  plugin?: string;
  marketplace?: string;
}
export interface Skill {
  name: string;
  category?: string;
  description: string;
  harness: string;
  dir: string;
  file?: string;
  kind?: "skill" | "command";
  id?: string;
  digest?: string;
  origins?: SkillOrigin[];
}
export interface SkillWhere {
  home?: string;
  cwd?: string;
  config?: string;
}
export interface NativePlugin {
  name: string;
  marketplaceName: string;
  version?: string;
  installed: boolean;
  enabled: boolean;
  source?: {
    source?: string;
    path?: string;
  };
}
export const digest = (body: string | Buffer) => createHash("sha256").update(body).digest("hex");
export const skillFile = (s: Skill) => s.file ?? join(s.dir, "SKILL.md");
export const listDirs = (p: string): string[] => {
  try {
    return readdirSync(p).filter(n => isDir(join(p, n))).sort();
  }
  catch {
    return [];
  }
};
export function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  }
  catch {
    return false;
  }
}
export function configObject(p: string): any {
  if (!existsSync(p))
    return {};
  try {
    const text = readFileSync(p, "utf8");
    return (p.endsWith(".toml") ? toml(text) : /\.ya?ml$/.test(p) ? yaml(text) : JSON.parse(text)) ?? {};
  }
  catch (e) {
    throw new Error(`Cannot read skill configuration ${p}: ${(e as Error).message}`);
  }
}
export function frontmatter(text: string): {
  name?: string;
  description?: string;
  category?: string;
} {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m)
    return {};
  try {
    const d = yaml(m[1]);
    const category = d?.metadata?.category ?? d?.category;
    return { name: typeof d?.name === "string" ? d.name : undefined, description: typeof d?.description === "string" ? d.description : undefined,
      ...(typeof category === "string" ? { category } : {}) };
  }
  catch {
    return {};
  }
}
/** Terminal control codes never become catalog labels, source selectors, or descriptions. */
export const plain = (s: string) => s.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\x00-\x1f\x7f-\x9f]/g, " ").replace(/\s+/g, " ").trim();
export function originsOf(s: Skill): SkillOrigin[] {
  return s.origins ?? [{ id: `${s.harness}:${digest(skillFile(s)).slice(0, 12)}`, name: s.name, harness: s.harness, dir: s.dir, file: skillFile(s) }];
}
const SKIP = new Set(["node_modules", "__pycache__", "venv", "upstream", "references", "scripts", "assets"]);
/** Stops at skill roots: supporting examples/sub-skills are not independent native registrations. */
export function scanSkills(root: string, harness: string, meta: {
  plugin?: string;
  marketplace?: string;
} = {}, commands = false, confined = false): Skill[] {
  const out: Skill[] = [];
  const seen = new Set<string>();
  const inside = (p: string) => !confined || (!relative(realpathSync(root), realpathSync(p)).startsWith("..") && !isAbsolute(relative(realpathSync(root), realpathSync(p))));
  const add = (file: string, kind: "skill" | "command") => {
    if (!inside(file))
      return;
    const body = readFileSync(file);
    const fm = frontmatter(body.toString("utf8"));
    const name = plain(kind === "command" ? basename(file, ".md") : fm.name ?? basename(dirname(file)));
    if (!name)
      return;
    const origin: SkillOrigin = { id: `${harness}:${[meta.marketplace, meta.plugin, relative(root, file)].filter((x): x is string => !!x).map(encodeURIComponent).join(":")}:${digest(file).slice(0, 8)}`, name, harness, dir: dirname(file), file, ...meta };
    out.push({ name, category: fm.category, description: plain(fm.description ?? ""), harness, dir: dirname(file), ...(kind === "command" ? { file, kind } : {}), digest: digest(body), origins: [origin] });
  };
  const walk = (dir: string, depth: number) => {
    if (depth > 12 || !isDir(dir))
      return;
    const real = realpathSync(dir);
    if (seen.has(real) || !inside(dir))
      return;
    seen.add(real);
    if (existsSync(join(dir, "SKILL.md"))) {
      add(join(dir, "SKILL.md"), "skill");
      return;
    }
    for (const n of readdirSync(dir).sort()) {
      if ((n.startsWith(".") && ![".system", ".claude", ".agents", ".codex"].includes(n)) || SKIP.has(n))
        continue;
      const p = join(dir, n);
      if (commands && basename(dir) === "commands" && n.endsWith(".md") && !isDir(p))
        add(p, "command");
      else if (isDir(p))
        walk(p, depth + 1);
    }
  };
  walk(root, 0);
  return out;
}
export function dedupeSkills(skills: Skill[]): Skill[] {
  const by = new Map<string, Skill>();
  for (const s of skills) {
    const hash = s.digest ?? (existsSync(skillFile(s)) ? digest(readFileSync(skillFile(s))) : digest(`${skillFile(s)}:${s.name}`));
    const key = `skill-${hash}`;
    const origins = originsOf(s);
    const old = by.get(key);
    if (old) {
      for (const o of origins)
        if (!old.origins!.some(x => x.id === o.id))
          old.origins!.push({ ...o });
    }
    else
      by.set(key, { ...s, id: key, digest: hash, origins: origins.map(o => ({ ...o })) });
  }
  return [...by.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id!.localeCompare(b.id!));
}
export const nameMatches = (s: Skill, n: string) => s.name.toLowerCase() === n.toLowerCase() || originsOf(s).some(o => o.name.toLowerCase() === n.toLowerCase());
export function sourceMatches(o: SkillOrigin, source: string): boolean {
  const x = source.toLowerCase();
  return [o.id, o.harness, o.file, `${o.harness}:${o.marketplace ?? ""}`, `${o.harness}:${o.plugin ?? ""}`, `${o.harness}:${o.plugin ?? ""}@${o.marketplace ?? ""}`].some(v => v.toLowerCase() === x);
}
export function skillLabel(s: Skill, all: Skill[]): string {
  const peers = all.filter(x => nameMatches(x, s.name));
  if (peers.length < 2)
    return s.name;
  const hs = [...new Set(originsOf(s).map(o => o.harness))].sort();
  const overlap = peers.some(x => x !== s && originsOf(x).some(o => hs.includes(o.harness)));
  const label = overlap ? [...new Set(originsOf(s).map(o => [o.harness, o.plugin ?? o.marketplace].filter(Boolean).join(":")))].join(", ") : hs.join(", ");
  return `${s.name} (${label}${overlap ? `; ${s.digest?.slice(0, 8) ?? digest(skillFile(s)).slice(0, 8)}` : ""})`;
}
export function resolveSkill(all: Skill[], name: string, source?: string): Skill {
  const hits = all.filter(s => (s.id === name || nameMatches(s, name)) && (!source || originsOf(s).some(o => sourceMatches(o, source))));
  if (!hits.length)
    throw new Error(`No skill ${name}${source ? ` from ${source}` : ""}; search skills and use a listed id/source.`);
  if (hits.length > 1)
    throw new Error(`Ambiguous skill ${name}. Select an id or source:\n${hits.map(s => `${skillLabel(s, all)} — id=${s.id ?? ""}; sources=${originsOf(s).map(o => o.id).join(", ")}`).join("\n")}`);
  const s = hits[0];
  const o = source ? originsOf(s).find(o => sourceMatches(o, source))! : originsOf(s)[0];
  return { ...s, harness: o.harness, dir: o.dir, ...(basename(o.file) === "SKILL.md" ? { file: undefined } : { file: o.file }) };
}
export function readSkillBody(s: Skill): string {
  const body = readFileSync(skillFile(s));
  if (s.digest && digest(body) !== s.digest)
    throw new Error(`Skill ${s.name} changed on disk; refresh/import its source before reading it.`);
  return body.toString("utf8").trim();
}
export function readSkill(s: Skill, maxFiles = 50): string {
  const body = readSkillBody(s);
  const files: string[] = [];
  const seen = new Set<string>();
  const walk = (dir: string, depth: number) => {
    if (depth > 8 || files.length >= maxFiles)
      return;
    const real = realpathSync(dir);
    if (seen.has(real))
      return;
    seen.add(real);
    for (const n of readdirSync(dir).sort()) {
      if (files.length >= maxFiles)
        break;
      if (n.startsWith(".") || n === "node_modules" || n === "__pycache__")
        continue;
      const p = join(dir, n);
      if (isDir(p))
        walk(p, depth + 1);
      else if (n !== "SKILL.md")
        files.push(relative(s.dir, p));
    }
  };
  if (!s.file)
    walk(s.dir, 0);
  return [`${s.kind === "command" ? "Command" : "Skill"} ${s.name} (from ${s.harness}), in ${s.dir}:`, `Sources: ${originsOf(s).map(o => `${o.id} → ${o.file}`).join("; ")}`, "", body, files.length ? `\nFiles beside it (read them from ${s.dir}):\n${files.map(f => `- ${f}`).join("\n")}` : ""].join("\n");
}
export interface SkillFilter {
  /** Topic labels inside the shared catalog, never a filesystem path. */
  path?: string;
  query?: string;
  harness?: string;
  marketplace?: string;
  offset?: number;
  limit?: number;
}
export function filterSkills(all: Skill[], f: SkillFilter = {}): Skill[] {
  const words = (f.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  return all.filter(s => originsOf(s).some(o => (!f.harness || o.harness.toLowerCase() === f.harness.toLowerCase()) && (!f.marketplace || o.marketplace?.toLowerCase() === f.marketplace.toLowerCase())) && words.every(w => `${s.name} ${s.description} ${originsOf(s).map(o => o.name).join(" ")}`.toLowerCase().includes(w))).sort((a, b) => Number(words.some(w => b.name.toLowerCase().includes(w))) - Number(words.some(w => a.name.toLowerCase().includes(w))) || a.name.localeCompare(b.name));
}
export function searchSkills(all: Skill[], query?: string, max = 40, filter: SkillFilter = {}): string {
  if (!all.length)
    return "No skills are shared in this room.";
  const hits = filterSkills(all, { ...filter, query });
  const offset = Math.max(0, filter.offset ?? 0);
  if (!hits.length)
    return `No skill matches "${query ?? ""}" (of ${all.length}). Try fewer words or another source.`;
  return [`${hits.length} skills${query ? ` match "${plain(query)}"` : ""}; showing ${offset + 1}–${Math.min(hits.length, offset + max)}. Use name with source, or id; offset pages through results.`, ...hits.slice(offset, offset + max).map(s => `- ${skillLabel(s, all)}: ${s.description.slice(0, 120) || "no description"}\n  id=${s.id ?? s.name}; sources=${originsOf(s).map(o => o.id).join(", ")}`)].join("\n");
}
/** Native installs only; marketplace inventory is deliberately a separate operation. */
export function findSkills(o: SkillWhere & {
  codexPlugins?: NativePlugin[];
} = {}): Skill[] {
  const home = o.home ?? homedir(), cwd = o.cwd ?? process.cwd();
  const all: Skill[] = [];
  const roots = (h: string, paths: string[], disabled: string[] = []) => {
    for (const p of paths)
      all.push(...scanSkills(p, h).filter(s => !disabled.includes(s.name) && !disabled.includes(basename(s.dir))));
  };
  const claudeConfigs = [join(home, ".claude/settings.json"), join(home, ".claude/settings.local.json"), join(cwd, ".claude/settings.json"), join(cwd, ".claude/settings.local.json")].map(configObject);
  const enabled = Object.assign({}, ...claudeConfigs.map(c => c.enabledPlugins ?? {}));
  roots("claude", [join(cwd, ".claude/skills"), join(home, ".claude/skills")]);
  const installed = configObject(join(home, ".claude/plugins/installed_plugins.json")).plugins ?? {};
  for (const [id, entries] of Object.entries(installed)) {
    if (enabled[id] !== true)
      continue;
    const [plugin, marketplace] = id.split("@");
    const matching = (Array.isArray(entries) ? entries : [entries]).filter((e: any) => e.installPath && (e.scope === "user" || !e.scope || e.projectPath === cwd));
    const entry = matching.sort((a: any, b: any) => Number(b.scope !== "user") - Number(a.scope !== "user"))[0];
    if (entry)
      all.push(...scanSkills(entry.installPath, "claude", { plugin, marketplace }, true));
  }
  const cx = [configObject(join(home, ".codex/config.toml")), configObject(join(cwd, ".codex/config.toml"))];
  const disabledPaths = new Set(cx.flatMap(c => c.skills?.config ?? []).filter((s: any) => s.enabled === false).map((s: any) => resolve(s.path)));
  roots("codex", [join(cwd, ".codex/skills"), join(home, ".codex/skills")]);
  const plugins = Object.assign({}, ...cx.map(c => c.plugins ?? {}));
  const markets = Object.assign({}, ...cx.map(c => c.marketplaces ?? {}));
  const nativePlugins: NativePlugin[] = o.codexPlugins ?? Object.entries(plugins).filter(([, v]) => (v as any).enabled === true).map(([id]) => ({ name: id.split("@")[0], marketplaceName: id.split("@")[1], enabled: true, installed: true }));
  for (const p of nativePlugins) {
    if (!p.installed || !p.enabled || !p.marketplaceName)
      continue;
    const plugin = p.name, marketplace = p.marketplaceName;
    const base = join(home, ".codex/plugins/cache", marketplace, plugin);
    const versions = listDirs(base).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    const local = p.source?.source === "local" ? p.source.path : markets[marketplace]?.source_type === "local" ? join(markets[marketplace].source, "plugins", plugin) : undefined;
    const root = p.version && isDir(join(base, p.version)) ? join(base, p.version) : local && isDir(local) ? local : !p.version && versions.length ? join(base, versions[0]) : undefined;
    if (root)
      all.push(...scanSkills(root, "codex", { plugin, marketplace }, true));
  }
  roots("grok", [join(cwd, ".grok/skills"), join(home, ".grok/skills"), join(home, ".grok/bundled/skills")]);
  for (const p of [join(home, ".grok/plugins"), join(cwd, ".grok/plugins")])
    for (const n of listDirs(p))
      all.push(...scanSkills(join(p, n), "grok", { plugin: n }, true));
  const gr = configObject(join(home, ".grok/installed-plugins/registry.json"));
  for (const [id, p] of Object.entries(gr.plugins ?? {})) {
    const v = p as any;
    if (v.enabled === false || !v.installPath)
      continue;
    all.push(...scanSkills(v.installPath, "grok", { plugin: id.split("@")[0], marketplace: id.split("@")[1] }, true));
  }
  const gem = configObject(join(home, ".gemini/settings.json"));
  roots("gemini", [join(cwd, ".gemini/skills"), join(home, ".gemini/skills")], gem.skills?.disabled ?? []);
  const ag = configObject(join(home, ".gemini/config/config.json"));
  // Antigravity's installed plugin directory is enabled by default; explicit false disables it.
  for (const plugin of listDirs(join(home, ".gemini/config/plugins"))) {
    const value = ag.plugins?.[plugin];
    if (value?.enabled !== false)
      all.push(...scanSkills(join(home, ".gemini/config/plugins", plugin), "antigravity", { plugin, marketplace: value?.installedFrom?.marketplace }, true));
  }
  const herm = configObject(join(home, ".hermes/config.yaml"));
  const disabled = [...(herm.skills?.disabled ?? []), ...(herm.skills?.platform_disabled?.[process.env.HERMES_PLATFORM ?? "cli"] ?? [])];
  roots("hermes", [join(cwd, ".hermes/skills"), join(home, ".hermes/skills"), ...(herm.skills?.external_dirs ?? [])], disabled);
  roots("pi", [join(cwd, ".pi/skills"), join(home, ".pi/agent/skills")]);
  for (const root of [join(home, ".pi/agent"), join(cwd, ".pi")]) {
    const cfg = configObject(join(root, "settings.json"));
    for (const p of cfg.skills ?? [])
      if (typeof p === "string" && !p.startsWith("!") && !p.includes("*"))
        roots("pi", [isAbsolute(p) ? p : resolve(root, p)]);
  }
  roots("poolside", [join(cwd, ".poolside/skills"), join(home, ".poolside/skills")]);
  roots("shared", [join(cwd, ".agents/skills"), join(home, ".agents/skills"), join(o.config ?? join(home, ".config/room"), "skills")]);
  return dedupeSkills(all.filter(s => s.harness !== "codex" || (!disabledPaths.has(resolve(skillFile(s))) && !disabledPaths.has(resolve(s.dir)))));
}
