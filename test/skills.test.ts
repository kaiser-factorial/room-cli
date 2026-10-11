import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { dedupeSkills, findSkills, resolveSkill, skillLabel, type Skill } from "../src/skills.js";
import { SkillLibrary } from "../src/skill-library.js";
const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "room-skills-")); dirs.push(d); return d; };
afterEach(() => {
  for (const d of dirs.splice(0))
    rmSync(d, { recursive: true, force: true });
});
function put(p: string, text: string) { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); }
function skill(dir: string, name = "pdf", body = "Read PDFs", harness = "claude"): Skill {
  put(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${body}\n---\n${body}\n`);
  return { dir, name, description: body, harness };
}
describe("active skill catalog", () => {
  it("uses enabled Claude installations, not marketplace checkouts or disabled plugins", () => {
    const home = tmp();
    const cwd = tmp();
    skill(join(home, ".claude/skills/direct"), "direct");
    const active = join(home, ".claude/plugins/cache/vendor/on/1");
    const disabled = join(home, ".claude/plugins/cache/vendor/off/1");
    skill(join(active, "skills/on"), "on");
    skill(join(disabled, "skills/off"), "off");
    skill(join(home, ".claude/plugins/marketplaces/vendor/skills/uninstalled"), "uninstalled");
    put(join(home, ".claude/settings.json"), JSON.stringify({ enabledPlugins: { "on@vendor": true, "off@vendor": false } }));
    put(join(home, ".claude/plugins/installed_plugins.json"), JSON.stringify({ plugins: { "on@vendor": [{ installPath: active, scope: "user" }], "off@vendor": [{ installPath: disabled, scope: "user" }] } }));
    expect(findSkills({ home, cwd }).map(s => s.name).sort()).toEqual(["direct", "on"]);
    put(join(cwd, ".claude/settings.local.json"), JSON.stringify({ enabledPlugins: { "on@vendor": false } }));
    expect(findSkills({ home, cwd }).map(s => s.name)).toEqual(["direct"]);
  });
  it("honors Codex, Hermes and Antigravity disabled settings and skips archives", () => {
    const home = tmp();
    const cwd = tmp();
    const cx = join(home, ".codex/skills/hidden");
    skill(cx, "hidden");
    skill(join(home, ".codex/plugins/cache/vendor/enabled/1/skills/good"), "good");
    skill(join(home, ".codex/plugins/cache/vendor/disabled/1/skills/bad"), "bad");
    put(join(home, ".codex/config.toml"), `[plugins."enabled@vendor"]\nenabled=true\n[plugins."disabled@vendor"]\nenabled=false\n[[skills.config]]\npath=${JSON.stringify(join(cx, "SKILL.md"))}\nenabled=false\n`);
    skill(join(home, ".hermes/skills/category/hidden-hermes"), "hidden-hermes");
    skill(join(home, ".hermes/skills/.archive/old"), "old");
    put(join(home, ".hermes/config.yaml"), 'skills:\n  disabled: [hidden-hermes]\n');
    skill(join(home, ".gemini/config/plugins/off/skills/bad"), "bad-ag");
    put(join(home, ".gemini/config/config.json"), JSON.stringify({ plugins: { off: { enabled: false } } }));
    expect(findSkills({ home, cwd }).map(s => s.name)).toEqual(["good"]);
  });
  it("merges instruction-identical copies, preserves origins, and refuses ambiguous source lookup", () => {
    const home = tmp();
    const a = skill(join(home, "a"));
    const b = skill(join(home, "b"), "pdf", "Read PDFs", "hermes");
    const merged = dedupeSkills([a, b]);
    expect(merged).toHaveLength(1);
    expect(merged[0].origins).toHaveLength(2);
    expect(skillLabel(merged[0], merged)).toBe("pdf");
    const other = skill(join(home, "c"), "pdf", "Fill PDFs", "grok");
    const all = dedupeSkills([...merged, other]);
    expect(() => resolveSkill(all, "pdf")).toThrow(/ambiguous/i);
    expect(resolveSkill(all, "pdf", "grok").dir).toBe(other.dir);
    expect(resolveSkill(all, "pdf", "hermes").dir).toBe(b.dir);
    expect(skillLabel(all.find(s => s.harness === "grok")!, all)).toBe("pdf (grok)");
    expect(resolveSkill(all, all[0].id!).id).toBe(all[0].id);
  });
  it("does not follow symlink cycles or admit hidden curator backups", () => {
    const home = tmp();
    const root = join(home, ".hermes/skills");
    skill(join(root, "a"), "a");
    symlinkSync(root, join(root, "a/loop"));
    skill(join(root, ".curator_backups/b"), "backup");
    expect(findSkills({ home, cwd: tmp() }).map(s => s.name)).toEqual(["a"]);
  });
});
describe("marketplace and import boundaries", () => {
  function fixture() {
    const home = tmp(), cwd = tmp(), config = tmp(), market = join(home, ".claude/plugins/marketplaces/vendor");
    const s = skill(join(market, "plugins/pdf/skills/pdf"));
    put(join(home, ".claude/plugins/known_marketplaces.json"), JSON.stringify({ vendor: { installLocation: market, source: { source: "github", repo: "acme/skills" } } }));
    return { home, cwd, config, market, s, library: new SkillLibrary({ home, cwd, config }) };
  }
  it("keeps search separate from activation, persists imports, dedupes, and detects changed instructions", () => {
    const f = fixture();
    const lib = f.library;
    expect(lib.active).toHaveLength(0);
    const found = lib.market({ query: "pdf", harness: "claude" });
    expect(found).toHaveLength(1);
    expect(lib.market({ query: "pdf", harness: "hermes" })).toHaveLength(0);
    lib.add(found[0].id!);
    expect(lib.active).toHaveLength(1);
    lib.add(found[0].id!);
    expect(lib.active).toHaveLength(1);
    expect(new SkillLibrary(f).active).toHaveLength(1);
    put(join(f.s.dir, "SKILL.md"), "changed");
    const changed = new SkillLibrary(f);
    expect(changed.active).toHaveLength(0);
    expect(changed.warnings.join(" ")).toMatch(/changed/i);
  });
  it("source-selects same-name marketplace additions and auto-dedupes native imports", async () => {
    const f = fixture();
    skill(join(f.home, ".hermes/skills/pdf"));
    const lib = new SkillLibrary(f);
    const found = lib.market({ query: "pdf" });
    lib.add(found[0].id!);
    expect(lib.active).toHaveLength(1);
    expect(lib.active[0].origins?.length).toBe(2);
    await lib.importNative("hermes");
    expect(lib.active).toHaveLength(1);
    expect(lib.aligned("hermes")).toBe(true);
  });
  it("rejects unsafe git transports before spawning refresh and isolates failed refreshes", async () => {
    const f = fixture();
    put(join(f.home, ".claude/plugins/known_marketplaces.json"), JSON.stringify({ vendor: { installLocation: f.market, source: { source: "url", url: "ext::touch /tmp/should-not-run" } } }));
    const lib = new SkillLibrary(f);
    const result = await lib.refresh({ harness: "claude" });
    expect(result.join(" ")).toMatch(/https|unsupported/i);
    expect(lib.market({ query: "pdf" })).toHaveLength(1);
  });
});
describe("refresh, provenance, and source boundaries", () => {
  it("loads exactly the Codex-native enabled version, excluding disabled and stale cache versions", () => {
    const home = tmp(), cwd = tmp();
    skill(join(home, ".codex/plugins/cache/remote/pdf/1/skills/pdf"), "pdf", "version one", "codex");
    skill(join(home, ".codex/plugins/cache/remote/pdf/2/skills/pdf"), "pdf", "version two", "codex");
    const found = findSkills({ home, cwd, codexPlugins: [{ name: "pdf", marketplaceName: "remote", version: "1", installed: true, enabled: true }] });
    expect(found).toHaveLength(1);
    expect(found[0].description).toBe("version one");
    expect(findSkills({ home, cwd, codexPlugins: [{ name: "pdf", marketplaceName: "remote", version: "1", installed: true, enabled: false }] })).toEqual([]);
  });
  it("refreshes into its own snapshot, retains imports, and keeps the last good catalog after a failure", async () => {
    const home = tmp(), cwd = tmp(), config = tmp(), market = join(home, "market");
    skill(join(market, "skills/pdf"));
    put(join(home, ".claude/plugins/known_marketplaces.json"), JSON.stringify({ vendor: { installLocation: market, source: { source: "github", repo: "acme/skills" } } }));
    let fail = false;
    const calls: string[][] = [];
    const lib = new SkillLibrary({
      home, cwd, config, runGit: async (args) => {
        calls.push(args);
        if (fail)
          throw new Error("offline");
        skill(join(args.at(-1)!, "skills/pdf"), "pdf", "new version");
      }
    });
    lib.add(lib.market()[0].id!);
    expect((await lib.refresh()).join(" ")).toContain("refreshed");
    expect(calls[0].at(-1)).not.toBe(market);
    expect(lib.active[0].description).toBe("Read PDFs");
    expect(lib.market()[0].description).toBe("new version");
    fail = true;
    expect((await lib.refresh()).join(" ")).toContain("previous catalog retained");
    expect(lib.market()[0].description).toBe("new version");
    expect(readFileSync(join(market, "skills/pdf/SKILL.md"), "utf8")).toContain("Read PDFs");
  });
  it("indexes remote packages, fetches pinned skill files, and never activates during fetch", async () => {
    const home = tmp(), cwd = tmp(), config = tmp(), market = join(home, "market");
    put(join(home, ".claude/plugins/known_marketplaces.json"), JSON.stringify({ vendor: { installLocation: market } }));
    put(join(market, ".claude-plugin/marketplace.json"), JSON.stringify({ plugins: [{ name: "pdf-tools", description: "Read PDF reports", source: { source: "url", url: "https://github.com/acme/pdf.git", sha: "a".repeat(40) } }] }));
    const calls: string[][] = [];
    const lib = new SkillLibrary({
      home, cwd, config, runGit: async (args) => {
        calls.push(args);
        if (args[0] === "clone")
          skill(join(args.at(-1)!, "skills/pdf"));
      }
    });
    const p = lib.packages({ query: "PDF", harness: "claude" })[0];
    expect(p.name).toBe("pdf-tools");
    expect(lib.packages({ harness: "codex" })).toEqual([]);
    const found = await lib.fetchPackage(p.id);
    expect(found).toHaveLength(1);
    expect(lib.active).toHaveLength(0);
    expect(calls.some(a => a.includes("fetch") && a.includes("a".repeat(40)))).toBe(true);
    lib.add(found[0].id!);
    expect(lib.active).toHaveLength(1);
  });
  it("rejects marketplace symlink escapes and package path traversal", async () => {
    const home = tmp(), cwd = tmp(), config = tmp(), market = join(home, "market"), outside = tmp();
    skill(outside, "private");
    mkdirSync(join(market, "skills"), { recursive: true });
    symlinkSync(outside, join(market, "skills/leak"));
    put(join(home, ".claude/plugins/known_marketplaces.json"), JSON.stringify({ vendor: { installLocation: market } }));
    put(join(market, ".claude-plugin/marketplace.json"), JSON.stringify({ plugins: [{ name: "bad", source: { source: "url", url: "https://github.com/acme/bad.git", path: "../private" } }] }));
    const lib = new SkillLibrary({ home, cwd, config, runGit: async () => { throw new Error("should never spawn"); } });
    expect(lib.market()).toHaveLength(0);
    await expect(lib.fetchPackage(lib.packages()[0].id)).rejects.toThrow(/escapes/);
  });
  it("refreshing a native harness removes newly disabled skills and detects changed bytes for alignment", async () => {
    const home = tmp(), cwd = tmp(), config = tmp(), dir = join(home, ".hermes/skills/pdf");
    skill(dir);
    const lib = new SkillLibrary({ home, cwd, config });
    expect(lib.aligned("hermes")).toBe(true);
    skill(dir, "pdf", "different");
    expect(lib.aligned("hermes")).toBe(false);
    await lib.importNative("hermes");
    expect(lib.aligned("hermes")).toBe(true);
    put(join(home, ".hermes/config.yaml"), "skills:\n  disabled: [pdf]\n");
    expect(await lib.importNative("hermes")).toEqual([]);
    expect(lib.active).toEqual([]);
  });
});
describe("human skill commands", () => {
  it("filters marketplace search, keeps provenance dim, imports with dedupe, and source-selects collisions", async () => {
    const { runCommand } = await import("../src/commands.js");
    const home = tmp(), cwd = tmp(), config = tmp(), market = join(home, ".claude/plugins/marketplaces/vendor");
    skill(join(home, ".hermes/skills/pdf"));
    skill(join(market, "plugins/pdf/skills/pdf"));
    const lib = new SkillLibrary({ home, cwd, config });
    const room = { skillLibrary: lib, opts: { ui: { status() { } } } } as unknown as import("../src/room.js").Room;
    const lines: Array<{
      text: string;
      dim?: boolean;
    }> = [];
    const output = (text: string, style?: {
      dim?: boolean;
    }) => { lines.push({ text, dim: style?.dim }); };
    await runCommand(room, "/skill-market pdf --harness claude", output);
    expect(lines.some(l => l.text.startsWith("✓ pdf —") && !l.dim)).toBe(true);
    expect(lines.some(l => l.text.includes("from claude / vendor") && l.dim)).toBe(true);
    expect(lib.active).toHaveLength(1);
    lines.length = 0;
    await runCommand(room, "/skill-market add pdf --harness claude", output);
    expect(lines.map(l => l.text).join("\n")).toContain("without another copy");
    expect(lib.active).toHaveLength(1);
    skill(join(home, ".grok/skills/pdf"), "pdf", "Grok version", "grok");
    await runCommand(room, "/skill-import grok", output);
    lines.length = 0;
    await runCommand(room, "/skill pdf", output);
    expect(lines[0].text).toMatch(/Ambiguous/);
    lines.length = 0;
    await runCommand(room, "/skill pdf --source grok", output);
    expect(lines.some(l => l.text === "Grok version")).toBe(true);
    lines.length = 0;
    await runCommand(room, "/skill-market --harness", output);
    expect(lines[0].text).toBe("--harness needs a value");
  });
});
