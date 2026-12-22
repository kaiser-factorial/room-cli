import { describe, expect, it } from "vitest";
import { dedupeSkills, frontmatter, resolveSkill, type Skill } from "../src/skills.js";
import { describeSkills, resolveTopicSkill, skillBranch, topicOf, topicSummary } from "../src/skill-tree.js";
import { parseSkillArguments } from "../src/skill-commands.js";
import { SkillLibrary } from "../src/skill-library.js";
import { resolveSkillPins, skillPinFor } from "../src/skill-pins.js";

function sample(name: string, category?: string, harness = "claude"): Skill {
  return { name, description: "A short summary", harness, dir: "/not-opened/" + harness + "/" + name, category };
}
const all = dedupeSkills([sample("sound", "game/audio"), sample("stick", "game/controls"), sample("pdf"), sample("deploy")]);

describe("shared skill topics", () => {
  it("uses explicit metadata first, then name, description and an inclusive fallback", () => {
    expect(frontmatter("---\nmetadata:\n  category: game/ui\n---\n").category).toBe("game/ui");
    expect(topicOf(sample("pdf", "game/ui"))).toBe("game/ui");
    expect(topicOf(sample("pdf", "../unsafe"))).toBe("writing/files");
    expect(topicOf(sample("deploy"))).toBe("engineering/release");
    expect(topicOf({ ...sample("unknown"), description: "Run regression tests" })).toBe("engineering/testing");
    expect(topicOf(sample("unknown"))).toBe("other");
    const library = new SkillLibrary({ active: all, categories: { sound: "music", [all.find(s => s.name === "sound")!.id!]: "audio/edit" } });
    expect(library.active.find(s => s.name === "sound")!.category).toBe("audio/edit");
    expect(all.find(s => s.name === "sound")!.category).toBe("game/audio");
  });

  it("discloses folders first, one-click singletons below them and bounded, scoped search", () => {
    expect(topicSummary(all)).toBe("engineering, game, writing");
    const root = describeSkills(all);
    expect(root).toContain('2 · skills({"path":"game"})');
    expect(root).not.toMatch(/sound|stick|short summary|not-opened/);
    const child = describeSkills(all, { path: "game" });
    expect(child).toContain("2 of 4 active skills");
    expect(child).toContain('game/audio · skill({"name":"sound"}) · A short summary');
    expect(child.split("\n")).toHaveLength(4);
    expect(child).toContain("Includes audio, controls");
    expect(child).not.toMatch(/skills\(|id=|sources=/);
    expect(describeSkills(all, { path: "game/audio", details: true })).toContain("id=skill-");
    expect(describeSkills(all, { path: "game", query: "stick" })).not.toContain("sound");
    expect(describeSkills(all, { path: "game", query: "pdf" })).toContain("No matching skills");
    expect(describeSkills(all, { harness: "missing" })).toContain("No matching skills");
    expect(describeSkills([])).toContain("No skills are shared");
    expect(() => describeSkills(all, { path: "../game" })).toThrow(/topic/);
    expect(() => parseSkillArguments(["--path", "/tmp"])).toThrow(/topic/);
  });

  it("summarizes the filtered tree without listing individual skills or requiring instruction files", () => {
    const overview = describeSkills(all, { summary: true });
    expect(overview).toContain("game (2) · Includes audio, controls");
    expect(overview).toContain("engineering (1) · Build, test");
    expect(overview).not.toMatch(/skill[s]?\(|sound|stick|not-opened|short summary/);
    const scoped = describeSkills(all, { summary: true, path: "game", query: "stick", details: true });
    expect(scoped).toContain("game/controls (1)");
    expect(scoped).not.toMatch(/audio|stick|skill\(|id=/);
    const leaf = describeSkills(all, { summary: true, path: "game/audio" });
    expect(leaf).toContain("A short summary");
    expect(leaf).not.toMatch(/sound|1–0|skill\(/);
    expect(describeSkills(all, { path: "game/audio" }).match(/A short summary/g)).toHaveLength(1);
    const many = Array.from({ length: 10 }, (_, i) => sample("item" + i, "topic-" + i));
    expect(describeSkills(many, { summary: true })).toContain("offset=8");
    expect(describeSkills(many, { summary: true, offset: 8 })).toContain("9–10");
    expect(parseSkillArguments(["--summary", "--path", "game"])).toMatchObject({ summary: true, filter: { path: "game" } });
  });

  it("opens a qualified skill in one call and respects the exact topic, ambiguity and source", () => {
    const collision = dedupeSkills([...all, sample("sound", "design/media", "codex")]);
    expect(resolveTopicSkill(collision, "game/audio/sound").harness).toBe("claude");
    expect(resolveTopicSkill(collision, "design/media/sound", "codex").harness).toBe("codex");
    for (const key of ["game/sound", "wrong/sound", "../sound", "game/audio/../sound"])
      expect(() => resolveTopicSkill(collision, key)).toThrow(/No skill/);
    expect(() => resolveTopicSkill(collision, "game/audio/sound", "codex")).toThrow(/No skill/);
    expect(() => resolveTopicSkill(collision, "sound")).toThrow(/Ambiguous/);
    const literal = sample("game/audio/sound", "other", "hermes");
    expect(resolveTopicSkill([...collision, literal], literal.name).harness).toBe("hermes");
    const same = [...all, sample("sound", "game/audio", "codex")];
    expect(() => resolveTopicSkill(same, "game/audio/sound")).toThrow(/Ambiguous/);
  });

  it("expands at most one page, retaining folder choices and direct singletons on larger branches", () => {
    const games = Array.from({ length: 8 }, (_, i) => sample("pad" + i, "game/input"));
    const withAudio = [...games, sample("sound", "game/audio")];
    const page = describeSkills(withAudio, { path: "game" });
    expect(page).toContain('8 · skills({"path":"game/input"})');
    expect(page).toContain('game/audio · skill({"name":"sound"})');
    expect(page).not.toContain("pad0");
    expect(describeSkills(withAudio.slice(1), { path: "game" }).match(/skill\(\{/g)).toHaveLength(8);
    expect(skillBranch(withAudio.slice(1), { path: "game" }).rows).toHaveLength(2);
  });

  it("paces large lists and topic previews, and retains direct leaves beside child folders", () => {
    const many = Array.from({ length: 25 }, (_, i) => sample("item" + i, "topic-" + i));
    expect(topicSummary(many).split(", ")).toHaveLength(10);
    expect(describeSkills(many)).toContain("offset=8");
    expect(describeSkills(many, { offset: 8 })).toContain("9–16 of 25");
    expect(describeSkills(many, { query: "item" }).match(/skill\(\{/g)).toHaveLength(8);
    expect(() => describeSkills(many, { offset: 0.5 })).toThrow(/offset/);
    expect(skillBranch([...all, sample("level", "game")], { path: "game" }).rows).toHaveLength(3);
  });

  it("uses full IDs when a matching name exists outside this topic or harness", () => {
    const collision = dedupeSkills([...all, sample("sound", "design/media", "codex")]);
    const chosen = collision.find(s => s.name === "sound" && s.harness === "codex")!;
    expect(skillPinFor(chosen, collision)).toBe(chosen.id);
    const pins = resolveSkillPins(collision, ["sound", "topic:missing", "topic:design", chosen.id!]);
    expect(pins.missing).toEqual(["sound", "topic:missing"]);
    expect(pins.skills.get(chosen.id!)).toBe(chosen.id);
    expect(pins.topics).toEqual(["design"]);
    expect(resolveSkillPins([], [chosen.id!]).hints).toEqual([]);
    const listing = describeSkills(collision, { path: "game/audio", harness: "claude" });
    const id = listing.match(/skill\(\{"name":"(skill-[a-f0-9]+)"\}\)/)?.[1];
    expect(id).toBeDefined();
    expect(resolveSkill(collision, id!).harness).toBe("claude");
    expect(() => resolveSkill(collision, "sound")).toThrow(/Ambiguous/);
  });
});
