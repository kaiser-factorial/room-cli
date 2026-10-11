import { join } from "node:path";
import { configObject, digest, plain, type SkillFilter } from "./skills.js";
import type { SkillMarket } from "./skill-library.js";
export interface MarketPackage {
  id: string;
  name: string;
  description: string;
  harness: string;
  marketplace: string;
  url: string;
  subpath?: string;
  ref?: string;
  sha?: string;
}
/** Remote plugin metadata remains searchable even before its skill files are downloaded. */
export function marketPackages(markets: SkillMarket[], filter: SkillFilter = {}): MarketPackage[] {
  const result: MarketPackage[] = [];
  const seen = new Set<string>();
  for (const m of markets) {
    if (!m.path || filter.harness && m.harness !== filter.harness || filter.marketplace && m.name !== filter.marketplace)
      continue;
    for (const file of [".claude-plugin/marketplace.json", ".grok-plugin/marketplace.json", ".agents/plugins/marketplace.json"]) {
      const manifest = configObject(join(m.path, file));
      for (const p of manifest.plugins ?? []) {
        const s = p.source;
        const url = s?.source === "github" && s.repo ? `https://github.com/${s.repo}.git` : s?.url;
        if (typeof url !== "string" || typeof p.name !== "string")
          continue;
        const id = `package-${digest(`${m.id}:${p.name}:${url}:${s.sha ?? s.ref ?? ""}`).slice(0, 20)}`;
        if (seen.has(id))
          continue;
        seen.add(id);
        const index = configObject(join(m.path, ".grok-plugin/plugin-index.json"));
        const skills = index.plugins?.[p.name]?.components?.skills ?? [];
        const description = plain(`${p.description ?? ""}${skills.length ? ` · skills: ${skills.map((x: any) => x.name).join(", ")}` : ""}`);
        const words = (filter.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
        if (!words.every(w => `${p.name} ${description}`.toLowerCase().includes(w)))
          continue;
        result.push({ id, name: plain(p.name), description, harness: m.harness, marketplace: m.name, url, subpath: s.path, ref: s.ref, sha: s.sha });
      }
    }
  }
  return result.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}
