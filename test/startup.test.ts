import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { managedServer, managedStartup } from "../src/seat/startup.js";
import type { SeatConfig } from "../src/seat/types.js";
import { buildPreamble } from "../src/preamble.js";

const launch = (config: Partial<SeatConfig>) => managedStartup({
  name: "reader", adapter: "acp", command: "other", profile: "review", ...config,
}, [], "/test");
afterEach(() => vi.unstubAllEnvs());

describe("native startup by adapter", () => {
  it("scopes Grok compatibility imports to lighter profiles and honors explicit child and parent overrides", () => {
    vi.stubEnv("GROK_CLAUDE_MCPS_ENABLED", "true");
    vi.stubEnv("GROK_CURSOR_SKILLS_ENABLED", undefined);
    vi.stubEnv("GROK_CURSOR_MCPS_ENABLED", undefined);
    const env = { GROK_CLAUDE_SKILLS_ENABLED: "", CUSTOM: "keep" };
    for (const profile of ["review", "discussion"] as const) {
      for (const config of [{ command: "/usr/bin/grok" }, { command: "custom", adapter: "cli" as const, cli: "grok" }]) {
        expect(launch({ ...config, profile, env }).env).toEqual({
          ...env, GROK_CURSOR_SKILLS_ENABLED: "false", GROK_CURSOR_MCPS_ENABLED: "false",
        });
      }
    }
    expect(env).toEqual({ GROK_CLAUDE_SKILLS_ENABLED: "", CUSTOM: "keep" });
    expect(launch({ command: "grok", profile: "coding", env }).env).toBe(env);
    expect(launch({ name: "grok" }).env).toBeUndefined();
  });

  it("limits Antigravity flags to print adapters, retaining explicit arguments and native ACP", () => {
    vi.stubEnv("AGY_EXTRA_ARGS", undefined);
    const wrapper = { command: "antigravity-acp" };
    const cli = { command: "agy", adapter: "cli" as const };
    expect(launch(wrapper).env).toEqual({ AGY_EXTRA_ARGS: "--disable-slash-commands" });
    expect(launch({ ...wrapper, env: { AGY_EXTRA_ARGS: "--sandbox" } }).env?.AGY_EXTRA_ARGS).toBe("--sandbox");
    expect(launch({ ...wrapper, profile: "coding" }).env).toBeUndefined();
    expect(launch(cli).args).toEqual(["--disable-slash-commands"]);
    expect(launch({ ...cli, args: ["--disable-slash-commands=false"] }).args).toEqual(["--disable-slash-commands=false"]);
    const native = launch({ command: "agy", args: ["acp", "--sandbox"] });
    expect(native.args).toEqual(["acp", "--sandbox"]);
    expect(managedServer(native, "Antigravity")).toBe("room");
    expect(managedServer(launch(wrapper), "Antigravity")).toBeUndefined();
  });

  it("selects a configured Hermes filter only for a complete Room library without losing native exclusions", () => {
    const home = mkdtempSync(join(tmpdir(), "room-hermes-"));
    try {
      for (const key of ["HERMES_PLATFORM", "HERMES_SESSION_PLATFORM", "HERMES_ACP_SKIP_CONFIGURED_MCP"]) vi.stubEnv(key, undefined);
      const seat: SeatConfig = { name: "editor", adapter: "acp", command: "hermes", args: ["acp"], profile: "discussion", env: { HERMES_HOME: home } };
      const skills = [{ name: "pdf", harness: "hermes", dir: home, description: "" }];
      const config = join(home, "config.yaml");
      const start = () => managedStartup(seat, skills, home);
      expect(start().env).toEqual({ HERMES_HOME: home, HERMES_ACP_SKIP_CONFIGURED_MCP: "1" });
      writeFileSync(config, "skills:\n  platform_disabled:\n    room: [pdf]\n    acp: [private]\n");
      expect(start().env?.HERMES_PLATFORM).toBeUndefined();
      writeFileSync(config, "skills:\n  platform_disabled:\n    room: [pdf, private]\n    acp: [private]\n");
      expect(start().env?.HERMES_PLATFORM).toBe("room");
      expect(managedStartup({ ...seat, profile: "coding" }, skills, home).env).toBe(seat.env);
      expect(managedStartup(seat, undefined, home).env?.HERMES_PLATFORM).toBeUndefined();
      expect(managedStartup(seat, [{ ...skills[0], harness: "other" }], home).env?.HERMES_PLATFORM).toBeUndefined();
      vi.stubEnv("HERMES_SESSION_PLATFORM", "custom");
      expect(start().env?.HERMES_PLATFORM).toBeUndefined();
      vi.stubEnv("HERMES_ACP_SKIP_CONFIGURED_MCP", "0");
      expect(start().env?.HERMES_ACP_SKIP_CONFIGURED_MCP).toBeUndefined();
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it("names the managed server in instructions, even for renamed seats", () => {
    const seat = launch({ name: "artist", command: "pool" });
    const options = { seat, seats: [seat], skills: 10, topics: "design, game", human: "Operator", promptsForwarded: true };
    for (const agent of ["hermes-agent", "pool-acp", "@agentclientprotocol/codex-acp"]) {
      const server = managedServer(seat, agent);
      const text = buildPreamble({ ...options, tools: true, server });
      expect(text).toContain("mcp__roomseat__skills");
      expect(text).toContain("\nRoom skill topics (path) · design, game\n");
      expect(text).not.toContain("mcp__room__skills");
    }
    const noTools = buildPreamble({ ...options, tools: false });
    expect(noTools).toContain("For code reviews, confirm the revision only when authorized.");
    expect(noTools).toContain("[coordinate]");
    expect(noTools).not.toContain("mcp__");
  });
});
