import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { configObject, originsOf, type Skill } from "../skills.js";
import type { SeatConfig } from "./types.js";

/**
 * codex-acp merges CODEX_CONFIG into the session. Hide duplicate registrations
 * only for skills reachable through Room. A skills.config array replaces
 * earlier arrays, so carry forward existing exclusions. Never copy the rest
 * of a project's config into the environment, or enable a skill here.
 */
export function codexCatalogSeat(seat: SeatConfig, skills: Skill[], cwd: string): SeatConfig {
  if (!seat.profile || seat.profile === "coding" || seat.adapter !== "acp" || seat.command !== "codex-acp") return seat;
  const paths = new Set(skills.flatMap(originsOf)
    .filter(o => (o.harness === "codex" || o.harness === "shared") && basename(o.file) === "SKILL.md")
    .map(o => resolve(o.file)));
  if (!paths.size) return seat;

  const raw = seat.env?.CODEX_CONFIG ?? process.env.CODEX_CONFIG;
  let config;
  try { config = raw ? JSON.parse(raw) : {}; } catch { return seat; } // adapter reports malformed config
  if (!config || typeof config !== "object" || Array.isArray(config)
    || Object.keys(config).some(k => k === "skills" || k.startsWith("skills."))) return seat;

  const home = seat.env?.CODEX_HOME ?? process.env.CODEX_HOME ?? join(seat.env?.HOME ?? homedir(), ".codex");
  for (const file of [join(home, "config.toml"), join(cwd, ".codex/config.toml")]) {
    const entries = configObject(file).skills?.config ?? [];
    if (!Array.isArray(entries)) return seat;
    for (const entry of entries) {
      if (entry?.enabled !== false) continue;
      if (typeof entry.path !== "string") return seat;
      paths.add(entry.path);
    }
  }
  const disabled = [...paths].map(path => ({ path, enabled: false }));
  const json = JSON.stringify({ ...config, skills: { config: disabled } });
  // Keep room in the process environment for the adapter's other variables.
  if (Buffer.byteLength(json) > 32_000) return seat;
  return { ...seat, env: { ...seat.env, CODEX_CONFIG: json } };
}
