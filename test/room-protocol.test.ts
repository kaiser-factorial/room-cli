import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { addressedTo, createMessage, readMessage, resolveReply, tagsIn } from "@kaiser-factorial/room-protocol";
import { Hub } from "../src/hub/hub.js";
import { JoinServer } from "../src/hub/join.js";
import { participantCommand } from "../src/hub/participant.js";

describe("room-protocol", () => {
  it("resolves the immediate parent in caller scope and never reuses an unverified quote", () => {
    const parent = { id: 1, from: "Data", text: "Original", at: "t", to: [] };
    const lookup = (id: number) => id === 1 ? parent : undefined;
    const post = { id: 2, from: "Training", text: " OK ", at: "t", re: 1 };
    const msg = createMessage(post, ["Data", "Training", "Eval"], lookup);
    expect(msg).toEqual({ ...post, text: "OK", to: ["Data"] });
    expect(addressedTo(msg, "data")).toBe(true);
    expect(createMessage({ ...post, text: "@Eval thoughts?" }, ["Data", "Eval"], lookup).to).toEqual(["Eval"]);
    expect(createMessage({ ...post, from: "Data" }, ["Data"], lookup).to).toEqual([]);
    expect(() => createMessage({ ...post, re: 33 }, [], lookup)).toThrow("no message #33");
    expect(resolveReply("run-1", () => ({ ...parent, id: "other" }))).toBeUndefined();
    expect(resolveReply(1, lookup)).toEqual({ from: "Data", text: "Original" });
    expect(readMessage({ ...msg, reSnippet: { from: "fake", text: "spoof" } })).toEqual(msg);
    expect(readMessage({ ...msg, to: [false] })).toBeUndefined();
    expect(readMessage({ ...msg, re: "1" })).toBeUndefined();
    expect(tagsIn("mail@data / `@all` @TRAINING", ["Data", "Training"])).toEqual(["Training"]);
    expect(tagsIn("@all", [])).toEqual(["all"]);
  });

  it("parses participant commands without accidentally broadcasting invalid commands", () => {
    expect(participantCommand("/history after 3 25")).toEqual(["history", { after: 3, limit: 25 }]);
    expect(participantCommand("/wait 3")).toEqual(["wait", { seconds: 3 }]);
    expect(participantCommand("/re 22 question")).toEqual(["post", { re: 22, text: "question" }]);
    expect(() => participantCommand("/re 22")).toThrow();
    expect(() => participantCommand("/pin add hello")).toThrow();
    expect(participantCommand("/post /literal")).toEqual(["post", { text: "/literal" }]);
  });

  it("shares a hosted transcript across real piped CLI and MCP sessions, then reloads it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "room-participant-"));
    const env = { ...process.env, ROOM_CONFIG_DIR: dir, NO_COLOR: "1" };
    const hub = new Hub("trial", "owner", env);
    const agent = new JoinServer({ env, harness: () => process.pid });
    await hub.start();
    try {
      const call = async (name: string, args = {}) => {
        const res = await agent.answer({ id: 1, method: "tools/call", params: { name, arguments: args } });
        return (res as { result: { content: { text: string }[]; isError?: boolean } }).result;
      };
      hub.pin("Read this");
      await call("join", { room: "trial", as: "Data" });
      expect((await call("pins")).content[0].text).toContain("Read this");
      expect((await call("post", { text: "ignored", re: "1" })).isError).toBe(true);
      await call("post", { text: "First question" });
      const id = hub.lastId;
      const child = spawn(join(process.cwd(), "node_modules/.bin/tsx"), ["bin/room.ts", "join", "trial", "--as", "Training"],
        { env, stdio: "pipe", timeout: 12000 });
      let output = "";
      child.stdout.on("data", b => { output += b; });
      child.stderr.on("data", b => { output += b; });
      const ended = new Promise(resolve => child.once("close", resolve));
      child.stdin.end(`/rooms\n/who\n/pins\n/re ${id} Next step\n/history after ${id}\n/inbox\n/leave\n`);
      expect(await ended, output).toBe(0);
      expect(output).toContain("Training (you)");
      expect(output).toContain("Read this");
      expect(output).toContain(`↳ #${id} (Data: "First question")`);
      expect(hub.who().map(m => m.name)).toEqual(["Data"]);
      const line = (await call("inbox")).content[0].text;
      expect(line).toContain(`[Training] → Data ↳ #${id} (Data: "First question"): Next step`);
      expect((await call("inbox")).content[0].text).toBe("Nothing new.");
      const answer = hub.messages.find(m => m.text === "Next step")!;
      expect((await call("post", { text: "Thanks", re: answer.id })).isError).toBe(true);
      expect(hub.messages.some(m => m.text === "Thanks")).toBe(false);
      await call("post", { text: "@owner Thanks", re: answer.id });
      await agent.leave();
      await hub.stop();
      const saved = new Hub("trial", "owner", env);
      expect(saved.history().messages.find(m => m.text === "@owner Thanks")?.reSnippet)
        .toEqual({ from: "Training", text: "Next step" });
      expect(saved.messages.some(m => m.text === "ignored")).toBe(false);
    } finally {
      await agent.leave();
      await hub.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);
});
