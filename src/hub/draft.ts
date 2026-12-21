import type { RosterEntry } from "../coordination/model.js";
import type { InputMember } from "../ui/completion.js";
import { callHub } from "./client.js";

/** A read-only roster, never an inbox read or implicit seat takeover. */
export async function remoteRoster(hub: { port: number; key: string }, self: string): Promise<InputMember[]> {
  const result = await callHub<{ human: string; members: RosterEntry[] }>(hub, "who", {}, 1500);
  return [
    { name: result.human, human: true },
    ...result.members.filter(m => !m.disconnected && m.name !== self).map(m => ({
      name: m.name, joined: !m.managed, benched: m.managed?.state === "benched",
    })),
  ];
}

/** Leave presence notices compact and group consecutive posts by author. */
export function speakerGaps() {
  let last: string | undefined;
  return (speaker: string) => {
    if (speaker === "room") return "";
    const gap = last && last !== speaker ? "\n" : "";
    last = speaker;
    return gap;
  };
}
