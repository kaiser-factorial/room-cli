import { homedir } from "node:os";
import { basename, join } from "node:path";
import { configObject, originsOf, type Skill } from "../skills.js";
import { codexCatalogSeat } from "./codex-startup.js";
import type { SeatConfig } from "./types.js";

/** Set child-only defaults. Even an empty explicit value belongs to the user. */
function defaults(seat: SeatConfig, values: Record<string, string>): SeatConfig {
  const env = { ...seat.env };
  for (const [key, value] of Object.entries(values)) {
    if (env[key] === undefined && process.env[key] === undefined) env[key] = value;
  }
  return { ...seat, env };
}

/** Hermes reads platform exclusions from its own config. Opt into a user-defined
 * room list only if the catalog can replace it and no previous exclusion is lost. */
function hermesPlatform(seat: SeatConfig, skills?: Skill[]): boolean {
  if (!skills?.length || ["HERMES_PLATFORM", "HERMES_SESSION_PLATFORM"].some(
    key => seat.env?.[key] !== undefined || process.env[key] !== undefined,
  )) return false;
  const home = seat.env?.HERMES_HOME ?? process.env.HERMES_HOME ?? join(seat.env?.HOME ?? homedir(), ".hermes");
  let lists;
  try { lists = configObject(join(home, "config.yaml")).skills?.platform_disabled; }
  catch { return false; } // Leave malformed config to the harness.
  const room: unknown = lists?.room;
  if (!Array.isArray(room) || !room.length) return false;
  const previous = new Set<string>();
  for (const platform of ["acp", "cli"]) {
    const names = lists[platform] ?? [];
    if (!Array.isArray(names) || !names.every(name => typeof name === "string" && room.includes(name))) return false;
    for (const name of names) previous.add(name);
  }
  const available = new Set(skills.flatMap(originsOf).filter(o => o.harness === "hermes").map(o => o.name));
  return room.every(name => previous.has(name) || available.has(name));
}

/** Applied only to managed launches. Never modify the saved roster or the parent environment. */
export function managedStartup(seat: SeatConfig, skills: Skill[] | undefined, cwd: string): SeatConfig {
  if (!seat.profile || seat.profile === "coding") return seat;
  const command = basename(seat.command);
  if (seat.adapter === "cli" && (seat.cli ?? command) === "agy") {
    const args = seat.args ?? [];
    return args.some(arg => /^--disable-slash-commands(?:=|$)/.test(arg))
      ? seat : { ...seat, args: [...args, "--disable-slash-commands"] };
  }
  if (seat.adapter === "acp" && command === "antigravity-acp")
    return defaults(seat, { AGY_EXTRA_ARGS: "--disable-slash-commands" });

  if (seat.adapter === "cli" ? (seat.cli ?? command) === "grok" : command === "grok") {
    return defaults(seat, {
      GROK_CLAUDE_SKILLS_ENABLED: "false", GROK_CURSOR_SKILLS_ENABLED: "false",
      GROK_CLAUDE_MCPS_ENABLED: "false", GROK_CURSOR_MCPS_ENABLED: "false",
    });
  }
  if (seat.adapter === "acp" && command === "hermes" && seat.args?.includes("acp"))
    return defaults(seat, {
      HERMES_ACP_SKIP_CONFIGURED_MCP: "1",
      ...(hermesPlatform(seat, skills) ? { HERMES_PLATFORM: "room" } : {}),
    });

  return skills ? codexCatalogSeat(seat, skills, cwd) : seat;
}

/** Distinguish the session endpoint from a preconfigured hosted "room" server.
 * The community agy print adapter ignores ACP session servers altogether. */
export function managedServer(seat: SeatConfig, agentName?: string): "room" | "roomseat" | undefined {
  if (basename(seat.command) === "antigravity-acp" && agentName === "Antigravity") return undefined;
  // codex-acp removes session servers whose names already occur in a config layer.
  return agentName === "hermes-agent" || agentName === "pool-acp" || agentName === "@agentclientprotocol/codex-acp"
    ? "roomseat" : "room";
}
