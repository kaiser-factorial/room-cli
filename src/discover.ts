/**
 * What the harnesses on this machine already have set up: skills (folders
 * with a SKILL.md) and MCP servers, read from each harness's own config.
 * The menu lists them; the room can share them with every seat.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import { parse as parseYaml } from "yaml";

export { findSkills, frontmatter, readSkill, searchSkills, type Skill } from "./skills.js";

export interface McpServerEntry {
  name: string;
  harness: string;
  source: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
}

interface Where {
  home?: string;
  cwd?: string;
}

function safeList(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** MCP servers configured for Claude Code, Codex, Grok, Gemini, Antigravity, Cursor, Zed, Poolside, and Hermes. (Pi has no MCP of its own.) */
export function findMcpServers(o: Where = {}): McpServerEntry[] {
  const home = o.home ?? homedir();
  const cwd = o.cwd ?? process.cwd();
  const out: McpServerEntry[] = [];
  const fromJson = (harness: string, path: string, pick: (doc: Record<string, unknown>) => unknown[]) => {
    const doc = readJson(path);
    if (!doc) return;
    for (const table of pick(doc)) {
      if (!table || typeof table !== "object") continue;
      for (const [name, v] of Object.entries(table as Record<string, Record<string, unknown>>)) out.push(entry(name, harness, path, v));
    }
  };
  const claudeJson = join(home, ".claude.json");
  fromJson("claude", claudeJson, (d) => [d.mcpServers, (d.projects as Record<string, { mcpServers?: unknown }> | undefined)?.[cwd]?.mcpServers]);
  fromJson("claude", join(cwd, ".mcp.json"), (d) => [d.mcpServers]);
  fromJson("gemini", join(home, ".gemini", "settings.json"), (d) => [d.mcpServers]);
  // Antigravity: a global mcp_config.json, and one per plugin (the room's own plugin aside).
  const agy = join(home, ".gemini", "config");
  fromJson("antigravity", join(agy, "mcp_config.json"), (d) => [d.mcpServers]);
  for (const root of [join(agy, "plugins"), join(cwd, ".agents", "plugins")]) {
    if (!isDir(root)) continue;
    for (const p of safeList(root)) if (p !== "room") fromJson("antigravity", join(root, p, "mcp_config.json"), (d) => [d.mcpServers]);
  }
  const fromToml = (harness: string, path: string) => {
    if (!existsSync(path)) return;
    try {
      const doc = parse(readFileSync(path, "utf8")) as { mcp_servers?: Record<string, Record<string, unknown>> };
      // The room's own server is not one to share.
      for (const [name, v] of Object.entries(doc.mcp_servers ?? {})) if (name !== "room") out.push(entry(name, harness, path, v));
    } catch {
      /* a config the harness itself would reject */
    }
  };
  // Cursor, Zed (which calls them context servers), Poolside and Hermes (YAML).
  fromJson("cursor", join(home, ".cursor", "mcp.json"), (d) => [d.mcpServers]);
  fromJson("cursor", join(cwd, ".cursor", "mcp.json"), (d) => [d.mcpServers]);
  fromJson("zed", join(home, ".config", "zed", "settings.json"), (d) => [d.context_servers]);
  fromJson("zed", join(cwd, ".zed", "settings.json"), (d) => [d.context_servers]);
  const fromYaml = (harness: string, path: string, key: string) => {
    if (!existsSync(path)) return;
    try {
      const doc = parseYaml(readFileSync(path, "utf8")) as Record<string, unknown> | null;
      const table = doc?.[key];
      if (!table || typeof table !== "object") return;
      for (const [name, v] of Object.entries(table as Record<string, Record<string, unknown>>)) if (name !== "room" && v && typeof v === "object") out.push(entry(name, harness, path, v));
    } catch {
      /* a config the harness itself would reject */
    }
  };
  fromYaml("pool", join(home, ".config", "poolside", "settings.yaml"), "mcp_servers");
  fromYaml("pool", join(cwd, ".poolside", "settings.yaml"), "mcp_servers");
  fromYaml("pool", join(cwd, ".poolside", "settings.local.yaml"), "mcp_servers");
  fromYaml("hermes", join(home, ".hermes", "config.yaml"), "mcp_servers");
  fromToml("codex", join(home, ".codex", "config.toml"));
  fromToml("grok", join(process.env.GROK_HOME && !o.home ? process.env.GROK_HOME : join(home, ".grok"), "config.toml"));
  fromToml("grok", join(cwd, ".grok", "config.toml"));
  return out;
}

function entry(name: string, harness: string, source: string, v: Record<string, unknown>): McpServerEntry {
  const strs = (x: unknown) => (Array.isArray(x) ? x.map(String) : undefined);
  const env = v.env && typeof v.env === "object" ? Object.fromEntries(Object.entries(v.env as object).map(([k, x]) => [k, String(x)])) : undefined;
  const url = typeof v.url === "string" ? v.url : typeof v.httpUrl === "string" ? v.httpUrl : typeof v.serverUrl === "string" ? v.serverUrl : undefined;
  return { name, harness, source, command: typeof v.command === "string" ? v.command : undefined, args: strs(v.args), env, url };
}

function readJson(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** Which harness a seat runs, from its command, so a server is not handed back to the harness that has it. */
export function harnessOf(command: string): string {
  const c = command.toLowerCase();
  if (c.includes("claude")) return "claude";
  if (c.includes("codex")) return "codex";
  if (c.includes("antigravity") || c.includes("agy")) return "antigravity";
  if (c.includes("gemini")) return "gemini";
  if (c.includes("hermes")) return "hermes";
  if (c.includes("grok")) return "grok";
  if (c.includes("pool")) return "pool";
  if (/(^|\/)pi$/.test(c) || c.includes("pi-coding-agent")) return "pi";
  return c;
}
