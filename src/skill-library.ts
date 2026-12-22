/** Room's active library, marketplace inventory, and explicit human imports. */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { configDir } from "./settings.js";
import { configObject, dedupeSkills, digest, filterSkills, findSkills, isDir, listDirs, originsOf, resolveSkill, scanSkills, skillFile, type Skill, type SkillFilter, type SkillOrigin, type SkillWhere, type NativePlugin } from "./skills.js";
import { marketPackages, type MarketPackage } from "./skill-market-packages.js";
const exec = promisify(execFile);
export type GitRunner = (args: string[]) => Promise<void>;
const safeGit: GitRunner = async (args) => {
  await exec("git", ["-c", "core.hooksPath=/dev/null", "-c", "credential.helper=", "-c", "protocol.file.allow=never", "-c", "protocol.ext.allow=never", ...args], { timeout: 45000, maxBuffer: 512 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "/usr/bin/false", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
};
function httpsRepository(url: string): void {
  let u: URL;
  try {
    u = new URL(url);
  }
  catch {
    throw new Error("Only HTTPS repository URLs are supported");
  }
  if (u.protocol !== "https:" || u.username || u.password)
    throw new Error("Only HTTPS repository URLs without embedded credentials are supported");
}
export interface SkillMarket {
  id: string;
  harness: string;
  name: string;
  path?: string;
  url?: string;
}
interface ImportRecord {
  digest: string;
  source: SkillOrigin;
  kind?: "skill" | "command";
}
function repository(source: any): string | undefined {
  if (typeof source === "string")
    return source.startsWith("https://") ? source : undefined;
  if (source?.source === "github" && source.repo)
    return `https://github.com/${source.repo}.git`;
  return source?.url ?? source?.git;
}
function gitOrigin(path: string): string | undefined {
  const file = join(path, ".git/config");
  if (!existsSync(file))
    return;
  return /\[remote "origin"\][\s\S]*?\n\s*url\s*=\s*([^\n]+)/.exec(readFileSync(file, "utf8"))?.[1]?.trim();
}
function marketName(path: string): string {
  for (const file of [".claude-plugin/marketplace.json", ".grok-plugin/marketplace.json", ".agents/plugins/marketplace.json"]) {
    const d = configObject(join(path, file));
    if (typeof d.name === "string")
      return d.name;
  }
  return basename(path);
}
export function findSkillMarkets(o: SkillWhere = {}): SkillMarket[] {
  const home = o.home ?? homedir();
  const result: SkillMarket[] = [];
  const add = (harness: string, name: string, path?: string, url?: string) => {
    const id = `${harness}:${name}`;
    if (result.some(m => m.id === id))
      return;
    result.push({ id, harness, name, path, url: url ?? (path ? gitOrigin(path) : undefined) });
  };
  const claude = configObject(join(home, ".claude/plugins/known_marketplaces.json"));
  for (const [name, value] of Object.entries(claude)) {
    const v = value as any;
    add("claude", name, v.installLocation, repository(v.source));
  }
  for (const name of listDirs(join(home, ".claude/plugins/marketplaces")))
    add("claude", name, join(home, ".claude/plugins/marketplaces", name));
  const cx = configObject(join(home, ".codex/config.toml"));
  for (const [name, value] of Object.entries(cx.marketplaces ?? {})) {
    const v = value as any;
    add("codex", name, v.source_type === "local" ? v.source : join(home, ".codex/.tmp/marketplaces", name), v.source_type === "git" ? v.source : undefined);
  }
  const curated = join(home, ".codex/.tmp/plugins");
  if (isDir(curated))
    add("codex", marketName(curated), curated);
  for (const n of listDirs(join(home, ".codex/.tmp/bundled-marketplaces")))
    add("codex", n, join(home, ".codex/.tmp/bundled-marketplaces", n));
  for (const n of listDirs(join(home, ".grok/marketplace-cache"))) {
    const p = join(home, ".grok/marketplace-cache", n);
    add("grok", marketName(p), p);
  }
  const grok = configObject(join(home, ".grok/config.toml"));
  for (const s of grok.marketplace?.sources ?? [])
    if (!result.some(m => m.harness === "grok" && m.url === s.git))
      add("grok", s.name ?? s.git, undefined, s.git);
  const hermes = join(home, ".hermes/hermes-agent");
  if (isDir(hermes))
    add("hermes", "official", hermes, "https://github.com/NousResearch/hermes-agent.git");
  const taps = configObject(join(home, ".hermes/skills/.hub/taps.json"));
  for (const tap of taps.taps ?? [])
    if (typeof tap === "string")
      add("hermes", tap, undefined, `https://github.com/${tap}.git`);
    else if (tap.repo)
      add("hermes", tap.name ?? tap.repo, undefined, `https://github.com/${tap.repo}.git`);
  return result;
}
export class SkillLibrary {
  readonly where: Required<SkillWhere>;
  readonly enabled: boolean;
  warnings: string[] = [];
  active: Skill[] = [];
  readonly categories?: Record<string, string>;
  private native: Skill[] = [];
  private imports: ImportRecord[] = [];
  private codexPlugins?: NativePlugin[];
  private notices: string[] = [];
  private runGit: GitRunner;
  static async open(o: SkillWhere & {
    categories?: Record<string, string>;
    active?: Skill[];
    enabled?: boolean;
  } = {}): Promise<SkillLibrary> {
    const lib = new SkillLibrary(o);
    if (!o.active && lib.enabled)
      await lib.syncCodex();
    return lib;
  }
  private async syncCodex(): Promise<void> {
    if (this.where.home !== homedir())
      return;
    try {
      const { stdout, stderr } = await exec("codex", ["plugin", "list", "--json"], { cwd: this.where.cwd, timeout: 12000, maxBuffer: 4 * 1024 * 1024 });
      const data = JSON.parse(stdout);
      if (!Array.isArray(data.installed))
        throw new Error("Native plugin list omitted installed state");
      this.codexPlugins = data.installed;
      this.native = findSkills({ ...this.where, codexPlugins: this.codexPlugins });
      this.notices = stderr.includes("failed to list remote") ? ["Codex could not verify account-installed plugins; only verified local plugins are shared."] : [];
    }
    catch (e) {
      this.codexPlugins = undefined;
      this.native = findSkills(this.where);
      if ((e as NodeJS.ErrnoException).code !== "ENOENT")
        this.notices = [`Codex native plugin lookup unavailable; using explicit local enablement: ${(e as Error).message.slice(0, 160)}`];
    }
    this.rebuild();
  }
  constructor(o: SkillWhere & {
    categories?: Record<string, string>;
    active?: Skill[];
    enabled?: boolean;
    runGit?: GitRunner;
  } = {}) {
    this.runGit = o.runGit ?? safeGit;
    this.categories = o.categories;
    this.where = { home: o.home ?? homedir(), cwd: o.cwd ?? process.cwd(), config: o.config ?? configDir() };
    this.enabled = o.enabled !== false;
    this.native = o.active ?? findSkills(this.where);
    const saved = configObject(join(this.where.config, "skill-imports.json"));
    this.imports = Array.isArray(saved.imports) ? saved.imports : [];
    this.rebuild();
  }
  private rebuild(): void {
    this.warnings = [...this.notices];
    const imported: Skill[] = [];
    for (const entry of this.imports) {
      const s = entry.source;
      if (!s || typeof s.file !== "string" || typeof entry.digest !== "string") {
        this.warnings.push("Invalid saved skill import; skipped.");
        continue;
      }
      if (!existsSync(s.file)) {
        this.warnings.push(`Imported skill ${s.name} is missing: ${s.file}`);
        continue;
      }
      if (digest(readFileSync(s.file)) !== entry.digest) {
        this.warnings.push(`Imported skill ${s.name} changed: ${s.file}; import it again to accept the update.`);
        continue;
      }
      const parsed = scanSkills(s.dir, s.harness, { plugin: s.plugin, marketplace: s.marketplace }, entry.kind === "command").find(x => skillFile(x) === s.file);
      if (parsed)
        imported.push({ ...parsed, origins: [s] });
      else if (entry.kind === "command")
        imported.push({ name: s.name, description: "Imported plugin command", harness: s.harness, dir: s.dir, file: s.file, kind: "command", digest: entry.digest, origins: [s] });
    }
    this.active = this.enabled ? dedupeSkills([...this.native, ...imported]) : [];
    if (this.categories) {
      const categories = new Map(Object.entries(this.categories));
      for (const skill of this.active)
        skill.category = categories.get(skill.id!) ?? categories.get(skill.name) ?? skill.category;
    }
  }
  sources(): SkillMarket[] {
    const markets = findSkillMarkets(this.where);
    const cache = configObject(join(this.where.config, "skill-market-cache.json"));
    return markets.map(m => ({ ...m, path: typeof cache[m.id] === "string" && isDir(cache[m.id]) ? cache[m.id] : m.path }));
  }
  market(filter: SkillFilter = {}): Skill[] {
    {
      const all: Skill[] = [];
      for (const m of this.sources())
        if (m.path && isDir(m.path)) {
          const root = m.harness === "hermes" && m.name === "official" ? join(m.path, "skills") : m.path;
          // Paths, package identities and all provenance stay attached after deduplication.
          const found = scanSkills(root, m.harness, { marketplace: m.name }, true, true);
          for (const s of found)
            for (const source of originsOf(s)) {
              const rel = source.file.slice(root.length + 1).split("/");
              const ix = rel.findIndex(x => x === "plugins" || x === "external_plugins");
              if (ix >= 0)
                source.plugin = rel[ix + 1];
            }
          all.push(...found);
        }
      const cache = configObject(join(this.where.config, "skill-market-cache.json"));
      for (const pkg of this.packages())
        if (typeof cache[pkg.id] === "string")
          all.push(...scanSkills(cache[pkg.id], pkg.harness, { marketplace: pkg.marketplace, plugin: pkg.name }, true, true));
      return filterSkills(dedupeSkills(all), filter);
    }
  }
  packages(filter: SkillFilter = {}): MarketPackage[] { return marketPackages(this.sources(), filter); }
  async fetchPackage(id: string, progress?: (line: string) => void): Promise<Skill[]> {
    const p = this.packages().find(p => p.id === id);
    if (!p)
      throw new Error(`No marketplace package ${id}; search again.`);
    httpsRepository(p.url);
    if (p.subpath && (isAbsolute(p.subpath) || p.subpath.split(/[\\/]/).includes("..")))
      throw new Error("Marketplace package path escapes its repository");
    if (p.sha && !/^[a-f0-9]{40,64}$/i.test(p.sha))
      throw new Error("Invalid package commit");
    const root = join(this.where.config, "marketplaces");
    mkdirSync(root, { recursive: true });
    const path = mkdtempSync(join(root, `${p.id}-`));
    try {
      progress?.(`Downloading ${p.name} from ${p.harness}:${p.marketplace}…`);
      await this.runGit(["clone", "--depth", "1", ...(p.ref ? [`--branch=${p.ref}`] : []), "--", p.url, path]);
      if (p.sha) {
        await this.runGit(["-C", path, "fetch", "--depth", "1", "origin", p.sha]);
        await this.runGit(["-C", path, "-c", "advice.detachedHead=false", "checkout", "--detach", "FETCH_HEAD"]);
      }
      const location = resolve(path, p.subpath ?? ".");
      if (relative(path, location).startsWith("..") || relative(realpathSync(path), realpathSync(location)).startsWith(".."))
        throw new Error("Package path escapes snapshot");
      const found = scanSkills(location, p.harness, { marketplace: p.marketplace, plugin: p.name }, true, true);
      const cache = configObject(join(this.where.config, "skill-market-cache.json"));
      cache[p.id] = location;
      this.save("skill-market-cache.json", cache);
      return dedupeSkills(found);
    }
    catch (e) {
      rmSync(path, { recursive: true, force: true });
      throw e;
    }
  }
  nativeSkills(): Skill[] { return findSkills({ ...this.where, codexPlugins: this.codexPlugins }); }
  aligned(harness: string): boolean {
    const native = this.nativeSkills().filter(s => originsOf(s).some(o => o.harness === harness));
    return native.length > 0 && native.every(s => this.active.some(a => a.digest === s.digest));
  }
  async importNative(harness: string): Promise<Skill[]> {
    if (!this.enabled)
      throw new Error("Skill sharing is off; enable it in Skills & MCP before importing.");
    if (harness === "codex")
      await this.syncCodex();
    const found = findSkills({ ...this.where, codexPlugins: this.codexPlugins });
    if (!["claude", "codex", "grok", "gemini", "antigravity", "hermes", "pi", "poolside", "shared"].includes(harness))
      throw new Error(`Unknown harness ${harness}`);
    const retained = this.native.flatMap(s => {
      const origins = originsOf(s).filter(o => o.harness !== harness);
      return origins.length ? [{ ...s, origins }] : [];
    });
    const selected = found.flatMap(s => {
      const origins = originsOf(s).filter(o => o.harness === harness);
      return origins.length ? [{ ...s, origins }] : [];
    });
    this.native = dedupeSkills([...retained, ...selected]);
    this.rebuild();
    return this.active.filter(s => originsOf(s).some(o => o.harness === harness));
  }
  add(name: string, source?: string): Skill {
    if (!this.enabled)
      throw new Error("Skill sharing is off; enable it in Skills & MCP before adding a skill.");
    const s = resolveSkill(this.market(), name, source);
    if (!s.digest || digest(readFileSync(skillFile(s))) !== s.digest)
      throw new Error("Marketplace skill changed; search again before importing.");
    const chosen = originsOf(s).filter(o => o.file === skillFile(s));
    for (const origin of chosen) {
      this.imports = this.imports.filter(i => i.source.id !== origin.id);
      this.imports.push({ digest: s.digest, source: origin, kind: s.kind });
    }
    this.save("skill-imports.json", { version: 1, imports: this.imports });
    this.rebuild();
    return this.active.find(a => a.digest === s.digest)!;
  }
  private save(name: string, value: unknown): void {
    mkdirSync(this.where.config, { recursive: true });
    const path = join(this.where.config, name), tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, path);
  }
  /** New snapshots keep existing imports pinned. Native marketplace checkouts are never modified. */
  async refresh(filter: SkillFilter = {}, progress?: (line: string) => void): Promise<string[]> {
    const sources = this.sources().filter(m => (!filter.harness || m.harness === filter.harness) && (!filter.marketplace || m.name === filter.marketplace));
    if (!sources.length)
      throw new Error("No configured marketplace matches that filter.");
    const cache = configObject(join(this.where.config, "skill-market-cache.json"));
    const lines: string[] = [];
    for (const m of sources) {
      if (!m.url) {
        lines.push(`${m.id}: local catalog; reread from disk`);
        continue;
      }
      let path: string | undefined;
      try {
        httpsRepository(m.url);
        const root = join(this.where.config, "marketplaces");
        mkdirSync(root, { recursive: true });
        path = mkdtempSync(join(root, `${digest(m.id).slice(0, 12)}-`));
        progress?.(`Refreshing ${m.id}…`);
        await this.runGit(["clone", "--depth", "1", "--", m.url, path]);
        cache[m.id] = path;
        lines.push(`${m.id}: refreshed`);
      }
      catch (e) {
        if (path)
          rmSync(path, { recursive: true, force: true });
        lines.push(`${m.id}: refresh failed — ${(e as Error).message.slice(0, 350)}; previous catalog retained`);
      }
    }
    this.save("skill-market-cache.json", cache);
    return lines;
  }
}
