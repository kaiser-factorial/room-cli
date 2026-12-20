/** Real Room transports with deterministic harness processes. No live chats,
 * credentials, paid inference, user profiles or external wake commands. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { defaultRoster } from "../src/config.js";
import { Room, type RoomUI } from "../src/room.js";
import { RECIPES } from "../src/seat/cli-recipes.js";
import type { SeatConfig } from "../src/seat/types.js";
import { fakeAcpSeat } from "./fixtures/index.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const ui: RoomUI = { seatEvent() {}, askHuman: async () => "deny", status() {} };

it("passes one directed wake around every built-in ACP seat and CLI recipe and back to the original session", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "room-wake-roundtrip-"));
  dirs.push(cwd);
  const acp = defaultRoster().seats.map(s => s.name);
  const cli = Object.keys(RECIPES);
  expect(acp).toEqual(expect.arrayContaining(["claude", "codex", "grok", "hermes", "pool", "laguna", "agy"]));
  expect(cli).toEqual(expect.arrayContaining(["claude", "grok", "agy", "codex"]));
  const names = [...acp, ...cli.map(id => id + "-cli")];
  const next = (name: string) => names[(names.indexOf(name) + 1) % names.length];
  const fixture = join(cwd, "fake-cli.cjs");
  writeFileSync(fixture, `#!/usr/bin/env node
const { NEXT, RECIPE } = process.env;
const args = process.argv.slice(2);
const id = RECIPE + "-test-session";
const text = args.includes(id) ? "resumed " + RECIPE : "@" + NEXT + " please continue";
const send = value => console.log(JSON.stringify(value));
switch (RECIPE) {
  case "claude": send({ result: text, session_id: id }); break;
  case "grok": send({ text, sessionId: id }); break;
  case "agy": send({ response: text, conversation_id: id, status: "SUCCESS" }); break;
  case "codex":
    require("node:fs").writeFileSync(args[args.indexOf("-o") + 1], text);
    send({ type: "thread.started", thread_id: id }); break;
  default: process.exit(2);
}
`, { mode: 0o700 });
  const seats: SeatConfig[] = acp.map(name => fakeAcpSeat(name, ["--handoff", next(name)], join(cwd, name)));
  for (const recipe of cli) {
    const name = recipe + "-cli";
    seats.push({ name, adapter: "cli", command: fixture, cli: recipe, env: { RECIPE: recipe, NEXT: next(name) } });
  }
  const room = await Room.open({ name: "relay", cwd, seats, ui, git: false, human: "operator", wake: "addressed", cap: names.length });
  try {
    await room.start();
    const original = room.state.sessions[names[0]];
    await room.say("background information");
    await room.wakeSeat(names[0]);
    const replies = room.transcript.entries.filter(e => e.kind === "message" && e.from !== "operator");
    expect(replies.map(e => e.from)).toEqual([...names, names[0]]);
    expect(replies.at(-1)?.text).toBe("received");
    expect(room.state.sessions[names[0]]).toBe(original);
    expect(new Set(Object.values(room.state.sessions)).size).toBe(names.length);
    const who = room.who();
    for (const s of seats) {
      const line = who.split("\n").find(l => l.startsWith("- " + s.name + ":"));
      expect(line).toContain("wake " + s.adapter + " ready");
      expect(line).toContain("direct · turn finished");
      expect(who).not.toContain(room.state.sessions[s.name]);
    }
    for (const recipe of cli) {
      await room.wakeSeat(recipe + "-cli");
      expect(room.transcript.entries.at(-1)?.text).toBe("resumed " + recipe);
    }
  } finally { await room.stop(); }
}, 30_000);
