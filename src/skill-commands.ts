import { resolveTopicSkill, skillBranch, validTopic } from "./skill-tree.js";
import type { Room } from "./room.js";
import { filterSkills, originsOf, readSkill, resolveSkill, skillLabel, type Skill, type SkillFilter } from "./skills.js";
export type CommandOutput = (line: string, style?: {
  dim?: boolean;
}) => void;
export function parseSkillArguments(args: string[]): {
  rest: string[];
  filter: SkillFilter;
  source?: string;
  refresh: boolean;
  summary: boolean;
  sources: boolean;
} {
  const rest: string[] = [];
  const filter: SkillFilter = {};
  let source: string | undefined;
  let refresh = false, sources = false, summary = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--summary") {
      summary = true;
      continue;
    }
    if (a === "--refresh") {
      refresh = true;
      continue;
    }
    if (a === "--sources") {
      sources = true;
      continue;
    }
    if (["--harness", "--marketplace", "--source", "--offset", "--path"].includes(a)) {
      const value = args[++i];
      if (!value || value.startsWith("--"))
        throw new Error(`${a} needs a value`);
      if (a === "--source")
        source = value;
      else if (a === "--path") {
        if (!validTopic(value)) throw new Error("--path needs a topic such as engineering/testing");
        filter.path = value;
      }
      else if (a === "--offset") {
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
          throw new Error("--offset needs a nonnegative integer");
        filter.offset = Number(value);
      }
      else if (a === "--harness")
        filter.harness = value;
      else
        filter.marketplace = value;
    }
    else if (a.startsWith("--"))
      throw new Error(`Unknown skill option ${a}`);
    else
      rest.push(a.replace(/^['"]|['"]$/g, ""));
  }
  return { rest, filter, source, refresh, sources, summary };
}
export function printSkills(all: Skill[], matches: Skill[], active: Skill[], out: CommandOutput, offset = 0): void {
  const shown = matches.slice(offset, offset + 20);
  out(`${matches.length} skills${matches.length ? `; showing ${offset + 1}–${Math.min(offset + 20, matches.length)}` : ""}. ✓ = identical instructions available in Room.`);
  for (const s of shown) {
    const aligned = active.some(a => a.digest === s.digest || a === s);
    out(`${aligned ? "✓" : "○"} ${skillLabel(s, all)} — ${s.description.slice(0, 140) || "No description"}`);
    out(`    id: ${s.id ?? s.name}`, { dim: true });
    for (const o of originsOf(s))
      out(`    from ${o.harness}${o.marketplace ? ` / ${o.marketplace}` : ""}${o.plugin ? ` / ${o.plugin}` : ""} · source: ${o.id} · ${o.file}`, { dim: true });
  }
  if (offset + 20 < matches.length)
    out(`More results: repeat with --offset ${offset + 20}`, { dim: true });
}
export async function runSkillCommand(room: Room, cmd: string, args: string[], out: CommandOutput): Promise<void> {
  try {
    const a = parseSkillArguments(args), lib = room.skillLibrary;
    if (a.summary && cmd !== "/skills") throw new Error("--summary is for /skills only");
    if (a.filter.path && cmd !== "/skills") throw new Error("--path is for /skills only");
    if (cmd === "/skill-market") {
      if (a.refresh)
        for (const line of await lib.refresh(a.filter, line => room.opts.ui.status(line)))
          out(line);
      if (a.sources) {
        for (const m of lib.sources().filter(m => (!a.filter.harness || m.harness === a.filter.harness) && (!a.filter.marketplace || m.name === a.filter.marketplace))) {
          out(m.id);
          out(`    ${m.url ?? "local"} · ${m.path ?? "not cached; use --refresh"}`, { dim: true });
        }
        return;
      }
      if (a.rest[0] === "fetch" || (a.rest[0] === "add" && a.rest[1]?.startsWith("package-"))) {
        if (a.rest.length !== 2)
          throw new Error("Usage: /skill-market fetch <package-id>");
        const found = await lib.fetchPackage(a.rest[1], line => room.opts.ui.status(line));
        if (a.rest[0] === "add" && found.length === 1) {
          const added = lib.add(found[0].id!);
          out(`✓ ${skillLabel(added, lib.active)} added to Room.`);
        }
        else {
          printSkills(lib.market(), found, lib.active, out);
          out(found.length ? "Choose a skill with /skill-market add <id>." : "This package contains no discoverable skills or commands.", { dim: true });
        }
        return;
      }
      if (a.rest[0] === "add") {
        if (a.rest.length !== 2)
          throw new Error("Usage: /skill-market add <name|id> [--source <source>] [--harness <harness>] [--marketplace <market>]");
        const match = resolveSkill(lib.market(a.filter), a.rest[1], a.source ?? a.filter.harness);
        const source = a.source ?? originsOf(match).find(o => (!a.filter.harness || o.harness === a.filter.harness) && (!a.filter.marketplace || o.marketplace === a.filter.marketplace))?.id;
        const existed = lib.active.some(s => s.digest === match.digest);
        const added = lib.add(match.id ?? match.name, source);
        out(`✓ ${skillLabel(added, lib.active)} ${existed ? "already matches Room; source recorded without another copy" : "added to Room"}.`);
        return;
      }
      const all = lib.market();
      const matches = filterSkills(all, { ...a.filter, query: a.rest.join(" ") });
      printSkills(all, matches, lib.active, out, a.filter.offset);
      const packages = lib.packages({ ...a.filter, query: a.rest.join(" ") });
      if (packages.length) {
        out(`${packages.length} remote packages match (skill files are downloaded on request):`);
        for (const p of packages.slice(a.filter.offset ?? 0, (a.filter.offset ?? 0) + 20)) {
          out(`○ ${p.name} · package — ${p.description.slice(0, 140)}`);
          out(`    from ${p.harness} / ${p.marketplace} · ${p.id} · ${p.url}`, { dim: true });
        }
        out("/skill-market fetch <package-id> previews its available skills; add <package-id> also imports when it contains just one.", { dim: true });
      }
      out("/skill-market add <name|id> [--source <source>] · --harness <name> · --marketplace <name> · --sources · --refresh", { dim: true });
    }
    else if (cmd === "/skill-import") {
      const harness = a.rest[0] ?? a.filter.harness;
      if (!harness) {
        const hs = [...new Set(lib.nativeSkills().flatMap(s => originsOf(s).map(o => o.harness)))].sort();
        for (const h of hs)
          out(`${lib.aligned(h) ? "✓" : "○"} ${h} · ${lib.active.filter(s => originsOf(s).some(o => o.harness === h)).length} skills in Room`);
        out("/skill-import <harness> refreshes its currently active skills. ✓ = native instructions match Room.", { dim: true });
      }
      else {
        const imported = await lib.importNative(harness);
        out(`✓ Imported ${imported.length} active skills from ${harness}; identical instructions merged.`);
        printSkills(lib.active, filterSkills(imported, { query: a.rest.slice(1).join(" ") }), lib.active, out, a.filter.offset);
      }
    }
    else if (cmd === "/skill") {
      if (a.rest.length !== 1)
        throw new Error("Usage: /skill <name|id> [--source <source>]");
      const s = resolveTopicSkill(lib.active, a.rest[0], a.source ?? a.filter.harness);
      for (const line of readSkill(s).split("\n"))
        out(line);
    }
    else {
      const { rows, count, summary } = skillBranch(lib.active, { ...a.filter, query: a.rest.join(" ") }, { overview: a.summary });
      const offset = a.filter.offset ?? 0;
      out(`${count} active skill${count === 1 ? "" : "s"} · ${a.filter.path ?? "all topics"}`);
      if (summary) out(summary);
      for (const row of rows.slice(offset, offset + 8)) {
        if ("path" in row) out(`/skills --path ${row.path} (${row.count}) · ${row.summary}`);
        else out(`${skillLabel(row.skill, lib.active)} · ${row.skill.description.slice(0, 100)} · /skill ${row.skill.id ?? row.skill.name}`);
      }
      if (offset + 8 < rows.length) out(`More results · repeat with --offset ${offset + 8}`);
    }
    for (const warning of lib.warnings)
      out(warning, { dim: true });
  }
  catch (e) {
    out((e as Error).message);
  }
}
