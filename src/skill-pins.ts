import { resolveTopicSkill, topicOf, validTopic } from "./skill-tree.js";
import { nameMatches, type Skill } from "./skills.js";

export const MAX_SKILL_PINS = 5;
export type SkillPins = Record<string, string[]>;

/** Startup hints are selectors, never free text, file paths or skill bodies. */
export function validSkillPin(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.startsWith("topic:")) return validTopic(value.slice(6));
  const slash = value.lastIndexOf("/");
  return (slash < 0 || validTopic(value.slice(0, slash))) && /^[\p{L}\p{N}_][\p{L}\p{N}_.+-]{0,79}$/u.test(value.slice(slash + 1));
}

export function defaultSkillPins(seat: { name: string; skillPins?: string[] }, settings: { skillPins?: SkillPins }): string[] {
  const pins = settings.skillPins;
  return pins && Object.hasOwn(pins, seat.name) ? pins[seat.name] : seat.skillPins ?? [];
}

/** Preserve an exact ID for same-name variants. Unique names follow updates. */
export function skillPinFor(skill: Skill, all: Skill[]): string | undefined {
  if (validSkillPin(skill.name) && !all.some(s => s !== skill && (s.id === skill.name || nameMatches(s, skill.name))))
    return skill.name;
  return validSkillPin(skill.id) ? skill.id : undefined;
}

export function resolveSkillPins(all: Skill[], pins: string[]) {
  const topics: string[] = [];
  const skills = new Map<string, string>();
  const labels = new Map<string, string>();
  const missing: string[] = [];
  for (const pin of pins) {
    if (pin.startsWith("topic:")) {
      const path = pin.slice(6);
      if (all.some(s => topicOf(s) === path || topicOf(s).startsWith(path + "/"))) topics.push(path);
      else missing.push(pin);
    } else {
      try {
        const s = resolveTopicSkill(all, pin);
        const id = s.id ?? s.name;
        skills.set(id, pin);
        labels.set(id, pin === s.id && validSkillPin(s.name) ? `${pin} (${s.name})` : pin);
      } catch {
        // The catalog may change across workspaces. Never guess the origin.
        missing.push(pin);
      }
    }
  }
  const hints = [
    ...topics.map(path => `Pinned topic (path) · ${path}`),
    ...[...labels.values()].map(name => `Pinned skill (name) · ${name}`),
  ];
  return { topics, skills, missing, hints };
}
