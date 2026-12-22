/** Native launch presets. Harness permissions and the human's scope still apply. */
export const PROFILES = ["coding", "review", "discussion"] as const;
export type StartupProfile = typeof PROFILES[number];
export interface ProfileSettings {
  profile?: StartupProfile;
  profiles?: Record<string, StartupProfile>;
}

export function defaultProfile(seat: { name: string; profile?: StartupProfile }, settings: ProfileSettings): StartupProfile {
  const bySeat = settings.profiles;
  return (bySeat && Object.hasOwn(bySeat, seat.name) ? bySeat[seat.name] : undefined)
    ?? seat.profile ?? settings.profile ?? "coding";
}

export function offersTool(profile: StartupProfile, tool: string): boolean {
  if (profile !== "coding" && tool === "skill_market") return false;
  return profile !== "discussion" || tool !== "diff";
}
