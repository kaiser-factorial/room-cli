import { wakeOutcomes, type WakeEvent, type WakeOutcome } from "@kaiser-factorial/room-protocol";
import type { JoinServer } from "./join.js";

/** The normal participant renderer strips RS from all display text. Only
 * this relay writes RS-prefixed control records to the authenticated pipe.
 * A fresh nonce separates successive connections, even to the same seat. */
export class CompanionRelay {
  private pending?: { id: number; finish: (outcome: WakeOutcome) => void };
  private nonce?: string;

  constructor(private readonly write: (line: string) => void) {}

  private send(fields: Record<string, unknown>) {
    this.write("\x1e" + JSON.stringify({ v: 1, nonce: this.nonce, ...fields }) + "\n");
  }

  async attach(session: JoinServer, line: string): Promise<void> {
    const match = /^\/companion-v1 ([a-f0-9]{32}) ([\w.-]+) ([\w.-]+) ([\w.,-]+)$/.exec(line);
    if (this.nonce || !match) throw new Error("Invalid companion handshake");
    const [, nonce, room, name, senders] = match;
    if (session.membership?.room !== room || session.membership.name !== name)
      throw new Error("Unexpected room or alias. End the old connection and confirm the intended seat.");
    if (process.env.ROOM_WAKE_FROM && process.env.ROOM_WAKE_FROM !== senders)
      throw new Error("Companion sender selection differs from the Mac's ROOM_WAKE_FROM restriction");
    this.nonce = nonce;
    await session.attachCompanion({
      registration: { version: 1, adapter: "codex-ssh", from: senders.split(",") },
      adapter: { name: "codex-ssh", deliver: (event, signal) => this.deliver(event, signal) },
    });
    this.send({ kind: "ready", room, name, senders });
  }

  private deliver(event: WakeEvent, signal: AbortSignal): Promise<WakeOutcome> {
    if (signal.aborted || this.pending) return Promise.resolve("uncertain");
    return new Promise(resolve => {
      const finish = (outcome: WakeOutcome) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        this.pending = undefined;
        resolve(outcome);
      };
      const abort = () => finish("uncertain");
      const timer = setTimeout(abort, 22_000);
      signal.addEventListener("abort", abort, { once: true });
      this.pending = { id: event.id, finish };
      this.send({ kind: "wake", id: event.id, reason: event.reason });
    });
  }

  receive(line: string): void {
    const parts = line.split(" ");
    const outcome = wakeOutcomes.find(x => parts[3] === x && x !== "emitted");
    if (this.pending && outcome && parts.length === 4 && parts[0] === "/receipt-v1" &&
        parts[1] === this.nonce && parts[2] === String(this.pending.id)) this.pending.finish(outcome);
  }
}
