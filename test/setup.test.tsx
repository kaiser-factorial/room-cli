/**
 * The menu and what it stands on: settings and secrets, skills and MCP
 * servers found in the harnesses' configs, past rooms and archiving.
 */
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, symlinkSync } from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render } from "ink-testing-library";
import { afterEach, describe, expect, it } from "vitest";
import { findMcpServers, findSkills, frontmatter, harnessOf, readSkill, searchSkills, type Skill } from "../src/discover.js";
import { commitTurn, linkIgnored, MidMergeError } from "../src/git.js";
import { archiveRoom, isRunning, listRooms, pruneRooms, readTranscript, recordRoom } from "../src/history.js";
import { Room, type RoomUI } from "../src/room.js";
import { applySecrets, loadLastSetup, loadSecrets, loadSettings, maskKey, saveLastSetup, saveOpenRouterKey, saveSettings } from "../src/settings.js";
import { Transcript } from "../src/transcript.js";
import { Menu, type MenuContext, type MenuResult, type PastRoomSummary } from "../src/ui/menu/menu.js";
import type { SeatConfig } from "../src/seat/types.js";
import { teamFromSetup, type Team } from "../src/teams.js";

const dirs: string[] = [];
const tmp = (label = "x") => {
  const d = mkdtempSync(join(tmpdir(), `room-setup-${label}-`));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("settings and secrets", () => {
  it("round trips room and seat profiles and local skill categories", () => {
    const env = { ROOM_CONFIG_DIR: tmp("profile") };
    const preferences = { profile: "discussion", profiles: { claude: "review" }, skillCategories: { "demo-test": "game/input" } } as const;
    const path = saveSettings(preferences, env);
    expect(loadSettings(env)).toMatchObject(preferences);
    writeFileSync(path, '[skillCategories]\ndemo = "../private"');
    expect(() => loadSettings(env)).toThrow(/skillCategories/);
  });

  it("preserves named shortcuts and explicit empty lists in defaults and the last setup", () => {
    const env = { ROOM_CONFIG_DIR: tmp("pins") };
    const preferences = { skillPins: { claude: ["topic:game", "demo-test"], grok: [] } };
    const path = saveSettings(preferences, env);
    expect(loadSettings(env)).toMatchObject(preferences);
    saveLastSetup(preferences, env);
    expect(loadLastSetup(env)).toMatchObject(preferences);
    writeFileSync(path, '[skillPins]\nclaude = ["topic:../private"]');
    expect(() => loadSettings(env)).toThrow(/skillPins.claude/);
  });

  it("keeps Claude startup preferences local to Room and requires exact plugin IDs", () => {
    const env = { ROOM_CONFIG_DIR: tmp("cfg") } as NodeJS.ProcessEnv;
    const claudeStartup = { skipPlugins: ["example@local"], roomMcpOnly: true, skillDescriptionChars: 120 };
    const path = saveSettings({ claudeStartup }, env);
    expect(loadSettings(env).claudeStartup).toEqual(claudeStartup);
    for (const invalid of ['skipPlugins = ["*"]', 'roomMcpOnly = "true"', "skillDescriptionChars = 0"]) {
      writeFileSync(path, "[claudeStartup]\n" + invalid);
      expect(() => loadSettings(env)).toThrow(/claudeStartup/);
    }
  });

  it("keeps the last room setup independent of defaults, including roles and personas", () => {
    const env = { ROOM_CONFIG_DIR: tmp("last-setup") } as NodeJS.ProcessEnv;
    const defaults = { seats: ["claude"], human: "Ana", tui: true };
    const last = { seats: ["claude", "grok"], roles: { grok: "critic" }, personas: { grok: "Check assumptions" }, cap: "off" as const, tui: false };
    expect(loadLastSetup(env)).toBeUndefined();
    saveSettings(defaults, env);
    saveLastSetup(last, env);
    expect(loadLastSetup(env)).toMatchObject(last);
    expect(loadSettings(env)).toMatchObject(defaults);
    saveSettings({ seats: ["grok"] }, env);
    expect(loadLastSetup(env)).toMatchObject(last);
    saveLastSetup({ seats: ["claude"], roles: {} }, env);
    expect(loadLastSetup(env)?.seats).toEqual(["claude"]);
    expect(loadLastSetup(env)?.roles).toBeUndefined();
  });

  it("round-trip, and the key file is yours alone", () => {
    const env = { ROOM_CONFIG_DIR: tmp("cfg") } as NodeJS.ProcessEnv;
    expect(loadSettings(env)).toEqual({});
    saveSettings({ human: "Ana", seats: ["claude", "grok"], roles: { grok: "critic" }, personas: {}, cap: "off", shareMcp: ["linear"] }, env);
    expect(loadSettings(env)).toMatchObject({ human: "Ana", seats: ["claude", "grok"], roles: { grok: "critic" }, cap: "off", shareMcp: ["linear"] });
    saveOpenRouterKey("sk-or-v1-0123456789abcdef", env);
    expect(statSync(join(env.ROOM_CONFIG_DIR!, "secrets.toml")).mode & 0o777).toBe(0o600);
    expect(loadSecrets(env).openrouterApiKey).toBe("sk-or-v1-0123456789abcdef");
    applySecrets(env);
    expect(env.OPENROUTER_API_KEY).toBe("sk-or-v1-0123456789abcdef");
    expect(maskKey(env.OPENROUTER_API_KEY)).toBe("sk-or-v1…cdef");
    saveOpenRouterKey(undefined, env);
    expect(loadSecrets(env).openrouterApiKey).toBeUndefined();
  });

  it("the environment's key wins over the saved one", () => {
    const env = { ROOM_CONFIG_DIR: tmp("cfg"), OPENROUTER_API_KEY: "from-env" } as NodeJS.ProcessEnv;
    saveOpenRouterKey("saved", env);
    applySecrets(env);
    expect(env.OPENROUTER_API_KEY).toBe("from-env");
  });
});

describe("discovery", () => {
  function home() {
    const h = tmp("home");
    const skill = (root: string, name: string, desc: string) => {
      mkdirSync(join(root, name), { recursive: true });
      writeFileSync(join(root, name, "SKILL.md"), `---\nname: ${name}\ndescription: "${desc}"\n---\n# ${name}\nDo the thing.\n`);
    };
    skill(join(h, ".claude", "skills"), "pdf", "Read PDFs");
    skill(join(h, ".claude", "plugins", "acme", "skills"), "deploy", "Ship it");
    writeFileSync(join(h, ".claude", "settings.json"), JSON.stringify({enabledPlugins: {"acme@local": true}}));
    writeFileSync(join(h, ".claude", "plugins", "installed_plugins.json"), JSON.stringify({plugins: {"acme@local": [{scope:"user", installPath: join(h,".claude","plugins","acme")}]}}));
    skill(join(h, ".codex", "skills"), "sql", "Query safely");
    writeFileSync(join(h, ".claude", "skills", "pdf", "forms.md"), "fill forms");
    writeFileSync(join(h, ".claude.json"), JSON.stringify({ mcpServers: { linear: { command: "npx", args: ["linear-mcp"], env: { T: "1" } } } }));
    mkdirSync(join(h, ".codex"), { recursive: true });
    writeFileSync(join(h, ".codex", "config.toml"), '[mcp_servers.docs]\nurl = "https://docs.example/mcp"\n');
    return h;
  }

  it("finds skills in every harness's folders, plugins included", () => {
    const h = home();
    const skills = findSkills({ home: h, cwd: tmp("cwd") });
    expect(skills.map((s) => `${s.harness}:${s.name}`).sort()).toEqual(["claude:deploy", "claude:pdf", "codex:sql"]);
    const pdf = skills.find((s) => s.name === "pdf")!;
    expect(pdf.description).toBe("Read PDFs");
    expect(readSkill(pdf)).toContain("Do the thing.");
    expect(readSkill(pdf)).toContain("- forms.md");
  });

  it("finds active plugin skills and commands; excludes marketplace-only plugins and nested supporting skills", () => {
    const h = tmp("home");
    const skill = (dir: string, name: string) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} things\n---\n`);
    };
    const plugin = join(h, ".claude", "plugins", "marketplaces", "vendor", "plugins", "pdf-viewer");
    skill(join(plugin, "skills", "view-pdf"), "view-pdf");
    skill(join(plugin, "skills", "view-pdf", "upstream"), "view-pdf-upstream");
    skill(join(plugin, ".claude", "skills", "hidden"), "hidden");
    skill(join(h, ".claude", "plugins", "a", "b", "c", "d", "e", "skills", "deep"), "deep");
    skill(join(h, ".claude", "plugins", ".trash", "skills", "old"), "old");
    mkdirSync(join(plugin, "commands"), { recursive: true });
    writeFileSync(join(plugin, "commands", "fill-form.md"), "---\ndescription: Fill a PDF form\n---\nSteps.\n");
    skill(join(h, ".codex", "plugins", "p", "skills", "cx"), "cx");
    skill(join(h, ".grok", "skills", "gk"), "gk");
    writeFileSync(join(h,".claude/settings.json"), JSON.stringify({enabledPlugins: {"pdf-viewer@vendor":true}}));
    writeFileSync(join(h,".claude/plugins/installed_plugins.json"),JSON.stringify({plugins:{"pdf-viewer@vendor":[{scope:"user",installPath:plugin}]}}));
    const found = findSkills({ home: h, cwd: tmp("cwd") });
    expect(found.map((k) => `${k.harness}:${k.name}${k.kind === "command" ? "(command)" : ""}`).sort()).toEqual([
      "claude:fill-form(command)",
      "claude:hidden",
      "claude:view-pdf",
      "grok:gk",
    ]);
    const cmd = found.find((k) => k.name === "fill-form")!;
    expect(cmd.description).toBe("Fill a PDF form");
    expect(readSkill(cmd)).toContain("Steps.");
    expect(searchSkills(found, "pdf form")).toContain("- fill-form: Fill a PDF form");
  });

  it("finds MCP servers in Claude's and Codex's configs", () => {
    const servers = findMcpServers({ home: home(), cwd: tmp("cwd") });
    expect(servers).toEqual([
      expect.objectContaining({ name: "linear", harness: "claude", command: "npx", args: ["linear-mcp"], env: { T: "1" } }),
      expect.objectContaining({ name: "docs", harness: "codex", url: "https://docs.example/mcp" }),
    ]);
  });

  it("reads front matter, and tells harnesses apart by command", () => {
    expect(frontmatter("---\nname: x\ndescription: 'y z'\n---\nbody")).toEqual({ name: "x", description: "y z" });
    expect(frontmatter("no front matter")).toEqual({});
    expect(harnessOf("claude-agent-acp")).toBe("claude");
    expect(harnessOf("antigravity-acp")).toBe("antigravity");
  });
});

class ToolSeat {
  prompts: string[] = [];
  endpoint?: { url: string };
  extra: unknown[] = [];
  constructor(readonly config: SeatConfig) {}
  get name() {
    return this.config.name;
  }
  useMcp(e: { url: string }, extra: unknown[] = []) {
    this.endpoint = e;
    this.extra = extra;
  }
  async start() {
    return { loadSession: false, authMethods: [] };
  }
  async newSession() {
    return "s";
  }
  async *prompt(text: string) {
    this.prompts.push(text);
    yield { type: "text" as const, text: "ok" };
    yield { type: "stop" as const, stopReason: "end_turn" };
  }
  async cancel() {}
  async stop() {}
  stderrTail() {
    return "";
  }
}

describe("searchSkills", () => {
  const many: Skill[] = Array.from({ length: 381 }, (_, i) => ({
    name: i === 200 ? "pdf" : `skill-${i}`,
    description: i === 7 ? "Fill PDF forms from a template" : i === 200 ? "Read PDFs" : "x ".repeat(200),
    harness: i % 2 ? "claude" : "codex",
    dir: "/x",
  }));
  it("without a query: a count by harness and a short sample, never the whole list", () => {
    const out = searchSkills(many);
    expect(out).toMatch(/^381 skills; showing 1–40/);
    expect(out.split("\n").length).toBe(81);
    expect(out.length).toBeLessThan(10000);
  });
  it("a query matches all its words, names first", () => {
    expect(searchSkills(many, "pdf").split("\n").filter(l => l.startsWith("- "))).toEqual(["- pdf: Read PDFs", "- skill-7: Fill PDF forms from a template"]);
    expect(searchSkills(many, "pdf template")).toContain("1 skills match");
    expect(searchSkills(many, "nothing-like-this")).toMatch(/^No skill matches/);
  });
});

describe("desks share the main checkout's ignored deps", () => {
  it("links node_modules and .env files git ignores, and nothing it tracks", async () => {
    const cwd = tmp("repo");
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd });
    git("init", "-q", "-b", "main");
    writeFileSync(join(cwd, ".gitignore"), "node_modules\n.env.local\n");
    mkdirSync(join(cwd, "node_modules", "x"), { recursive: true });
    mkdirSync(join(cwd, "packages", "app", "node_modules"), { recursive: true });
    writeFileSync(join(cwd, "packages", "app", "index.ts"), "");
    writeFileSync(join(cwd, ".env.local"), "K=1");
    writeFileSync(join(cwd, ".env.example"), "K=");
    git("add", "-A");
    git("commit", "-q", "-m", "seed");
    const desk = join(cwd, ".room", "d", "desks", "a");
    git("worktree", "add", "-q", "-b", "desk/a", desk);
    const linked = await linkIgnored(cwd, desk);
    expect(linked.sort()).toEqual([".env.local", "node_modules", join("packages", "app", "node_modules")].sort());
    expect(existsSync(join(desk, "node_modules", "x"))).toBe(true);
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: desk, encoding: "utf8" })).toBe("");
  });

  it("links a Python venv too, only what exists, and nothing when turned off", async () => {
    const cwd = tmp("py");
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd });
    git("init", "-q", "-b", "main");
    writeFileSync(join(cwd, ".gitignore"), ".venv\n");
    mkdirSync(join(cwd, ".venv", "lib"), { recursive: true });
    writeFileSync(join(cwd, "app.py"), "");
    git("add", "-A");
    git("commit", "-q", "-m", "seed");
    const desk = join(cwd, ".room", "d", "desks", "a");
    git("worktree", "add", "-q", "-b", "desk/a", desk);
    expect(await linkIgnored(cwd, desk, [])).toEqual([]);
    expect(await linkIgnored(cwd, desk)).toEqual([".venv"]);
  });
});

describe("sharing skills and MCP servers with every seat", () => {
  it("offers tools by seat token, keeps profiles across resumes, and lets launch choices override them", async () => {
    const cwd = tmp("profiles");
    const fakes = new Map<string, ToolSeat>();
    const seats = ["writer", "reader", "speaker"].map(name => ({ name, adapter: "acp" as const, command: "test" }));
    const open = async (profileOverrides?: Record<string, "review" | "discussion" | "coding">) => {
      const room = await Room.open({
        name: "profiles", cwd, seats, human: "Operator", git: false, profileOverrides,
        ui: { seatEvent() {}, askHuman: async () => "deny", status() {} },
        shareMcp: [{ name: "docs", harness: "claude", source: "example", command: "docs" }],
        makeSeat: c => { const seat = new ToolSeat(c); fakes.set(c.name, seat); return seat as never; },
      });
      await room.start();
      return room;
    };
    const request = async (name: string, method: string, params?: object) => {
      const res = await fetch(fakes.get(name)!.endpoint!.url, {
        method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      return (await res.json()).result;
    };
    const list = async (name: string) => (await request(name, "tools/list")).tools.map((t: { name: string }) => t.name);
    let room = await open({ reader: "review", speaker: "discussion" });
    try {
      expect(fakes.get("writer")!.extra).toHaveLength(1);
      for (const seat of ["reader", "speaker"]) {
        expect(fakes.get(seat)!.extra).toEqual([]);
        expect(await list(seat)).toContain("skills");
        expect(await list(seat)).not.toContain("skill_market");
        expect((await request(seat, "tools/call", { name: "skill_market", arguments: { seat: "writer" } })).isError).toBe(true);
      }
      expect(await list("reader")).toContain("diff");
      expect(await list("speaker")).not.toContain("diff");
      expect((await request("speaker", "tools/call", { name: "diff", arguments: { seat: "writer" } })).isError).toBe(true);
      await room.say("@speaker hello");
      expect(fakes.get("speaker")!.prompts[0]).toContain("Startup profile · discussion");
      expect(fakes.get("speaker")!.prompts[0]).not.toMatch(/skill_market|unlanded|worktree/);
    } finally { await room.stop(); }
    room = await open();
    try {
      expect(room.configOf("speaker").profile).toBe("discussion");
      expect(await list("reader")).not.toContain("skill_market");
    } finally { await room.stop(); }
    room = await open({ speaker: "coding" });
    try {
      expect(room.configOf("reader").profile).toBe("review");
      expect(await list("speaker")).toContain("skill_market");
      expect(seats[0]).not.toHaveProperty("profile");
    } finally { await room.stop(); }
  });

  it("keeps explicitly Room-shared Claude servers available with strict MCP config", async () => {
    const config = { name: "reviewer", adapter: "acp" as const, command: "claude-agent-acp" };
    const seat = new ToolSeat(config);
    seat.start = async () => ({ agentName: "@agentclientprotocol/claude-agent-acp", loadSession: false, authMethods: [] });
    const room = await Room.open({
      name: "strict", cwd: tmp("strict"), seats: [config], human: "Operator", git: false,
      ui: { seatEvent() {}, askHuman: async () => "deny", status() {} },
      claudeStartup: { roomMcpOnly: true },
      shareMcp: [{ name: "docs", harness: "claude", source: "example", command: "docs" }],
      makeSeat: () => seat as never,
    });
    try {
      await room.start();
      expect(seat.endpoint).toBeDefined();
      expect(seat.extra).toEqual([expect.objectContaining({ name: "docs" })]);
    } finally { await room.stop(); }
  });

  it("the room's skills tools list and serve them; shared servers skip their own harness", async () => {
    const h = tmp("home");
    mkdirSync(join(h, "skills", "pdf"), { recursive: true });
    writeFileSync(join(h, "skills", "pdf", "SKILL.md"), "---\nname: pdf\ndescription: Read PDFs\n---\nUse pdftotext.\n");
    const fakes = new Map<string, ToolSeat>();
    const ui: RoomUI = { seatEvent() {}, askHuman: async () => "deny", status() {} };
    const room = await Room.open({
      name: "share",
      cwd: tmp("cwd"),
      seats: [
        { name: "claude", adapter: "acp", command: "claude-agent-acp" },
        { name: "grok", adapter: "acp", command: "grok" },
      ],
      human: "Corina",
      ui,
      git: false,
      skills: [{ name: "pdf", description: "Read PDFs", harness: "claude", dir: join(h, "skills", "pdf") }],
      shareMcp: [{ name: "linear", harness: "claude", source: "x", command: "npx", args: ["linear-mcp"] }],
      makeSeat: (c) => {
        const f = new ToolSeat(c);
        fakes.set(c.name, f);
        return f as never;
      },
    });
    await room.start();
    expect(fakes.get("claude")!.extra).toEqual([]);
    expect(fakes.get("grok")!.extra).toEqual([expect.objectContaining({ name: "linear" })]);
    const call = async (tool: string, args: object = {}) => {
      const res = await fetch(fakes.get("grok")!.endpoint!.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
      });
      return ((await res.json()) as { result: { content: Array<{ text: string }> } }).result.content[0].text;
    };
    expect(await call("skills")).toContain('skill({"name":"pdf"}) · Read PDFs');
    expect(await call("skill", { name: "PDF" })).toContain("Use pdftotext.");
    await room.say("@grok hi");
    expect(fakes.get("grok")!.prompts[0]).toContain("The room also shares 1 skill");
    expect(fakes.get("grok")!.prompts[0]).toContain("room__skill({name:string,source?:string})");
    expect(fakes.get("grok")!.prompts[0]).toContain("room__skills({path?:string,query?:string})");
    await room.stop();
  });
});

describe("waking", () => {
  it("an untagged message wakes every seat by default, the first one included", async () => {
    const fakes = new Map<string, ToolSeat>();
    const room = await Room.open({
      name: "wake",
      cwd: tmp("cwd"),
      seats: [
        { name: "a", adapter: "acp", command: "x" },
        { name: "b", adapter: "acp", command: "x" },
      ],
      human: "Corina",
      ui: { seatEvent() {}, askHuman: async () => "deny", status() {} },
      git: false,
      tools: false,
      makeSeat: (c) => {
        const f = new ToolSeat(c);
        fakes.set(c.name, f);
        return f as never;
      },
    });
    await room.start();
    await room.say("hi all");
    await room.say("and again");
    expect(fakes.get("a")!.prompts.length).toBe(2);
    expect(fakes.get("b")!.prompts.length).toBe(2);
    await room.stop();
  });
});

describe("mute", () => {
  it("untagged messages and @all skip a muted seat; @seat still wakes it", async () => {
    const fakes = new Map<string, ToolSeat>();
    const room = await Room.open({
      name: "m",
      cwd: tmp("cwd"),
      seats: ["a", "b"].map((name) => ({ name, adapter: "acp" as const, command: "x" })),
      human: "Corina",
      ui: { seatEvent() {}, askHuman: async () => "deny", status() {} },
      git: false,
      tools: false,
      makeSeat: (c) => {
        const f = new ToolSeat(c);
        fakes.set(c.name, f);
        return f as never;
      },
    });
    await room.start();
    room.setMuted("b", true);
    await room.say("everyone?");
    await room.say("@all really everyone?");
    expect(fakes.get("b")!.prompts.length).toBe(0);
    await room.say("@b just you");
    expect(fakes.get("b")!.prompts.length).toBe(1);
    expect(fakes.get("a")!.prompts.length).toBe(2);
    await room.stop();
  });
});

describe("resuming", () => {
  class Resumable extends ToolSeat {
    async resumeSession() {
      return true;
    }
    get sessionId() {
      return "s1";
    }
  }
  async function openWith(cwd: string, seats: SeatConfig[], fakes: Map<string, ToolSeat>) {
    const room = await Room.open({
      name: "r",
      cwd,
      seats,
      human: "Corina",
      ui: { seatEvent() {}, askHuman: async () => "deny", status() {} },
      git: false,
      tools: false,
      makeSeat: (c) => {
        const f = new Resumable(c);
        fakes.set(c.name, f);
        return f as never;
      },
    });
    await room.start();
    return room;
  }

  it("a resumed seat is given the room's instructions again when they have changed, once", async () => {
    const cwd = tmp("cwd");
    let fakes = new Map<string, ToolSeat>();
    let room = await openWith(cwd, [{ name: "a", adapter: "acp", command: "x" }], fakes);
    await room.say("hello");
    expect(fakes.get("a")!.prompts[0]).toContain("You are a, one seat in a room");
    await room.stop();
    // Reopened with a role: the instructions differ, so the resumed session is told.
    fakes = new Map();
    room = await openWith(cwd, [{ name: "a", adapter: "acp", command: "x", role: "critic" }], fakes);
    await room.say("again");
    expect(fakes.get("a")!.prompts[0]).toMatch(/^\[room\]: The room's instructions have changed since your session began/);
    await room.say("and again");
    expect(fakes.get("a")!.prompts[1]).not.toContain("instructions have changed");
    await room.stop();
    fakes = new Map();
    room = await openWith(cwd, [{ name: "a", adapter: "acp", command: "x", role: "critic" }], fakes);
    await room.say("resumed");
    expect(fakes.get("a")!.prompts[0]).toContain("Reply as a within Corina's current limits.");
    expect(fakes.get("a")!.prompts[0]).not.toContain("ROOM INSTRUCTIONS");
    await room.say("continuing");
    expect(fakes.get("a")!.prompts[1]).not.toContain("Reply as a within");
    await room.stop();
  });

  it("an old room whose trunk is checked out in your directory says how to move on", async () => {
    const cwd = tmp("repo");
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd });
    git("init", "-q", "-b", "main");
    writeFileSync(join(cwd, "f.txt"), "seed\n");
    git("add", "f.txt");
    git("commit", "-q", "-m", "seed");
    git("checkout", "-q", "-b", "room/r");
    const room = await Room.open({
      name: "r",
      cwd,
      seats: [{ name: "a", adapter: "acp", command: "x" }],
      human: "Corina",
      ui: { seatEvent() {}, askHuman: async () => "deny", status() {} },
      tools: false,
      makeSeat: (c) => new ToolSeat(c) as never,
    });
    await expect(room.start()).rejects.toThrow(/your checkout is on room\/r, the room's trunk .* Check out your own branch/);
  });
});

describe("the trunk and your branch, edge cases", () => {
  async function deskRoom() {
    const cwd = tmp("repo");
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=h", "-c", "user.email=h@h", ...a], { cwd, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    writeFileSync(join(cwd, "f.txt"), "seed\n");
    git("add", "f.txt");
    git("commit", "-q", "-m", "seed");
    const lines: string[] = [];
    const room = await Room.open({
      name: "e",
      cwd,
      seats: [{ name: "a", adapter: "acp", command: "x" }],
      human: "Corina",
      ui: { seatEvent() {}, askHuman: async () => "deny", status: (l) => lines.push(l) },
      tools: false,
      makeSeat: (c) => new ToolSeat(c) as never,
    });
    await room.start();
    return { cwd, git, room, lines };
  }

  it("a branch that goes away and comes back is picked up again, not taken for a rewrite", async () => {
    const { git, room, lines } = await deskRoom();
    git("checkout", "-q", "-b", "side");
    git("branch", "-D", "main");
    await room.say("@a one");
    expect(lines).toContain("your branch main is gone; the trunk carries on from where it was");
    git("checkout", "-q", "-b", "main");
    writeFileSync(join(room.opts.cwd, "g.txt"), "back\n");
    git("add", "g.txt");
    git("commit", "-q", "-m", "back");
    await room.say("@a two");
    expect(lines.some((l) => /rewritten/.test(l))).toBe(false);
    expect(lines.some((l) => /^Corina's main came into room\/e: 1 commit/.test(l))).toBe(true);
    await room.stop();
  });

  it("a conflict is said once, retried each turn, and goes in once resolved", async () => {
    const { cwd, git, room, lines } = await deskRoom();
    // The trunk changes f.txt one way (as a landing would), your branch another.
    writeFileSync(join(room.trunkDir, "f.txt"), "trunk\n");
    execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@a", "commit", "-qam", "trunk side"], { cwd: room.trunkDir });
    writeFileSync(join(cwd, "f.txt"), "mine\n");
    git("commit", "-qam", "mine");
    await room.say("@a one");
    await room.say("@a two");
    expect(lines.filter((l) => /conflicts with room\/e/.test(l)).length).toBe(1);
    expect(room.state.base?.conflict).toBeDefined();
    // You resolve by making your branch agree; the next turn brings it in.
    writeFileSync(join(cwd, "f.txt"), "trunk\n");
    git("commit", "-qam", "agree");
    await room.say("@a three");
    expect(room.state.base?.conflict).toBeUndefined();
    expect(readFileSync(join(room.trunkDir, "f.txt"), "utf8")).toBe("trunk\n");
    await room.stop();
  });

  it("never aborts a merge you are resolving in the trunk: landing and your branch wait", async () => {
    const { cwd, git, room, lines } = await deskRoom();
    writeFileSync(join(room.trunkDir, "f.txt"), "trunk\n");
    execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@a", "commit", "-qam", "trunk side"], { cwd: room.trunkDir });
    writeFileSync(join(cwd, "f.txt"), "mine\n");
    git("commit", "-qam", "mine");
    await room.say("@a one");
    // You start resolving in the trunk, as the room told you to.
    try {
      execFileSync("git", ["merge", "main"], { cwd: room.trunkDir, stdio: "ignore" });
    } catch {
      /* the conflict */
    }
    writeFileSync(join(room.trunkDir, "f.txt"), "resolved half-way\n");
    // A seat lands, and your branch moves again, while you are at it.
    writeFileSync(join(room.seatCwd("a"), "new.txt"), "x\n");
    await room.land("a");
    writeFileSync(join(cwd, "g.txt"), "more\n");
    git("add", "g.txt");
    git("commit", "-qm", "more");
    await room.say("@a two");
    // Your half-done resolution is still there, mid-merge.
    expect(readFileSync(join(room.trunkDir, "f.txt"), "utf8")).toBe("resolved half-way\n");
    expect(execFileSync("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: room.trunkDir, encoding: "utf8" }).trim()).not.toBe("");
    expect(lines.some((l) => /^a's work is waiting to land: the trunk is mid-merge .*; it lands by itself once that is finished$/.test(l))).toBe(true);
    expect(lines.some((l) => /^the trunk is mid-merge \(.*\); your main comes in once you finish there$/.test(l))).toBe(true);
    // You finish the merge; the next turn lands a's queued work by itself.
    execFileSync("git", ["-c", "user.name=h", "-c", "user.email=h@h", "commit", "-qam", "resolved"], { cwd: room.trunkDir });
    await room.say("@a three");
    expect(lines.some((l) => /^a landed 1 commit on room\/e/.test(l))).toBe(true);
    expect(readFileSync(join(room.trunkDir, "new.txt"), "utf8")).toBe("x\n");
    await room.stop();
  });

  it("says 'uncommitted changes', not 'mid-merge', when nobody is merging", async () => {
    const { cwd, git, room, lines } = await deskRoom();
    writeFileSync(join(room.trunkDir, "f.txt"), "edited by hand\n");
    writeFileSync(join(cwd, "g.txt"), "g\n");
    git("add", "g.txt");
    git("commit", "-qm", "g");
    await room.say("@a go");
    expect(lines.some((l) => /^the trunk has uncommitted changes \(f\.txt\); your main comes in once they are committed or undone/.test(l))).toBe(true);
    await room.stop();
  });

  it("the landing check gates a landing, tells the seat why, and /land --force skips it", async () => {
    const { room, lines } = await deskRoom();
    const deskA = room.seatCwd("a");
    room.setLandCheck("test -f ok.txt || (echo 'ok.txt is missing'; exit 3)");
    writeFileSync(join(deskA, "work.txt"), "w\n");
    await room.land("a");
    expect(lines.some((l) => /^a's work did not land: the check .* failed \(3, \d+s\)/.test(l))).toBe(true);
    expect(existsSync(join(room.trunkDir, "work.txt"))).toBe(false);
    await room.say("@a what happened?");
    const seat = (room as unknown as { seats: Map<string, ToolSeat> }).seats.get("a")!;
    expect(seat.prompts.at(-1)).toContain("[room]: Your landing was refused:");
    expect(seat.prompts.at(-1)).toContain("ok.txt is missing");
    writeFileSync(join(deskA, "ok.txt"), "");
    await room.land("a");
    expect(lines).toContain("a: the check passed (0s)");
    expect(existsSync(join(room.trunkDir, "work.txt"))).toBe(true);
    room.setLandCheck("false");
    writeFileSync(join(deskA, "more.txt"), "m\n");
    await room.land("a", { force: true });
    expect(existsSync(join(room.trunkDir, "more.txt"))).toBe(true);
    await room.stop();
  });

  it("a pid file whose process was reused (after a reboot) does not keep a room open", () => {
    const cwd = tmp("pid");
    mkdirSync(join(cwd, ".room", "x"), { recursive: true });
    writeFileSync(join(cwd, ".room", "x", "pid"), `${process.pid} Mon Jan 1 00:00:00 2001`);
    expect(isRunning(cwd, "x")).toBe(false);
    writeFileSync(join(cwd, ".room", "x", "pid"), `${process.pid}`);
    expect(isRunning(cwd, "x")).toBe(true);
  });

  it("archive commits a seat's unfinished work before removing its desk, and does not count linked folders", async () => {
    const { cwd, git, room } = await deskRoom();
    const desk = room.seatCwd("a");
    writeFileSync(join(desk, "wip.txt"), "half done\n");
    mkdirSync(join(cwd, "big"), { recursive: true });
    writeFileSync(join(cwd, "big", "blob"), "x".repeat(200_000));
    symlinkSync(join(cwd, "big"), join(desk, "linked"));
    expect(isRunning(cwd, "e")).toBe(true);
    await room.stop();
    expect(isRunning(cwd, "e")).toBe(false);
    const { saved } = await archiveRoom(cwd, "e");
    expect(saved).toBeLessThan(150_000);
    expect(existsSync(desk)).toBe(false);
    expect(existsSync(room.trunkDir)).toBe(false);
    expect(git("show", "desk/e/a:wip.txt")).toBe("half done");
    expect(git("log", "-1", "--format=%an", "desk/e/a")).toBe("a");
  });

  it("prune archives idle rooms, deletes only merged branches, and skips an open room", async () => {
    const { cwd, git, room } = await deskRoom();
    expect((await pruneRooms(cwd))[0]).toMatchObject({ room: "e", skipped: "open right now" });
    writeFileSync(join(room.seatCwd("a"), "new.txt"), "unlanded\n");
    await room.stop();
    const dry = await pruneRooms(cwd, { branches: true, dryRun: true });
    expect(dry[0].deleted).toEqual(["room/e"]);
    expect(dry[0].kept).toEqual(["desk/e/a (uncommitted work in its desk)"]);
    expect(existsSync(room.seatCwd("a"))).toBe(true);
    const [r] = await pruneRooms(cwd, { branches: true });
    // a's desk now holds a commit the trunk lacks: kept. The trunk has nothing main lacks: deleted.
    expect(r.kept).toEqual(["desk/e/a (1 commit not in room/e)"]);
    expect(r.deleted).toEqual(["room/e"]);
    expect(git("branch", "--list", "desk/e/a")).toContain("desk/e/a");
    expect(existsSync(room.seatCwd("a"))).toBe(false);
  });

  it("desk links are never committed, even with a trailing-slash ignore pattern", async () => {
    const cwd = tmp("links");
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=h", "-c", "user.email=h@h", ...a], { cwd, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    writeFileSync(join(cwd, ".gitignore"), "node_modules/\n");
    mkdirSync(join(cwd, "node_modules", "dep"), { recursive: true });
    git("add", ".gitignore");
    git("commit", "-q", "-m", "seed");
    const room = await Room.open({
      name: "l",
      cwd,
      seats: [{ name: "a", adapter: "acp", command: "x" }],
      human: "Corina",
      ui: { seatEvent() {}, askHuman: async () => "deny", status() {} },
      tools: false,
      makeSeat: (c) => new ToolSeat(c) as never,
    });
    await room.start();
    const desk = room.seatCwd("a");
    expect(lstatSync(join(desk, "node_modules")).isSymbolicLink()).toBe(true);
    // Invisible to a seat's own git, and dropped by the room's commit even if staged.
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: desk, encoding: "utf8" })).toBe("");
    writeFileSync(join(desk, "work.txt"), "w\n");
    await commitTurn(desk, "a", "a: work");
    expect(git("show", "--name-only", "--format=", "desk/l/a")).toBe("work.txt");
    await room.stop();
  });

  it("a desk mid-merge with conflicts is not committed, landed, or archived away", async () => {
    const { cwd, git, room } = await deskRoom();
    const desk = room.seatCwd("a");
    const dgit = (...a: string[]) => execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@a", ...a], { cwd: desk, encoding: "utf8" });
    writeFileSync(join(desk, "f.txt"), "from a\n");
    dgit("commit", "-qam", "a");
    writeFileSync(join(room.trunkDir, "f.txt"), "from trunk\n");
    execFileSync("git", ["-c", "user.name=h", "-c", "user.email=h@h", "commit", "-qam", "t"], { cwd: room.trunkDir });
    expect(() => dgit("merge", "-q", "room/e")).toThrow();
    await expect(commitTurn(desk, "a", "x")).rejects.toBeInstanceOf(MidMergeError);
    await expect(room.land("a", { force: true })).rejects.toThrow(/unresolved conflicts in f.txt/);
    expect(git("show", "room/e:f.txt")).toBe("from trunk");
    await room.stop();
    const { kept } = await archiveRoom(cwd, "e");
    expect(kept).toContain(desk);
    expect(existsSync(join(desk, "f.txt"))).toBe(true);
  });

  it("archive refuses an open room; prune keeps a branch it cannot delete instead of failing", async () => {
    const { cwd, room } = await deskRoom();
    await expect(archiveRoom(cwd, "e")).rejects.toThrow(/is open/);
    writeFileSync(join(room.trunkDir, "f.txt"), "yours, unsaved\n");
    await room.stop();
    const [r] = await pruneRooms(cwd, { branches: true });
    expect(r.deleted).toEqual(["desk/e/a"]);
    expect(r.kept.some((k) => k.startsWith("room/e ("))).toBe(true);
  });

  it("a room set to no cap or no check keeps it on resume, whatever the defaults say", async () => {
    const cwd = tmp("cap");
    const open = () =>
      Room.open({
        name: "c",
        cwd,
        seats: [{ name: "a", adapter: "acp", command: "x" }],
        human: "Corina",
        ui: { seatEvent() {}, askHuman: async () => "deny", status() {} },
        git: false,
        tools: false,
        cap: 6,
        landCheck: "true",
        makeSeat: (c) => new ToolSeat(c) as never,
      });
    const first = await open();
    first.setCap(null);
    first.setLandCheck(null);
    await first.stop();
    const again = await open();
    expect(again.cap).toBeNull();
    expect(JSON.parse(readFileSync(join(cwd, ".room", "c", "state.json"), "utf8")).landCheck).toBeNull();
    await again.stop();
  });

  it("a repository with no commits gets a clear error, not a crash", async () => {
    const cwd = tmp("empty");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd });
    await expect(
      Room.open({
        name: "z",
        cwd,
        seats: [{ name: "a", adapter: "acp", command: "x" }],
        human: "Corina",
        ui: { seatEvent() {}, askHuman: async () => "deny", status() {} },
        tools: false,
        makeSeat: (c) => new ToolSeat(c) as never,
      }).then((r) => r.start()),
    ).rejects.toThrow(/no commits yet/);
  });
});

describe("past rooms", () => {
  async function aRoom(cwd: string, name: string, git = false) {
    const ui: RoomUI = { seatEvent() {}, askHuman: async () => "deny", status() {} };
    const room = await Room.open({
      name,
      cwd,
      seats: [{ name: "a", adapter: "acp", command: "x" }],
      human: "Corina",
      ui,
      git: git ? undefined : false,
      tools: false,
      makeSeat: (c) => new ToolSeat(c) as never,
    });
    await room.start();
    await room.say("@a hello there");
    await room.stop();
  }

  it("lists rooms here and indexed elsewhere, newest first, with the last thing said", async () => {
    const env = { ...process.env, ROOM_CONFIG_DIR: tmp("cfg") };
    const here = tmp("here");
    const there = tmp("there");
    await aRoom(here, "one");
    await aRoom(there, "two");
    recordRoom(there, "two", env);
    recordRoom(there, "two", env);
    expect(listRooms(here).map((r) => r.name)).toEqual(["one"]);
    const all = listRooms(here, { everywhere: true, env });
    expect(all.map((r) => r.name).sort()).toEqual(["one", "two"]);
    expect(all.find((r) => r.name === "one")).toMatchObject({ seats: ["a"], archived: false, last: "a: ok" });
  });

  it("archive gzips the transcript and removes desks; reading and resuming still work", async () => {
    const cwd = tmp("repo");
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd });
    git("init", "-q", "-b", "main");
    writeFileSync(join(cwd, "f.txt"), "seed\n");
    git("add", "f.txt");
    git("commit", "-q", "-m", "seed");
    await aRoom(cwd, "big", true);
    const desk = join(cwd, ".room", "big", "desks", "a");
    expect(existsSync(desk)).toBe(true);
    const before = readTranscript(cwd, "big").length;
    const { saved } = await archiveRoom(cwd, "big");
    expect(saved).toBeGreaterThan(0);
    expect(existsSync(desk)).toBe(false);
    expect(existsSync(join(cwd, ".room", "big", "transcript.jsonl.gz"))).toBe(true);
    expect(listRooms(cwd)[0]).toMatchObject({ archived: true, desks: 0 });
    expect(readTranscript(cwd, "big").length).toBe(before);
    expect(execFileSync("git", ["branch", "--list", "desk/big/a"], { cwd, encoding: "utf8" })).toContain("desk/big/a");
    // Opening it again unpacks the transcript and carries on counting.
    const t = Transcript.open(join(cwd, ".room", "big", "transcript.jsonl"));
    expect(t.entries.length).toBe(before);
    expect(t.append("Corina", "message", "back").id).toBe(before + 1);
  });
});

describe("the menu", () => {
  const roster: SeatConfig[] = [
    { name: "claude", adapter: "acp", command: "claude-agent-acp" },
    { name: "grok", adapter: "acp", command: "grok" },
  ];
  function ctx(over: Partial<MenuContext> = {}) {
    const saved: unknown[] = [];
    const teams = new Map<string, Team>();
    const keys: Array<string | undefined> = [];
    const c: MenuContext = {
      roster,
      roles: [
        { id: "critic", label: "Critic" },
        { id: "builder", label: "Builder" },
      ],
      settings: {},
      teams: {
        list: () => [...teams.keys()],
        load: name => teams.get(name)!,
        save: (name, team, replace) => {
          if (!replace && teams.has(name)) throw new Error("Already saved");
          teams.set(name, team);
        },
        fromRoom: () => { throw new Error("Unexpected history read"); },
      },
      firstRun: false,
      skills: [{ name: "pdf", description: "Read PDFs", harness: "claude", dir: "/x" }],
      mcp: [{ name: "linear", harness: "claude", source: "x", command: "npx" }],
      rooms: () => [],
      transcript: () => [],
      archive: async () => ({ saved: 0 }),
      save: (s) => saved.push(s),
      saveKey: (k) => keys.push(k),
      cwd: "/w",
      ...over,
    };
    return { c, saved, keys, teams };
  }
  const tick = () => new Promise((r) => setTimeout(r, 30));
  const DOWN = "\u001b[B";
  const RIGHT = "\u001b[C";
  const UP = "\u001b[A";

  it("saves a team without changing defaults and opens it for review before a new launch", async () => {
    const { c, saved, teams } = ctx({ settings: { seats: ["grok"], human: "Alex", shareMcp: ["local"] } });
    let result: MenuResult | undefined;
    const r = render(<Menu ctx={c} onDone={x => { result = x; }} />);
    const press = async (...keys: string[]) => {
      for (const k of keys) { r.stdin.write(k); await tick(); }
    };
    await tick();
    await press("\r", DOWN, DOWN, "\r", DOWN, " ", RIGHT, "\t", UP, UP, UP, "\r", "design", "\r");
    expect(r.lastFrame()).toContain("Saved team design");
    expect(teams.get("design")).toMatchObject({ seats: ["grok", "claude"], roles: { claude: "critic" }, profiles: { claude: "coding" } });
    expect(teams.get("design")).not.toHaveProperty("shareMcp");
    await press("\r", "design", "\r");
    expect(r.lastFrame()).toContain("Replace team design?");
    await press("\u001b", "\u001b", DOWN, DOWN, DOWN, "\r");
    expect(r.lastFrame()).toContain("design · grok, claude");
    await press("\r");
    expect(result).toBeUndefined();
    expect(r.lastFrame()).toContain("Start fresh with grok, claude");
    await press("\r");
    expect(result).toEqual({ action: "start", settings: { ...teams.get("design"), human: "Alex", shareMcp: ["local"] } });
    expect(saved).toEqual([]);
    expect(c.settings.seats).toEqual(["grok"]);
    r.unmount();
  });

  it("captures the latest setup from Past rooms without opening the transcript or resuming", async () => {
    const { c, teams } = ctx({ rooms: () => [{ kind: "managed", id: "room-123", name: "main", cwd: "/old-project",
      latestSeats: ["grok"], seats: ["claude"], updated: new Date(), bytes: 120, archived: true, desks: 0 }] });
    const team = teamFromSetup({ seats: ["grok"], mode: "parallel", wake: "addressed" }, roster);
    c.teams.fromRoom = id => {
      expect(id).toBe("room-123");
      return { team };
    };
    c.transcript = () => { throw new Error("No transcript needed"); };
    const r = render(<Menu ctx={c} onDone={() => { throw new Error("No launch expected"); }} />);
    await tick();
    for (const k of [DOWN, "\r", "\r", UP, UP]) { r.stdin.write(k); await tick(); }
    expect(r.lastFrame()).toContain("Save as team (grok)");
    for (const k of ["\r", "archive", "\r"]) { r.stdin.write(k); await tick(); }
    expect(teams.get("archive")).toEqual(team);
    r.unmount();
  });

  it("configures pins by seat through the topic tree, including clear and restore", async () => {
    const { c, saved } = ctx({ settings: { seats: ["claude"] }, roster: [{ ...roster[0], skillPins: ["topic:writing"] }, roster[1]] });
    const r = render(<Menu ctx={c} onDone={() => {}} />);
    const type = async (...keys: string[]) => {
      for (const key of keys) { r.stdin.write(key); await tick(); }
    };
    await tick();
    await type("\r", DOWN, DOWN, "\r", DOWN, "s");
    expect(r.lastFrame()).toContain("Skill pins for claude");
    expect(r.lastFrame()).toContain("1/5 pinned");
    await type("\u0018");
    expect(r.lastFrame()).toContain("0/5 pinned");
    await type("\u0012");
    expect(r.lastFrame()).toContain("1/5 pinned");
    await type("\r", "\t", "\r", "\t");
    expect(r.lastFrame()).toContain("3/5 pinned");
    await type("\u001b", "\u001b", "\u001b");
    expect(r.lastFrame()).toContain("pins 3");
    expect(saved).toHaveLength(0);
    await type(DOWN, DOWN, DOWN, DOWN, DOWN, DOWN, DOWN, DOWN, "\r");
    expect(saved[0]).toMatchObject({ skillPins: { claude: ["topic:writing", "topic:writing/files", "pdf"] } });
    expect(c.roster[0].skillPins).toEqual(["topic:writing"]);
    r.unmount();
  });

  it("first run: start opens choices, configure can save defaults and then launch them", async () => {
    let result: MenuResult | undefined;
    const { c, saved } = ctx({ firstRun: true });
    const r = render(<Menu ctx={c} onDone={(x) => (result = x)} />);
    await tick();
    expect(r.lastFrame()).toContain("Start room");
    r.stdin.write("\r");
    await tick();
    expect(result).toBeUndefined();
    expect(r.lastFrame()).toContain("Start default (no seats set)");
    expect(r.lastFrame()).toContain("Start last room setup (none yet)");
    for (const k of [DOWN, DOWN, "\r", DOWN, " ", DOWN, " ", RIGHT]) {
      r.stdin.write(k);
      await tick();
    }
    expect(r.lastFrame()).toMatch(/\[x\] grok\s+role: Critic/);
    // Down past profile, wake, cap, order, TUI and Start to Save as default.
    for (const k of [DOWN, DOWN, DOWN, DOWN, DOWN, DOWN, DOWN, "\r"]) {
      r.stdin.write(k);
      await tick();
    }
    expect(saved).toEqual([{ seats: ["claude", "grok"], roles: { grok: "critic" } }]);
    for (const k of ["\u001b", "\r"]) {
      r.stdin.write(k);
      await tick();
    }
    expect(result).toEqual({ action: "start", settings: saved[0] });
    r.unmount();
  });

  it("home: start returns start; the moderator screen saves a key", async () => {
    let result: MenuResult | undefined;
    const { c, keys } = ctx({ settings: { seats: ["claude"] } });
    const r = render(<Menu ctx={c} onDone={(x) => (result = x)} />);
    await tick();
    expect(r.lastFrame()).toContain("Skills & MCP (1 skills, 1 servers)");
    for (const k of [DOWN, DOWN, "\r", DOWN, DOWN, "\r"]) {
      r.stdin.write(k);
      await tick();
    }
    expect(r.lastFrame()).toContain("OpenRouter API key");
    r.stdin.write("sk-or-v1-secretsecret");
    await tick();
    expect(r.lastFrame()).not.toContain("secretsecret");
    r.stdin.write("\r");
    await tick();
    expect(keys).toEqual(["sk-or-v1-secretsecret"]);
    expect(r.lastFrame()).toContain("OpenRouter key: sk-or-v1…cret");
    r.stdin.write("\u001b");
    await tick();
    r.stdin.write("\r");
    await tick();
    expect(result).toBeUndefined();
    r.stdin.write("\r");
    await tick();
    expect(result).toEqual({ action: "start", settings: { seats: ["claude"] } });
    r.unmount();
  });

  it("skills: toggling an MCP server to share, and saving", async () => {
    const { c, saved } = ctx();
    const r = render(<Menu ctx={c} onDone={() => undefined} />);
    await tick();
    for (const k of [DOWN, DOWN, DOWN, "\r", DOWN, DOWN, " ", DOWN, "\r"]) {
      r.stdin.write(k);
      await tick();
    }
    expect(r.lastFrame()).toMatch(/\[x\] mcp linear/);
    expect(saved).toEqual([{ shareMcp: ["linear"] }]);
    r.unmount();
  });

  it("starts the last setup as a new room and leaves defaults alone", async () => {
    let result: MenuResult | undefined;
    const lastSetup = { seats: ["claude", "grok"], roles: { grok: "critic" }, personas: { grok: "Look for edge cases" }, tui: false };
    const { c, saved } = ctx({ settings: { seats: ["claude"] }, lastSetup });
    const r = render(<Menu ctx={c} onDone={(x) => (result = x)} />);
    await tick();
    for (const k of ["\r", DOWN, "\r"]) {
      r.stdin.write(k);
      await tick();
    }
    expect(result).toEqual({ action: "start", settings: lastSetup });
    expect(saved).toEqual([]);
    expect(c.settings.seats).toEqual(["claude"]);
    r.unmount();
  });

  it("configures seats, roles and personas for one room without saving defaults", async () => {
    let result: MenuResult | undefined;
    const { c, saved } = ctx({ settings: { seats: ["claude"], roles: { grok: "critic" }, personas: { grok: "Original persona" } } });
    const r = render(<Menu ctx={c} onDone={(x) => (result = x)} />);
    await tick();
    for (const k of ["\r", DOWN, DOWN, "\r"]) {
      r.stdin.write(k);
      await tick();
    }
    expect(r.lastFrame()).toMatch(/grok\s+role: Critic\s+coding\s+persona: Original persona/);
    for (const k of [DOWN, " ", DOWN, " ", RIGHT, "\t", "\t", "\r", " with care", "\r", DOWN, RIGHT, RIGHT, DOWN, DOWN, DOWN, DOWN, DOWN, "\r"]) {
      r.stdin.write(k);
      await tick();
    }
    expect(result).toEqual({ action: "start", settings: { seats: ["grok"], profile: "discussion", profiles: { grok: "review" }, roles: { grok: "builder" }, personas: { grok: "Original persona with care" } } });
    expect(saved).toEqual([]);
    expect(c.settings.seats).toEqual(["claude"]);
    expect(c.settings.roles?.grok).toBe("critic");
    expect(c.settings.personas?.grok).toBe("Original persona");
    r.unmount();
  });

  it("discarding configuration returns to the start choices with defaults intact", async () => {
    let result: MenuResult | undefined;
    const { c, saved } = ctx({ settings: { seats: ["claude"] } });
    const r = render(<Menu ctx={c} onDone={(x) => (result = x)} />);
    await tick();
    for (const k of ["\r", DOWN, DOWN, "\r", DOWN, " ", DOWN, " ", "\u001b"]) {
      r.stdin.write(k);
      await tick();
    }
    expect(r.lastFrame()).toContain("Start default (claude)");
    r.stdin.write("\r");
    await tick();
    expect(result).toEqual({ action: "start", settings: { seats: ["claude"] } });
    expect(saved).toEqual([]);
    r.unmount();
  });

  it("does not launch when defaults or last setup are missing", async () => {
    let result: MenuResult | undefined;
    const { c } = ctx();
    const r = render(<Menu ctx={c} onDone={(x) => (result = x)} />);
    await tick();
    for (const k of ["\r", "\r"]) {
      r.stdin.write(k);
      await tick();
    }
    expect(r.lastFrame()).toContain("No seats selected");
    for (const k of [DOWN, "\r"]) {
      r.stdin.write(k);
      await tick();
    }
    expect(r.lastFrame()).toContain("No last setup saved yet");
    expect(result).toBeUndefined();
    r.unmount();
  });

  it("explains when a last setup contains a seat outside the current roster", async () => {
    let result: MenuResult | undefined;
    const { c } = ctx({ lastSetup: { seats: ["hermes"] } });
    const r = render(<Menu ctx={c} onDone={(x) => (result = x)} />);
    await tick();
    for (const k of ["\r", DOWN, "\r"]) {
      r.stdin.write(k);
      await tick();
    }
    expect(r.lastFrame()).toContain("Seats unavailable in this roster: hermes");
    expect(result).toBeUndefined();
    r.unmount();
  });

  it("lists both kinds of past room and resumes a managed room in the current project", async () => {
    let result: MenuResult | undefined;
    const { c } = ctx({
      rooms: () => [
        {
          kind: "managed", id: "room-123", name: "main", cwd: "/old-project", started: "2026-10-01T12:00:00Z",
          seats: ["claude"], updated: new Date("2026-10-02T12:00:00Z"), bytes: 120, archived: false, desks: 1,
        },
        {
          kind: "hosted", id: "shared", name: "shared", human: "Corina", updated: new Date("2026-10-01T12:00:00Z"),
          bytes: 80, live: false,
        },
      ],
    });
    const r = render(<Menu ctx={c} onDone={(x) => (result = x)} />);
    await tick();
    for (const k of [DOWN, "\r"]) { r.stdin.write(k); await tick(); }
    expect(r.lastFrame()).toContain("main");
    expect(r.lastFrame()).toContain("shared");
    r.stdin.write("\r");
    await tick();
    expect(r.lastFrame()).toContain("managed room #room-123");
    expect(r.lastFrame()).toContain("Resume here in /w");
    for (const k of [DOWN, "\r"]) { r.stdin.write(k); await tick(); }
    expect(result).toEqual({ action: "resume", id: "room-123", cwd: "/w" });
    r.unmount();
  });

  it("requires an explicit seat choice when a saved seat is missing from the current project's roster", async () => {
    let result: MenuResult | undefined;
    const { c } = ctx({
      rooms: () => [{
        kind: "managed", id: "room-123", name: "main", cwd: "/old-project", seats: ["hermes"],
        updated: new Date("2026-10-02T12:00:00Z"), bytes: 120, archived: false, desks: 1,
      }],
    });
    const r = render(<Menu ctx={c} onDone={(x) => (result = x)} />);
    await tick();
    for (const k of [DOWN, "\r", "\r", DOWN, "\r"]) { r.stdin.write(k); await tick(); }
    expect(r.lastFrame()).toContain("Unavailable in this project's roster: hermes");
    expect(result).toBeUndefined();
    for (const k of [DOWN, " ", DOWN, "\r"]) { r.stdin.write(k); await tick(); }
    expect(result).toEqual({ action: "resume", id: "room-123", cwd: "/w", seats: ["grok"] });
    r.unmount();
  });

  it("selects the first native seats for a migrated room from the target project's roster", async () => {
    let result: MenuResult | undefined;
    const { c } = ctx({
      rooms: () => [{
        kind: "managed", id: "room-123", name: "game", cwd: "/old-project", seats: [], migrated: true,
        updated: new Date("2026-10-02T12:00:00Z"), bytes: 120, archived: false, desks: 0,
      }],
      rosterFor: cwd => [{ name: cwd === "/old-project" ? "claude" : "other", command: "fake", args: [] }],
    });
    const r = render(<Menu ctx={c} onDone={(x) => (result = x)} />);
    await tick();
    for (const k of [DOWN, "\r", "\r"]) { r.stdin.write(k); await tick(); }
    expect(r.lastFrame()).toContain("Resume hybrid in /old-project");
    expect(r.lastFrame()).toContain("Attach or host without starting native seats");
    for (const k of [DOWN, DOWN, "\r"]) { r.stdin.write(k); await tick(); }
    expect(r.lastFrame()).toContain("Choose native seats with space");
    expect(result).toBeUndefined();
    for (const k of [" ", DOWN, "\r"]) { r.stdin.write(k); await tick(); }
    expect(result).toEqual({ action: "resume", id: "room-123", cwd: "/old-project", seats: ["claude"], hybrid: true });
    r.unmount();
  });

  it("opens a saved hosted room from Past rooms and can read its transcript", async () => {
    let result: MenuResult | undefined;
    const { c } = ctx({
      rooms: () => [{ kind: "hosted", id: "shared", name: "shared", human: "Corina", updated: new Date("2026-10-01T12:00:00Z"), bytes: 80, live: false }],
      transcript: () => ["[Corina] Prior decision", "[grok] Agreed"],
    });
    const r = render(<Menu ctx={c} onDone={(x) => (result = x)} />);
    await tick();
    for (const k of [DOWN, "\r", "\r", "\r"]) { r.stdin.write(k); await tick(); }
    expect(r.lastFrame()).toContain("Prior decision");
    r.stdin.write("\u001b");
    await tick();
    expect(r.lastFrame()).toContain("Open shared room (rehost saved transcript)");
    for (const k of [DOWN, "\r"]) { r.stdin.write(k); await tick(); }
    expect(result).toEqual({ action: "host", name: "shared", live: false });
    r.unmount();
  });

  it("attaches to a live hosted room from Past rooms", async () => {
    let result: MenuResult | undefined;
    const { c } = ctx({
      rooms: () => [{ kind: "hosted", id: "shared", name: "shared", human: "Corina", updated: new Date("2026-10-01T12:00:00Z"), bytes: 80, live: true }],
    });
    const r = render(<Menu ctx={c} onDone={(x) => (result = x)} />);
    await tick();
    for (const k of [DOWN, "\r", "\r"]) { r.stdin.write(k); await tick(); }
    expect(r.lastFrame()).toContain("Open shared room (attach to live host)");
    for (const k of [DOWN, "\r"]) { r.stdin.write(k); await tick(); }
    expect(result).toEqual({ action: "host", name: "shared", live: true });
    r.unmount();
  });

  it("loads endpoint-verified hosted status asynchronously in Past rooms", async () => {
    let result: MenuResult | undefined;
    const shared: PastRoomSummary = { kind: "hosted", id: "shared", name: "shared", human: "Corina", updated: new Date("2026-10-01T12:00:00Z"), bytes: 80, live: true };
    const { c } = ctx({ rooms: async () => [shared] });
    const r = render(<Menu ctx={c} onDone={(x) => (result = x)} />);
    await tick();
    expect(r.lastFrame()).toContain("Past rooms (1)");
    for (const k of [DOWN, "\r", "\r"]) { r.stdin.write(k); await tick(); }
    expect(r.lastFrame()).toContain("Open shared room (attach to live host)");
    for (const k of [DOWN, "\r"]) { r.stdin.write(k); await tick(); }
    expect(result).toEqual({ action: "host", name: "shared", live: true });
    r.unmount();
  });
});

describe("discovery across more harnesses", () => {
  it("reads Cursor, Zed, Poolside, and Hermes servers, and Pi skills", () => {
    const home = tmp("more-home");
    const cwd = tmp("more-cwd");
    const put = (p: string, text: string) => {
      mkdirSync(join(p, ".."), { recursive: true });
      writeFileSync(p, text);
    };
    put(join(cwd, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { linear: { command: "npx", args: ["linear"] } } }));
    put(join(cwd, ".zed", "settings.json"), JSON.stringify({ context_servers: { docs: { command: "docs-mcp" } } }));
    put(join(cwd, ".poolside", "settings.local.yaml"), "mcp_servers:\n  pg:\n    command: pg-mcp\n    args:\n      - --ro\n  room:\n    command: x\n");
    put(join(home, ".hermes", "config.yaml"), "mcp_servers:\n  web:\n    url: https://example.test/mcp\n");
    put(join(home, ".pi", "agent", "skills", "tidy", "SKILL.md"), "---\nname: tidy\ndescription: tidy up\n---\n");
    const servers = findMcpServers({ home, cwd }).map((m) => `${m.harness}:${m.name}`);
    expect(servers).toEqual(expect.arrayContaining(["cursor:linear", "zed:docs", "pool:pg", "hermes:web"]));
    expect(servers).not.toContain("pool:room");
    expect(findMcpServers({ home, cwd }).find((m) => m.name === "pg")!.args).toEqual(["--ro"]);
    expect(findSkills({ home, cwd }).find((k) => k.name === "tidy")!.harness).toBe("pi");
    expect(harnessOf("pi")).toBe("pi");
    expect(harnessOf("pipx run x")).not.toBe("pi");
  });
});
