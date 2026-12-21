import type { RosterEntry } from "../coordination/model.js";
import type { InputMember } from "../ui/completion.js";
import { pickerMembers } from "../ui/delivery.js";
import { callHub } from "./client.js";

/** A read-only roster, never an inbox read or implicit seat takeover. */
export async function remoteRoster(hub: { port: number; key: string }, self: string, token: string): Promise<InputMember[]> {
  const result = await callHub<{ human: string; members: RosterEntry[] }>(hub, "who", { token, picker: true, offline: true }, 1500);
  return [
    { name: result.human, human: true },
    ...pickerMembers(result.members.filter(m => m.name.toLowerCase() !== self.toLowerCase())),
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
