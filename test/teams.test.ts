import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it } from "vitest";
import type { RoomState } from "../src/room.js";
import { applyTeam, listTeams, loadTeam, removeTeam, saveTeam, teamFromSetup, teamFromState } from "../src/teams.js";

const paths: string[] = [];
function temp() {
  const dir = mkdtempSync(join(tmpdir(), "room-teams-"));
  paths.push(dir);
  return { ROOM_CONFIG_DIR: dir };
}
afterEach(() => { for (const p of paths.splice(0)) rmSync(p, { recursive: true, force: true }); });

it("stores only selected native preferences, resolving roster defaults and preserving empty pins", () => {
  const env = temp();
  const roster = [
    { name: "B", role: "critic", prompt: "private base prompt", profile: "review" as const, command: "private", skillPins: ["pdf"] },
    { name: "A", env: { KEY: "private" }, promptFile: "/private", allow: ["*"], session: "private" },
  ];
  const team = teamFromSetup({
    seats: ["A", "B"], roles: { absent: "researcher" }, personas: { B: "Check assumptions.\nBe specific.", absent: "private" },
    profile: "discussion", skillPins: { A: ["topic:design"], B: [], absent: ["private"] }, cap: "off", wake: "addressed",
    mode: "parallel", shareMcp: ["private"], deskLinks: ["private"], human: "private", moderator: "private",
  }, roster);
  expect(team).toEqual({
    seats: ["A", "B"], roles: { A: "none", B: "critic" }, personas: { B: "Check assumptions.\nBe specific." },
    profiles: { A: "discussion", B: "review" }, skillPins: { A: ["topic:design"], B: [] },
    cap: "off", wake: "addressed", mode: "parallel",
  });
  const extra = { ...team, command: "private", policy: { allow: ["*"] }, sessions: { A: "private" } };
  saveTeam("Review-1", extra, false, env);
  expect(loadTeam("Review-1", env)).toEqual(team);
  const path = join(env.ROOM_CONFIG_DIR, "teams", "Review-1.toml");
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(readFileSync(path, "utf8")).not.toMatch(/private|policy|sessions|command/);
});

it("clears stale member choices and leaves the host's other preferences available", () => {
  const source = { personas: { a: "old", b: "keep" }, roles: { a: "critic" }, skillPins: { a: ["pdf"] }, shareSkills: false };
  const team = teamFromSetup({ seats: ["a"] });
  const loaded = applyTeam(source, team);
  expect(loaded).toMatchObject({ personas: { b: "keep" }, roles: { a: "none" }, skillPins: { a: [] }, shareSkills: false });
  expect(loaded.personas).not.toHaveProperty("a");
  expect(source.personas.a).toBe("old");
  expect(teamFromSetup(loaded)).toEqual(team);
});

it("handles legacy state, role resets, removed seats and temporary changes without copying session IDs", () => {
  const state = {
    sessions: { a: "sensitive" }, roles: { a: "critic" }, cap: 0, auto: true, landCheck: "private",
  } as RoomState;
  expect(teamFromState(state)).toEqual({ seats: ["a"], roles: { a: "critic" }, personas: {},
    profiles: { a: "coding" }, skillPins: { a: [] }, cap: 0, wake: "all", mode: "sequential" });
  const team = teamFromState({ ...state, seats: ["a"], roles: { a: null }, cap: null,
    startup: { a: { role: "researcher", persona: "Keep me" }, old: { persona: "private" } },
    profiles: { old: "review" }, skillPins: { old: ["private"] } });
  expect(team).toMatchObject({ roles: { a: "none" }, cap: "off", personas: { a: "Keep me" } });
  expect(JSON.stringify(team)).not.toMatch(/sensitive|old|private/);
});

it("protects named teams from accidental overwrites, unsafe names and malformed edits", () => {
  const env = temp();
  const team = teamFromSetup({ seats: ["A"] });
  expect(listTeams(env)).toEqual([]);
  for (const name of ["", "../other", "/tmp/x", "a/b", "..", "a\\b", "-option", "a".repeat(65)])
    expect(() => saveTeam(name, team, false, env)).toThrow(/team name/);
  expect(() => teamFromSetup({ seats: [] })).toThrow(/native seat/);
  expect(() => teamFromSetup({ seats: ["a", "A"] })).toThrow(/duplicate/);
  expect(() => teamFromSetup({ seats: ["A"] }, [])).toThrow(/unavailable/);
  expect(() => teamFromSetup({ seats: ["A"], skillPins: { A: ["../secret"] } })).toThrow(/skill/);
  expect(() => teamFromSetup({ seats: ["A"], roles: { A: "invalid" } })).toThrow(/role/);
  saveTeam("a", team, false, env);
  saveTeam("b", team, false, env);
  expect(() => saveTeam("a", { ...team, cap: 1 }, false, env)).toThrow(/already exists/);
  expect(loadTeam("a", env)).toEqual(team);
  saveTeam("a", { ...team, cap: 1 }, true, env);
  expect(loadTeam("a", env).cap).toBe(1);
  expect(listTeams(env)).toEqual(["a", "b"]);
  writeFileSync(join(env.ROOM_CONFIG_DIR, "teams", "b.toml"), 'seats = ["A"]\nwake = "all"\nmode = "parallel"\ncap = -1\n');
  expect(() => loadTeam("b", env)).toThrow(/cap/);
  removeTeam("b", env);
  expect(listTeams(env)).toEqual(["a"]);
  expect(() => loadTeam("b", env)).toThrow(/No team/);
});
