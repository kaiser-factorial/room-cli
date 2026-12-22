/**
 * Your defaults, set once in the menu: who joins a room, their roles and
 * personas, your name, the moderator, and which skills and MCP servers are
 * shared. `~/.config/room/config.toml` (or `$ROOM_CONFIG_DIR`).
 *
 * Secrets live apart, in `secrets.toml` beside it, readable only by you:
 * the OpenRouter key for the moderator. An environment variable wins.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse, stringify } from "smol-toml";
import type { WakeMode } from "./coordination/wake.js";
import { ConfigError, readProfiles, readSkillPins } from "./config.js";
import type { SkillPins } from "./skill-pins.js";
import { validTopic } from "./skill-tree.js";
import type { ProfileSettings } from "./profiles.js";
import type { ClaudeStartup } from "./seat/claude-startup.js";

export interface Settings extends ProfileSettings {
  skillPins?: SkillPins;
  /** Per-launch defaults for Claude seats managed by Room on this machine. */
  claudeStartup?: ClaudeStartup;
  /** Your name in the transcript. */
  human?: string;
  /** Who joins a room when you name no seats. */
  seats?: string[];
  /** Role presets by seat (the web app's roles). */
  roles?: Record<string, string>;
  /** Persona text by seat, appended to its preamble. */
  personas?: Record<string, string>;
  /** `auto`, `you`, `off`, or an OpenRouter model id. */
  moderator?: string;
  wake?: WakeMode;
  mode?: "parallel" | "sequential";
  cap?: number | "off";
  /** Open rooms in the TUI. */
  tui?: boolean;
  /** Offer every seat the active skills found in native harnesses (the room's `skills` tool). Default on. */
  shareSkills?: boolean;
  /** Local topic overrides by exact content id or name. */
  skillCategories?: Record<string, string>;
  /** MCP servers (by name, from any harness's config) for coding seats. */
  shareMcp?: string[];
  /** Ignored paths a desk borrows from the main checkout by link (names, * allowed). [] turns it off. */
  deskLinks?: string[];
}

export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.ROOM_CONFIG_DIR ?? join(homedir(), ".config", "room");
}

export function settingsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(configDir(env), "config.toml");
}

export function hasSettings(env: NodeJS.ProcessEnv = process.env): boolean {
  return existsSync(settingsPath(env));
}

export function loadSettings(env: NodeJS.ProcessEnv = process.env): Settings {
  return readSettings(settingsPath(env));
}

/** The most recently opened room's setup, separate from the user's defaults. */
export function loadLastSetup(env: NodeJS.ProcessEnv = process.env): Settings | undefined {
  const path = join(configDir(env), "last-room.toml");
  return existsSync(path) ? readSettings(path) : undefined;
}

function readSettings(path: string): Settings {
  if (!existsSync(path)) return {};
  let doc: Record<string, unknown>;
  try {
    doc = parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch (err) {
    throw new ConfigError(`${path}: ${(err as Error).message}`);
  }
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined);
  const map = (v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === "string")) as Record<string, string>
      : undefined;
  const categories = doc.skillCategories;
  if (categories !== undefined && (!categories || typeof categories !== "object" || Array.isArray(categories)
    || !Object.values(categories).every(validTopic))) {
    throw new ConfigError(`${path}: [skillCategories] needs topic paths such as engineering/testing`);
  }
  return {
    ...readProfiles(doc, path),
    skillPins: readSkillPins(doc.skillPins, path),
    skillCategories: map(categories),
    claudeStartup: readClaudeStartup(doc.claudeStartup, path),
    human: str(doc.human),
    seats: strs(doc.seats),
    roles: map(doc.roles),
    personas: map(doc.personas),
    moderator: str(doc.moderator),
    wake: doc.wake === "all" || doc.wake === "last" || doc.wake === "addressed" ? doc.wake : undefined,
    mode: doc.mode === "parallel" || doc.mode === "sequential" ? doc.mode : undefined,
    cap: typeof doc.cap === "number" ? doc.cap : doc.cap === "off" ? "off" : undefined,
    tui: typeof doc.tui === "boolean" ? doc.tui : undefined,
    shareSkills: typeof doc.shareSkills === "boolean" ? doc.shareSkills : undefined,
    shareMcp: strs(doc.shareMcp),
    deskLinks: strs(doc.deskLinks),
  };
}

function readClaudeStartup(value: unknown, path: string): ClaudeStartup | undefined {
  if (value === undefined) return;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ConfigError(`${path}: expected a [claudeStartup] table`);
  const { skipPlugins, roomMcpOnly, skillDescriptionChars } = value as Record<string, unknown>;
  if (skipPlugins !== undefined && (!Array.isArray(skipPlugins) ||
      !skipPlugins.every(id => typeof id === "string" && /^[\w.-]+@[\w.-]+$/.test(id))))
    throw new ConfigError(`${path}: claudeStartup.skipPlugins needs a list of plugin@marketplace IDs`);
  if (roomMcpOnly !== undefined && typeof roomMcpOnly !== "boolean")
    throw new ConfigError(`${path}: claudeStartup.roomMcpOnly must be true or false`);
  if (skillDescriptionChars !== undefined && (typeof skillDescriptionChars !== "number" ||
      !Number.isSafeInteger(skillDescriptionChars) || skillDescriptionChars < 1))
    throw new ConfigError(`${path}: claudeStartup.skillDescriptionChars must be a positive integer`);
  return {
    ...(skipPlugins ? { skipPlugins } : {}),
    ...(roomMcpOnly !== undefined ? { roomMcpOnly } : {}),
    ...(skillDescriptionChars ? { skillDescriptionChars } : {}),
  };
}

export function saveSettings(s: Settings, env: NodeJS.ProcessEnv = process.env): string {
  return writeSettings(s, settingsPath(env), "room defaults, written by the menu (room menu). Edit freely.");
}

export function saveLastSetup(s: Settings, env: NodeJS.ProcessEnv = process.env): string {
  return writeSettings(s, join(configDir(env), "last-room.toml"), "Last room setup. Starting it opens a new conversation.");
}

function writeSettings(s: Settings, path: string, comment: string): string {
  mkdirSync(join(path, ".."), { recursive: true });
  const clean = Object.fromEntries(
    Object.entries(s).filter(([, v]) => v !== undefined && !(typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0)),
  );
  writeFileSync(path, `# ${comment}\n` + stringify(clean) + "\n");
  return path;
}

// ---- secrets ----

export function secretsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(configDir(env), "secrets.toml");
}

export function loadSecrets(env: NodeJS.ProcessEnv = process.env): { openrouterApiKey?: string } {
  const path = secretsPath(env);
  if (!existsSync(path)) return {};
  try {
    const doc = parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    return { openrouterApiKey: typeof doc.openrouter_api_key === "string" ? doc.openrouter_api_key : undefined };
  } catch {
    return {};
  }
}

/** Save (or with undefined, forget) the OpenRouter key, in a file only you can read. */
export function saveOpenRouterKey(key: string | undefined, env: NodeJS.ProcessEnv = process.env): void {
  mkdirSync(configDir(env), { recursive: true, mode: 0o700 });
  const path = secretsPath(env);
  const body = key ? stringify({ openrouter_api_key: key }) + "\n" : "";
  writeFileSync(path, body, { mode: 0o600 });
  chmodSync(path, 0o600);
}

/** Put saved secrets into the environment, unless it already has them. */
export function applySecrets(env: NodeJS.ProcessEnv = process.env): void {
  const s = loadSecrets(env);
  if (s.openrouterApiKey && !env.OPENROUTER_API_KEY) env.OPENROUTER_API_KEY = s.openrouterApiKey;
}

/** `sk-or-v1-abcd…wxyz`: enough to recognise a key, not enough to use it. */
export function maskKey(key: string | undefined): string {
  if (!key) return "not set";
  return key.length <= 12 ? "set" : `${key.slice(0, 8)}…${key.slice(-4)}`;
}
