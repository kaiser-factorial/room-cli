/** The real CLI prints a reusable ID and resumes that conversation in a new cwd. */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { resolveManagedRoom } from "../src/managed-store.js";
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
