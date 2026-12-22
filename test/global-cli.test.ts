/** The real CLI prints a reusable ID and resumes that conversation in a new cwd. */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { resolveManagedRoom } from "../src/managed-store.js";
import { loadTeam } from "../src/teams.js";
import { FAKE_CLAUDE, TSX } from "./fixtures/index.js";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "room.ts");
const dirs: string[] = [];
const tmp = (label: string) => {
  const dir = mkdtempSync(join(tmpdir(), `room-global-cli-${label}-`));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("saves a running room and a past room as teams, then launches fresh in another project", () => {
  const config = tmp("teams");
  const a = tmp("origin");
  const b = tmp("destination");
  const env = { ...process.env, ROOM_CONFIG_DIR: config, OPENROUTER_API_KEY: "" };
  const roster = (role: string) => `[[seats]]\nname = "claude"\nadapter = "cli"\ncommand = ${JSON.stringify(FAKE_CLAUDE)}\ncli = "claude"\nrole = "${role}"\nprompt = "roster-private"\n[seats.env]\nFAKE_CLI_STATE = ${JSON.stringify(tmp("seat"))}\n`;
  writeFileSync(join(a, ".room.toml"), roster("critic"));
  writeFileSync(join(b, ".room.toml"), roster("researcher"));
  const defaults = join(config, "config.toml");
  writeFileSync(defaults, '[personas]\nclaude = "Ask about gaps"\n');
  const run = (cwd: string, args: string[], input = "") => execFileSync(TSX, [BIN, ...args], {
    cwd, env, input, encoding: "utf8", timeout: 30_000,
  });
  const flags = ["--no-git", "--moderator", "off"];
  const idOf = (text: string) => text.match(/Resume with: room resume (room-[a-f0-9]+)/)![1];
  const first = run(a, ["start", "claude", ...flags, "--profile", "discussion", "--auto", "--pin-skill", "claude=pdf"],
    "/pin add private decision\n/role claude none\n/wake addressed\n/cap off\n/parallel\n/team save panel\n/team save panel\n/q\n");
  expect(first).toContain("Saved native team panel");
  expect(first).toContain("already exists");
  const id = idOf(first);
  const team = loadTeam("panel", env);
  expect(team).toEqual({ seats: ["claude"], roles: { claude: "none" }, personas: { claude: "Ask about gaps" },
    profiles: { claude: "discussion" }, skillPins: { claude: ["pdf"] }, wake: "addressed", cap: "off", mode: "parallel" });
  run(b, ["team", "save", "launch", "--last"]);
  expect(loadTeam("launch", env)).toMatchObject({ roles: { claude: "critic" }, mode: "sequential", wake: "all" });
  const local = 'human = "Local"\n[personas]\nclaude = "local persona"\n[roles]\nclaude = "implementer"\n';
  writeFileSync(defaults, local);
  run(b, ["team", "save", "copy", "--from", id]);
  expect(loadTeam("copy", env)).toEqual(team);
  expect(run(b, ["team", "list"])).toContain("copy  claude");
  expect(run(b, ["team", "show", "copy"])).toContain("Ask about gaps");
  const started = run(b, ["start", "--team", "copy", ...flags, "--profile", "review", "--pin-skill", "claude=", "--wake", "last", "--cap", "1"],
    "/seats\n/pins\n/q\n");
  const newId = idOf(started);
  expect(newId).not.toEqual(id);
  expect(started).toContain("profile review  role none");
  expect(started).toContain("no pinned notes");
  const record = resolveManagedRoom(newId, env)!;
  const state = JSON.parse(readFileSync(join(record.episodes[0].stateDir, "state.json"), "utf8"));
  expect(state).toMatchObject({ profiles: { claude: "review" }, wake: "last", cap: 1, mode: "parallel",
    skillPins: { claude: [] }, startup: { claude: { persona: "Ask about gaps" } } });
  expect(state.auto).toBeFalsy();
  expect(state.startup.claude.role).toBeUndefined();
  expect(loadTeam("copy", env)).toEqual(team);
  expect(readFileSync(defaults, "utf8")).toBe(local);
  const resumed = run(b, ["resume", newId, ...flags], "/team save again\n/q\n");
  expect(resumed).toContain("Saved native team again");
  expect(loadTeam("again", env)).toEqual({ ...team, profiles: { claude: "review" }, skillPins: { claude: [] }, wake: "last", cap: 1 });
}, 90_000);

it("prints one managed resume hint after close and works from another project", () => {
  const config = tmp("config");
  const a = tmp("a");
  const b = tmp("b");
  const state = tmp("seat");
  const roster = join(tmp("roster"), "roster.toml");
  writeFileSync(roster, `[[seats]]\nname = "claude"\nadapter = "cli"\ncommand = ${JSON.stringify(FAKE_CLAUDE)}\ncli = "claude"\n[seats.env]\nFAKE_CLI_STATE = ${JSON.stringify(state)}\n`);
  const env = { ...process.env, ROOM_CONFIG_DIR: config, OPENROUTER_API_KEY: "" };
  const run = (cwd: string, command: string, ref?: string, input = "/q\n") => execFileSync(
    TSX,
    [BIN, "--roster", roster, command, ...(ref ? [ref] : ["claude", "--pin-skill", "claude=topic:design", "--pin-skill", "claude=pdf"]), "--no-git", "--cwd", cwd],
    { cwd, env, input, encoding: "utf8", timeout: 30_000 },
  );

  const first = run(a, "start", undefined, "/pin add Keep this decision\n/hold Keep the build --until testing ends\n/work Reviewing --rev abc\n/q\n");
  const hints = first.match(/Resume with: room resume (room-[a-f0-9]+)/g) ?? [];
  expect(hints).toHaveLength(1);
  const id = hints[0].split(" ").at(-1)!;
  const saved = resolveManagedRoom(id, env);
  expect(saved?.episodes).toHaveLength(1);
  expect(existsSync(join(config, "rooms", id, "transcript.jsonl"))).toBe(true);
  expect(JSON.parse(readFileSync(join(config, "rooms", id, "pins.json"), "utf8"))).toMatchObject([{ text: "Keep this decision" }]);
  expect(existsSync(join(a, ".room", "main", "transcript.jsonl"))).toBe(false);

  const second = run(b, "resume", id, "/who\n/status\n/history 3\n/q\n");
  expect(second).toContain("claude: idle");
  expect(second).toContain("HOLD · until testing ends — Keep the build");
  expect(second).toContain("WORK · revision abc — Reviewing");
  expect(second).toContain("OUTSTANDING");
  expect(second.match(/Resume with: room resume /g)).toHaveLength(1);
  expect(second).toContain(`Resume with: room resume ${id}`);
  const resumed = resolveManagedRoom(id, env)!;
  expect(resumed.episodes.map((e) => e.cwd)).toEqual([realpathSync(a), realpathSync(b)]);
  for (const episode of resumed.episodes)
    expect(JSON.parse(readFileSync(join(episode.stateDir, "state.json"), "utf8")).skillPins).toEqual({ claude: ["topic:design", "pdf"] });
  expect(readFileSync(join(config, "rooms", id, "transcript.jsonl"), "utf8")).toContain(`Working project changed from ${realpathSync(a)} to ${realpathSync(b)}`);
}, 70_000);

it("applies a no-argument slash command before sending its trailing message in the REPL", () => {
  const config = tmp("slash-config");
  const cwd = tmp("slash-project");
  const state = tmp("slash-seat");
  const roster = join(tmp("slash-roster"), "roster.toml");
  writeFileSync(roster, `[[seats]]\nname = "claude"\nadapter = "cli"\ncommand = ${JSON.stringify(FAKE_CLAUDE)}\ncli = "claude"\n[seats.env]\nFAKE_CLI_STATE = ${JSON.stringify(state)}\n`);
  const env = { ...process.env, ROOM_CONFIG_DIR: config, OPENROUTER_API_KEY: "" };
  const output = execFileSync(TSX, [BIN, "--roster", roster, "start", "claude", "--no-git", "--cwd", cwd], {
    cwd, env, input: "/parallel Hello after the switch\n/q\n", encoding: "utf8", timeout: 30_000,
  });
  expect(output).toContain("room mode: parallel");
  const id = output.match(/Resume with: room resume (room-[a-f0-9]+)/)?.[1];
  expect(id).toBeDefined();
  const entries = readFileSync(join(config, "rooms", id!, "transcript.jsonl"), "utf8")
    .trim().split("\n").map((line) => JSON.parse(line) as { from: string; kind: string; text: string });
  expect(entries).toContainEqual(expect.objectContaining({ from: "Corina", kind: "message", text: "Hello after the switch" }));
}, 40_000);

it("does not print a resume hint when a seat fails during startup", () => {
  const config = tmp("failed-config");
  const cwd = tmp("failed-project");
  const roster = join(tmp("failed-roster"), "roster.toml");
  writeFileSync(roster, '[[seats]]\nname = "claude"\nadapter = "acp"\ncommand = "/missing/room-cli-test-harness"\n');
  const run = spawnSync(TSX, [BIN, "--roster", roster, "start", "claude", "--no-git", "--cwd", cwd], {
    cwd,
    env: { ...process.env, ROOM_CONFIG_DIR: config, OPENROUTER_API_KEY: "" },
    input: "/q\n",
    encoding: "utf8",
    timeout: 30_000,
  });
  expect(run.status).not.toBe(0);
  expect(run.stdout).not.toContain("Resume with:");
}, 40_000);
