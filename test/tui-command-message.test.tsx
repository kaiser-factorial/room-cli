import { describe, expect, it, vi } from "vitest";
import type { Room } from "../src/room.js";
import { TuiStore } from "../src/ui/tui/store.js";

const capture = vi.hoisted(() => ({ submit: undefined as undefined | ((text: string) => void) }));
vi.mock("ink", async (importOriginal) => ({
  ...await importOriginal<typeof import("ink")>(),
  render: (tree: { props: { children: Array<{ props: { onSubmit?: (text: string) => void } }> } }) => {
    capture.submit = tree.props.children.find((child) => child.props.onSubmit)?.props.onSubmit;
    return { waitUntilExit: async () => {}, unmount() {} };
  },
}));

import { runTui } from "../src/ui/tui/run.js";

describe("TUI command and message dispatch", () => {
  it("applies /parallel and posts its trailing text exactly once", async () => {
    const say = vi.fn(async () => {});
    const room = {
      opts: { human: "Corina", name: "r", seats: [] },
      mode: "sequential",
      queued: [],
      say,
      setRoomMode(mode: string) { this.mode = mode; },
    } as unknown as Room;
    const store = new TuiStore();
    await runTui(room, store, Promise.resolve());
    capture.submit?.("/parallel hello room");
    await vi.waitFor(() => expect(say).toHaveBeenCalledWith("hello room"));
    expect(say).toHaveBeenCalledTimes(1);
    expect(room.mode).toBe("parallel");
    expect(store.finished.filter((block) => block.kind === "human")).toHaveLength(1);
    expect(store.finished.find((block) => block.kind === "human")?.parts[0]).toMatchObject({ text: "hello room" });
  });
});
