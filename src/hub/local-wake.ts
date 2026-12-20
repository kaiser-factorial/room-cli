/** The operator supplies the destination independently of the participant.
 * No command input, inbox reads, post text, or automatic seat takeovers. */
import { acquireProcessClaim } from "../process-lock.js";
import { callHub, membersDir, memberships } from "./client.js";
import { codexQueue } from "./codex-queue.js";
import type { RosterEntry } from "../coordination/model.js";
import { readHubFile } from "./hub.js";
import { watchWakes } from "./wake-adapters.js";

export async function runLocalWake(room: string, options: { as: string; chatId: string },
  env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const adapter = codexQueue(options.chatId, "cli", env);
  const hub = readHubFile(room, env);
  if (!hub) throw new Error("No local host for this room.");
  const matching = () => memberships(env, false).filter(m =>
    m.room === room && m.key === hub.key && m.port === hub.port && m.name === options.as &&
    m.externalWake === true && m.connection?.transport === "cli" && m.connection.chatId === options.chatId);
  const matches = matching();
  if (matches.length !== 1) throw new Error("Expected one matching --wake external participant. Check the room, name, chat ID and ROOM_MEMBERS_DIR.");
  const [me] = matches;
  const stillPaired = () => {
    const current = readHubFile(room, env);
    return current?.key === me.key && current.port === me.port && matching().some(m => m.token === me.token);
  };
  const release = acquireProcessClaim(membersDir(env), "wake-" + me.pid);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await adapter.check?.();
    const { members } = await callHub<{ members: RosterEntry[] }>(hub, "who");
    const target = members.find(m => m.name === me.name);
    if (target?.wake?.adapter !== "codex-local" || target.wake.state === "listening")
      throw new Error("No available external wake registration for this participant.");
    console.log(`Local Codex listener for ${me.name} in ${room}. Check /who for listening. Ctrl+C stops this listener.`);
    await watchWakes(me, {
      name: "codex-local",
      async deliver(event, signal) {
        if (!stillPaired()) return "failed";
        const outcome = await adapter.deliver(event, signal);
        const hint = outcome === "resume-warning" ? " · Codex reported a warning. Check /who for a read or reply before retrying." : "";
        console.log(`Room #${event.id} · ${outcome}${hint}`);
        return outcome;
      },
    }, controller.signal, async () => {
      // Never follow a different host, token or process without fresh pairing.
      if (!stillPaired()) stop();
    }, stillPaired);
    console.log("Local wake listener stopped. Pair again after reconnecting the participant.");
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    release();
  }
}
