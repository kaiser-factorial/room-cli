/** A team is an ordered native lineup. Only these choices travel between
 * projects. Commands, access, sessions and roster prompts stay local. */
import { linkSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { parse, stringify } from "smol-toml";
import { ConfigError, readProfiles, readSkillPins, validateSeatName } from "./config.js";
import { resolveManagedRoom } from "./managed-store.js";
import { roleList } from "./preamble.js";
import { defaultProfile, type StartupProfile } from "./profiles.js";
import { MAX_HANDOFFS, type RoomMode, type RoomState } from "./room.js";
import type { SeatConfig } from "./seat/types.js";
import { configDir, type Settings } from "./settings.js";
import { defaultSkillPins, type SkillPins } from "./skill-pins.js";
import type { WakeMode } from "./coordination/wake.js";

export interface Team {
  seats: string[];
  roles: Record<string, string>;
  personas: Record<string, string>;
  profiles: Record<string, StartupProfile>;
  skillPins: SkillPins;
  wake: WakeMode;
  cap: number | "off";
  mode: RoomMode;
}

/** Replace all choices for members, including an absent persona. Keep the
 * host's other preferences available when editing or saving new defaults. */
export function applyTeam(settings: Settings, team: Team): Settings {
  const personas = { ...settings.personas };
  for (const name of team.seats) delete personas[name];
  return {
    ...settings, ...team,
    personas: { ...personas, ...team.personas },
    roles: { ...settings.roles, ...team.roles },
    profiles: { ...settings.profiles, ...team.profiles },
    skillPins: { ...settings.skillPins, ...team.skillPins },
  };
}

const validName = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
function teamPath(name: string, env: NodeJS.ProcessEnv) {
  if (!validName.test(name)) throw new ConfigError("Use a team name of 1–64 letters, digits, - or _, starting with a letter or digit.");
  return join(configDir(env), "teams", name + ".toml");
}

function checkedTeam(doc: Record<string, unknown>, source: string): Team {
  const { seats, wake, cap, mode } = doc;
  if (!Array.isArray(seats) || !seats.length || !seats.every(s => typeof s === "string"))
    throw new ConfigError(`${source}: choose at least one native seat`);
  if (new Set(seats.map(s => s.toLowerCase())).size !== seats.length)
    throw new ConfigError(`${source}: duplicate seat names`);
  for (const name of seats) validateSeatName(name, source);
  if (wake !== "all" && wake !== "last" && wake !== "addressed") throw new ConfigError(`${source}: invalid wake policy`);
  if (mode !== "parallel" && mode !== "sequential") throw new ConfigError(`${source}: invalid turn order`);
  if (cap !== "off" && !(typeof cap === "number" && Number.isSafeInteger(cap) && cap >= 0))
    throw new ConfigError(`${source}: cap must be a non-negative integer or "off"`);
  const table = (key: string) => {
    const value = doc[key] ?? {};
    if (typeof value !== "object" || Array.isArray(value) || !Object.entries(value).every(([n, v]) => seats.includes(n) && typeof v === "string"))
      throw new ConfigError(`${source}: invalid ${key} table`);
    return value as Record<string, string>;
  };
  const roles = table("roles");
  const personas = table("personas");
  const profiles = readProfiles(doc, source).profiles ?? {};
  const skillPins = readSkillPins(doc.skillPins, source) ?? {};
  const presets = new Set(["none", ...roleList().map(r => r.id)]);
  for (const name of seats) {
    if (!Object.hasOwn(roles, name) || !presets.has(roles[name])) throw new ConfigError(`${source}: missing or invalid role for ${name}`);
    if (!Object.hasOwn(profiles, name) || !Object.hasOwn(skillPins, name))
      throw new ConfigError(`${source}: missing profile or skill pins for ${name}`);
  }
  if ([...Object.keys(profiles), ...Object.keys(skillPins)].some(n => !seats.includes(n)))
    throw new ConfigError(`${source}: profiles and pins must belong to team seats`);
  return { seats, roles, personas, profiles, skillPins, wake, cap, mode };
}

/** Resolve roster defaults now, including explicit empty pins and no role.
 * Never serialize a Settings or SeatConfig object wholesale. */
export function teamFromSetup(setup: Settings, roster?: Pick<SeatConfig, "name" | "profile" | "role" | "skillPins">[]): Team {
  const names = setup.seats ?? [];
  const byName = new Map(roster?.map(s => [s.name, s]));
  const seats = names.map(name => {
    const seat = roster ? byName.get(name) : { name };
    if (!seat) throw new ConfigError(`Seat "${name}" is unavailable in this roster.`);
    return seat;
  });
  return checkedTeam({
    seats: names,
    roles: Object.fromEntries(seats.map(s => [s.name, setup.roles?.[s.name] ?? s.role ?? "none"])),
    personas: Object.fromEntries(Object.entries(setup.personas ?? {}).filter(([n]) => names.includes(n))),
    profiles: Object.fromEntries(seats.map(s => [s.name, defaultProfile(s, setup)])),
    skillPins: Object.fromEntries(seats.map(s => [s.name, defaultSkillPins(s, setup)])),
    wake: setup.wake ?? "all",
    cap: setup.cap ?? MAX_HANDOFFS,
    mode: setup.mode ?? "sequential",
  }, "Team");
}

/** Live and offline capture read the same state. Old rooms may have only
 * session keys. Never infer preferences from an unrelated last-room file. */
export function teamFromState(state: RoomState): Team {
  const seats = state.seats ?? Object.keys(state.sessions ?? {});
  const roles = Object.fromEntries(seats.map(n => [n, Object.hasOwn(state.roles ?? {}, n)
    ? state.roles![n] ?? "none" : state.startup?.[n]?.role ?? "none"]));
  return teamFromSetup({
    seats, roles, profiles: state.profiles, skillPins: state.skillPins,
    personas: Object.fromEntries(seats.filter(n => state.startup?.[n]?.persona).map(n => [n, state.startup![n].persona!])),
    wake: state.wake, cap: state.cap === null ? "off" : state.cap, mode: state.mode,
  });
}

export function teamFromRoom(ref: string, env = process.env): { team: Team; warning?: string } {
  let record;
  try { record = resolveManagedRoom(ref, env); }
  catch (err) { throw new ConfigError((err as Error).message); }
  if (!record) throw new ConfigError(`No managed room "${ref}". Use its ID from Past rooms.`);
  const episode = record.episodes.find(e => e.id === record.activeEpisodeId) ?? record.episodes.at(-1);
  if (!episode) throw new ConfigError("This room has no native setup. Joined chats reconnect separately.");
  let state: RoomState;
  try { state = JSON.parse(readFileSync(join(episode.stateDir, "state.json"), "utf8")); }
  catch { throw new ConfigError(`Could not read a native setup for room ${record.id}.`); }
  return { team: teamFromState(state), warning: state.startup ? undefined :
    "Older room. Missing startup roles and personas are left blank. Missing profiles use coding and missing pins stay empty." };
}

export function listTeams(env = process.env): string[] {
  try {
    return readdirSync(join(configDir(env), "teams"), { withFileTypes: true })
      .filter(f => f.isFile() && f.name.endsWith(".toml")).map(f => f.name.slice(0, -5)).filter(n => validName.test(n)).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

export function loadTeam(name: string, env = process.env): Team {
  const path = teamPath(name, env);
  let doc;
  try { doc = parse(readFileSync(path, "utf8")); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new ConfigError(`No team "${name}". Run room team list.`);
    throw new ConfigError(`Cannot read team "${name}". Check ${path}.`);
  }
  return checkedTeam(doc, `Team ${name}`);
}

export function saveTeam(name: string, team: Team, replace = false, env = process.env): void {
  const path = teamPath(name, env);
  const body = stringify(checkedTeam({ ...team }, "Team")) + "\n";
  const dir = join(configDir(env), "teams");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Publish complete files only. A simultaneous save must not clobber a team.
  const tmp = join(dir, `.${randomUUID()}.tmp`);
  writeFileSync(tmp, body, { mode: 0o600, flag: "wx" });
  let moved = false;
  try {
    if (replace) { renameSync(tmp, path); moved = true; }
    else linkSync(tmp, path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new ConfigError(`Team "${name}" already exists. Choose another name or use --replace.`);
    throw err;
  } finally {
    if (!moved) unlinkSync(tmp);
  }
}

export function removeTeam(name: string, env = process.env): void {
  const path = teamPath(name, env);
  try { unlinkSync(path); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new ConfigError(`No team "${name}".`);
    throw err;
  }
}
