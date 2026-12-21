/**
 * Runs a room in the TUI: room events into the store, the human's lines
 * into the room, one at a time in the order typed (the input stays open
 * while seats work). Ctrl+C cancels the running round; a second one quits.
 */
import { parsePost } from "@kaiser-factorial/room-protocol";
import { render } from "ink";
import { runCommand, splitLeadingCommand } from "../../commands.js";
import type { HumanChoice } from "../../permissions.js";
import type { Room, RoomUI } from "../../room.js";
import type { PermissionRequestView, SeatEvent } from "../../seat/types.js";
import { seatColour } from "../colours.js";
import { onHumanPost, pickerMembers } from "../delivery.js";
import { HELP } from "../repl.js";
import { App, Interrupts } from "./app.js";
import type { ThoughtMode, TuiStore } from "./store.js";

export class TuiUI implements RoomUI {
  constructor(private readonly store: TuiStore) {}
  seatEvent(seat: string, ev: SeatEvent): void {
    this.store.seatEvent(seat, ev);
  }
  sideEvent(seat: string, ev: SeatEvent): void {
    this.store.seatEvent(seat, ev);
  }
  backgroundEvent(seat: string, ev: SeatEvent): void {
    this.store.seatEvent(seat, ev, true);
  }
  askHuman(req: PermissionRequestView): Promise<HumanChoice> {
    return this.store.ask(req);
  }
  /** A limit tripped and the moderator is you: asked in the question bar, a to let it through, d to hold. */
  async askLimit(question: string): Promise<boolean> {
    const choice = await this.store.ask({ seat: "room", sessionId: "", toolCallId: "", title: question, kind: "limit", options: [] });
    return choice === "allow" || choice === "allow_always";
  }
  posted(seat: string, text: string): void {
    this.store.posted(seat, text);
  }
  status(line: string): void {
    this.store.status(line);
  }
  pass(seat: string): void {
    this.store.pass(seat);
  }
}

/** Run until the human quits. `ready` is the room starting its seats; input waits for it. */
export async function runTui(room: Room, store: TuiStore, ready: Promise<void>): Promise<void> {
  const human = room.opts.human;
  let chain: Promise<unknown> = ready.catch((err) => store.status(`could not start: ${(err as Error).message}`));
  let lastInterrupt = 0;

  const handle = async (raw: string): Promise<void> => {
    const text = raw.trim();
    const [cmd, arg] = text.split(/\s+/);
    const prefixed = splitLeadingCommand(text);
    const sendPrefixedMessage = () => {
      if (!prefixed.message) return;
      store.human(human, prefixed.message);
      void room.say(prefixed.message).catch((err) => store.status(`error: ${(err as Error).message}`));
    };
    if (text === "" || text === "/next") {
      void room.continueRound().catch((err) => store.status(`error: ${(err as Error).message}`));
    } else if (cmd === "/next") {
      store.status("usage: /next (send a message without /next)");
    } else if (cmd === "/quit" || cmd === "/q") {
      app.unmount();
    } else if (cmd === "/help") {
      store.info(HELP.split("\n"));
      sendPrefixedMessage();
    } else if (cmd === "/re") {
      const { text: message, re } = parsePost(text);
      if (re === undefined) {
        store.status("usage: /re <id> <message>  — reply to entry #id");
      } else {
        // The echo is done in onSubmit for /re so it has the re metadata.
        void room.say(message, re).catch((err) => store.status(`error: ${(err as Error).message}`));
      }
    } else if (cmd === "/thoughts") {
      const modes: Record<string, ThoughtMode> = { on: "full", full: "full", brief: "brief", off: "off" };
      store.thoughts = modes[arg ?? ""] ?? (store.thoughts === "brief" ? "full" : "brief");
      store.status(`thinking: ${{ brief: "one short line per stretch", full: "in full", off: "hidden" }[store.thoughts]}`);
    } else if (cmd === "/verbose") {
      store.tools.detail = arg === "off" ? "compact" : arg === "on" ? "full" : store.tools.detail === "full" ? "compact" : "full";
      store.status(`tool calls: ${store.tools.detail === "full" ? "in full as they stream" : "one line each; /show <n> for one in full"}`);
    } else if (cmd === "/show") {
      store.show(arg);
    } else if (text.startsWith("/")) {
      const lines: Array<{ text: string; dim?: boolean }> = [];
      await runCommand(room, prefixed.command, (text, style) => lines.push({ text, dim: style?.dim }));
      store.info(lines);
      sendPrefixedMessage();
    } else {
      // Seats answer while the input stays open: a message never waits for the last one's replies.
      void room.say(text).catch((err) => store.status(`error: ${(err as Error).message}`));
    }
  };

  const onSubmit = (text: string) => {
    const trimmed = text.trim();
    if (trimmed && !trimmed.startsWith("/")) {
      // Plain message: echo immediately.
      store.human(human, trimmed);
    } else if (trimmed.startsWith("/re ")) {
      // /re N message: echo with reply annotation so the transcript shows ↳ #N.
      const { text: message, re } = parsePost(trimmed);
      if (re !== undefined) store.human(human, message, re);
    }
    chain = chain.then(() => handle(text)).catch((err) => store.status(`error: ${(err as Error).message}`));
  };

  const onInterrupt = () => {
    const now = Date.now();
    if (room.roundRunning && now - lastInterrupt > 1500) {
      lastInterrupt = now;
      store.status("cancelling the round (Ctrl+C again to quit)");
      void room.cancel();
      return;
    }
    app.unmount();
  };

  const app = render(
    <>
      <Interrupts onInterrupt={onInterrupt} />
      <App
        store={store}
        human={human}
        room={`room ${room.opts.name}`}
        roster={() => pickerMembers(room.pickerRoster(), room.opts.seats)}
        watchPosts={show => onHumanPost(room.transcript, show)}
        seats={() => [
          ...room.opts.seats.map((s) => ({
            name: s.name,
            colour: seatColour(s),
            benched: room.benched.has(s.name),
            background: room.background.has(s.name),
          })),
          ...(room.joinedNames ?? []).map(name => ({ name, joined: true, benched: false, background: false })),
        ]}
        flags={() =>
          [
            room.queued.length ? `next: ${room.queued.join(" → ")}` : "",
            room.mode === "parallel" ? "parallel" : "",
            room.auto ? "auto" : "",
            store.tools.detail === "full" ? "verbose" : "",
          ].filter(Boolean)
        }
        onSubmit={onSubmit}
        skills={() => room.skillLibrary.active}
      />
    </>,
    { exitOnCtrlC: false },
  );
  await app.waitUntilExit();
}
