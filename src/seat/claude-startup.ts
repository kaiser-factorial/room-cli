import type { StartupProfile } from "../profiles.js";

/** Only this fixed text goes to the system prompt. Names, roles, paths,
 * pins and participant messages stay in the ordinary turn. */
export const CLAUDE_ROOM_SCOPE = "You are a participant in a shared Room session. An empty directory or a plugin's setup advice alone never initiates a task. Wait for the current Room handoff before choosing any action.";
export const CLAUDE_ACP = "@agentclientprotocol/claude-agent-acp";

/** Local launch preferences. No hook or permission settings are rewritten. */
export interface ClaudeStartup {
  skipPlugins?: string[];
  roomMcpOnly?: boolean;
  skillDescriptionChars?: number;
}

function sessionSettings({ skipPlugins, skillDescriptionChars }: ClaudeStartup) {
  const settings = {
    ...(skipPlugins?.length ? { enabledPlugins: Object.fromEntries(skipPlugins.map(id => [id, false])) } : {}),
    ...(skillDescriptionChars ? { skillListingMaxDescChars: skillDescriptionChars } : {}),
  };
  return Object.keys(settings).length ? settings : undefined;
}

/** Claude's ACP extension takes a preset append. A string would replace the
 * default system prompt. Omit empty options so the adapter keeps its defaults. */
export function claudeSessionMeta(startup: ClaudeStartup, profile: StartupProfile = "coding") {
  const settings = sessionSettings(startup);
  const options = {
    ...(settings ? { settings } : {}),
    ...(startup.roomMcpOnly || profile !== "coding" ? { strictMcpConfig: true } : {}),
    ...(profile !== "coding" ? { extraArgs: { "disable-slash-commands": null } } : {}),
  };
  return {
    systemPrompt: { append: CLAUDE_ROOM_SCOPE },
    ...(Object.keys(options).length ? { claudeCode: { options } } : {}),
  };
}

export function claudeLaunchArgs(startup: ClaudeStartup, args: string[] = [], profile: StartupProfile = "coding"): string[] {
  const settings = sessionSettings(startup);
  const promptOverride = args.some(arg => /^--(?:append-)?system-prompt(?:-file)?(?:=|$)/.test(arg));
  return [
    ...(promptOverride ? [] : ["--append-system-prompt", CLAUDE_ROOM_SCOPE]),
    ...(settings && !args.some(arg => /^--settings(?:=|$)/.test(arg)) ? ["--settings", JSON.stringify(settings)] : []),
    ...((startup.roomMcpOnly || profile !== "coding") && !args.includes("--strict-mcp-config") ? ["--strict-mcp-config"] : []),
    ...(profile !== "coding" && !args.includes("--disable-slash-commands") ? ["--disable-slash-commands"] : []),
  ];
}
