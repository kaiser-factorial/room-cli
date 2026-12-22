/**
 * Slash commands that change the room mid-session: room mode, seat modes,
 * and room policy. Shared by the REPL and the ACP server; each supplies
 * where the output lines go.
 */
import { runSkillCommand, type CommandOutput } from "./skill-commands.js";
import { roleList } from "./preamble.js";
import { saveTeam, teamFromState } from "./teams.js";
import type { Room, RoundResult } from "./room.js";
import { coordinationArgs, historyArgs } from "./coordination/commands.js";
import { render } from "./coordination/history.js";

export interface SlashCommand {
  name: string;
  args?: string;
  description: string;
  aliases?: string[];
}

export const COORDINATION_COMMANDS: SlashCommand[] = [
  { name: "/who", description: "Seat activity, delivery cursors, pending posts and last acknowledgements" },
  { name: "/status", description: "Holds, shared work, handoffs and outstanding revisions" },
  { name: "/preview", args: "[seat]", description: "Preview pending entries without advancing cursors" },
  { name: "/history", args: "[before|after ID] [limit]", description: "Read a page of shared history" },
  { name: "/thread", args: "ID [before|after ID] [limit]", description: "Read a post and its replies" },
  { name: "/assign", args: "seat text [--rev REV]", description: "Hand off work with optional --reviewers a,b --files x,y --branch B --replace ID" },
  { name: "/ack", args: "ID [text]", description: "Acknowledge an assignment you own or review" },
  { name: "/result", args: "ID text [--rev REV]", description: "Report a result with optional --ref ID and --evidence REF" },
  { name: "/work", args: "text [--rev REV]", description: "Record what you are working on" },
  { name: "/cancel", args: "ID reason", description: "Withdraw an assignment. Running turns continue." },
  { name: "/hold", args: "text --until condition", description: "Record a shared hold" },
  { name: "/replace", args: "ID text --until condition", description: "Replace a hold or pinned note" },
  { name: "/release", args: "ID reason", description: "Release a hold or pinned note" },
];

/** Shared by help and the TUI's command picker. */
export const ROOM_COMMANDS: SlashCommand[] = [
  { name: "/parallel", description: "All queued seats answer at once" },
  { name: "/sequential", description: "Seats answer in turn" },
  { name: "/seats", description: "Seat profiles, session modes and queued turns" },
  { name: "/team", args: "save <name> [--replace]", description: "Save this native lineup and settings for new rooms" },
  ...COORDINATION_COMMANDS,
  { name: "/role", args: "<seat> [id|none]", description: "Show roles, or give a seat a role (/role alone lists them)" },
  { name: "/pin", args: "[add <text>|list|remove <id>]", aliases: ["/pins"], description: "Keep human notes in the handoff to future sessions" },
  { name: "/cap", args: "[n|+n|off]", description: "Limit seat-to-seat wakes; +n releases held hand-offs" },
  { name: "/mod", args: "[off|you|auto|<model>]", description: "Choose the moderator for room limits" },
  { name: "/wake", args: "[all|last|addressed|pause|resume|@seat]", description: "Choose wake policy, pause or resume delivery, or check in with one seat" },
  { name: "/auto", args: "[on|off]", description: "Auto-approve tool calls except deny and ask rules" },
  { name: "/mode", args: "<seat> [id]", description: "Show or set a seat's session mode" },
  { name: "/unbench", args: "<seat>", description: "Bring back a seat benched after failing" },
  { name: "/sync", description: "Fast-forward your branch to the room's landed work" },
  { name: "/check", args: "[command|off]", description: "Set a check that must pass before work lands" },
  { name: "/mute", args: "<seat>", description: "Skip this seat on untagged messages and @all" },
  { name: "/unmute", args: "<seat>", description: "Include this seat in untagged messages and @all again" },
  { name: "/land", args: "<seat> [--force]", description: "Merge a seat's desk into the room trunk" },
  { name: "/context", description: "Context use reported by each harness" },
  { name: "/compact", args: "<seat> [focus]", description: "Compact a seat's context, keeping the named focus" },
  { name: "/cmd", args: "<seat> [/<command>]", description: "List or run a harness's own commands" },
  { name: "/bg", args: "<seat> <task>", description: "Send a seat to work in the background" },
  { name: "/stop", args: "<seat>", description: "Cancel a seat's background work" },
  { name: "/perm", args: "<seat> [allow|ask|deny <pattern>]", description: "Show a seat's policy or add a rule" },
  { name: "/unperm", args: "<seat> <pattern>", description: "Remove a permission rule" },
  { name: "/skills", args: "[query] [--path topic] [--summary] [--harness name]", description: "Browse topics, preview summaries or search active skills" },
  { name: "/skill", args: "<name|id> [--source source]", description: "Read a skill; select a source when names overlap" },
  { name: "/skill-market", args: "[query|add name] [--harness name]", description: "Search marketplaces; --sources, --marketplace, --refresh" },
  { name: "/skill-import", args: "[harness]", description: "Import active native skills; check alignment with Room" },
];

export const INPUT_COMMANDS: SlashCommand[] = [
  { name: "/help", description: "Show all built-in commands" },
  { name: "/next", description: "Continue with no new message" },
  { name: "/re", args: "<id> <message>", description: "Reply to a specific transcript entry by its id (#N)" },
  { name: "/thoughts", args: "[brief|full|off]", description: "Show thinking as a short line, in full, or hide it" },
  { name: "/show", args: "[n|seat]", description: "Show a tool call in full" },
  { name: "/verbose", args: "[on|off]", description: "Show tool calls in full as they stream" },
  { name: "/quit", aliases: ["/q"], description: "Close the room" },
];

export const SLASH_COMMANDS = [...ROOM_COMMANDS, ...INPUT_COMMANDS];
export const commandHelp = (commands: SlashCommand[]) => commands.map((c) => `  ${[c.name, c.args].filter(Boolean).join(" ").padEnd(34)} ${c.description}`).join("\n");
export const COMMAND_HELP = commandHelp(ROOM_COMMANDS);

/** Commands with no arguments can lead a message on the same input line. */
const MESSAGE_PREFIX_COMMANDS = new Set(["/parallel", "/sequential", "/seats", "/sync", "/context", "/help"]);

export function splitLeadingCommand(input: string): { command: string; message: string } {
  const text = input.trim();
  const firstSpace = text.search(/\s/);
  if (firstSpace < 0) return { command: text, message: "" };
  const command = text.slice(0, firstSpace);
  if (!MESSAGE_PREFIX_COMMANDS.has(command)) return { command: text, message: "" };
  return { command, message: text.slice(firstSpace).trim() };
}

export async function runCommand(room: Room, text: string, out: CommandOutput, onRound?: (done: Promise<RoundResult>) => void): Promise<void> {
  const [cmd, ...args] = text.trim().split(/\s+/);
  try {
    const action = coordinationArgs(text.trim());
    if (action) {
      const { message, done } = room.coordinate(action);
      out(render([message]));
      onRound?.(done);
      return;
    }
    if (cmd === "/history" || cmd === "/thread") return out(room.history(historyArgs(text.trim())));
    if (cmd === "/preview") return out(args.length > 1 ? "usage: /preview [seat]" : room.preview(args[0]));
    if (cmd === "/status" || cmd === "/who") return out(args.length ? `usage: ${cmd}` : cmd === "/status" ? room.status() : room.who());
  } catch (err) {
    return out(`  ${(err as Error).message}`);
  }
  switch (cmd) {
    case "/skills":
    case "/skill":
    case "/skill-market":
    case "/skill-import":
      return runSkillCommand(room, cmd, args, out);
    case "/parallel":
    case "/sequential": {
      room.setRoomMode(cmd === "/parallel" ? "parallel" : "sequential");
      out(`  room mode: ${room.mode}${room.mode === "parallel" ? " (file changes refused during rounds)" : ""}`);
      return;
    }
    case "/team": {
      const [action, name, flag] = args;
      if (action !== "save" || !name || args.length > 3 || (flag && flag !== "--replace"))
        return out("  usage: /team save <name> [--replace]");
      try { saveTeam(name, teamFromState(room.state), flag === "--replace"); }
      catch (err) { return out(`  ${(err as Error).message}`); }
      return out(`  Saved native team ${name}. Start fresh with room start --team ${name}`);
    }
    case "/role": {
      const [seat, id] = args;
      if (!seat) {
        for (const r of roleList()) out(`  ${r.id.padEnd(14)} ${r.label}`);
        for (const n of room.seatNames) out(`  ${n}: ${room.roleOf(n) ?? "no role"}`);
        return;
      }
      if (!room.seatNames.includes(seat)) return out(`  usage: /role <seat> [id|none]; seats: ${room.seatNames.join(", ")}`);
      if (!id) return out(`  ${seat}: ${room.roleOf(seat) ?? "no role"}`);
      try {
        room.setRole(seat, id === "none" ? null : id);
      } catch (err) {
        out(`  ${(err as Error).message}`);
      }
      return;
    }
    case "/pins":
    case "/pin": {
      if (cmd === "/pins" && args.length) return out("  usage: /pins");
      const [action, value] = args;
      if (!action || action === "list") {
        const pins = room.listPins();
        out(pins.length ? pins.map((pin) => `  #${pin.id} ${pin.text}`).join("\n") : "  no pinned notes");
        return;
      }
      if (action === "add") {
        const note = text.trim().replace(/^\/pin\s+add(?:\s+|$)/, "").trim();
        if (!note) return out("  usage: /pin add <text>");
        const pin = room.addPin(note);
        out(`  pinned #${pin.id}: ${pin.text}`);
        return;
      }
      if (action === "remove") {
        const id = Number(value);
        if (!Number.isSafeInteger(id) || id < 1 || args.length !== 2) return out("  usage: /pin remove <id>");
        out(room.removePin(id) ? `  removed pin #${id}` : `  no pin #${id}`);
        return;
      }
      out("  usage: /pin add <text>, /pin list, or /pin remove <id>");
      return;
    }
    case "/cap": {
      const [arg] = args;
      if (!arg) return out(`  seat-to-seat cap: ${room.cap ?? "off"} per thread`);
      if (arg === "off") room.setCap(null, true);
      else if (/^\+\d+$/.test(arg)) room.setCap((room.cap ?? 0) + Number(arg.slice(1)), true);
      else if (/^\d+$/.test(arg)) room.setCap(Number(arg), true);
      else return out(`  usage: /cap <n>, /cap +<n>, or /cap off`);
      out(`  seat-to-seat cap: ${room.cap ?? "off"} per thread`);
      return;
    }
    case "/sync": {
      out(`  ${await room.syncOut()}`);
      return;
    }
    case "/mod": {
      const [arg] = args;
      if (arg) {
        try {
          room.useModerator(arg);
        } catch (err) {
          return out(`  ${(err as Error).message}`);
        }
      }
      out(`  moderator: ${room.moderator?.label ?? "off (limits just hold)"}`);
      return;
    }
    case "/wake": {
      const [arg] = args;
      if (args.length > 1) return out("  usage: /wake [all|last|addressed|pause|resume|@seat]");
      if (arg === "last" || arg === "all" || arg === "addressed") room.setWake(arg);
      else if (arg === "pause" || arg === "resume") {
        const done = room.pauseWakes(arg === "pause");
        onRound?.(done);
      } else if (arg) {
        try {
          const done = room.wakeSeat(arg);
          onRound?.(done);
          if (!onRound) void done.catch(err => room.opts.ui.status((err as Error).message));
          return out(`  Posted check-in #${room.transcript.last} for ${arg} · ${room.wakeSummary}`);
        } catch (err) { return out(`  ${(err as Error).message}`); }
      }
      return out(`  Wake policy · ${room.wakeSummary}`);
    }
    case "/auto": {
      const arg = args[0];
      room.setAuto(arg === "on" ? true : arg === "off" ? false : !room.auto);
      out(room.auto ? "  auto: tool calls run without asking, except deny and ask rules" : "  auto off: tool calls no rule allows ask you");
      return;
    }
    case "/seats": {
      out(`  room mode: ${room.mode}${room.auto ? ", auto" : ""}`);
      for (const name of room.seatNames) {
        const modes = room.modesOf(name);
        const mode = room.state.modes[name] ?? modes?.current ?? "-";
        const ahead = await room.unlanded(name);
        const benched =
          (room.benched.has(name) ? "  (benched)" : "") +
          (ahead ? `  (${ahead} commit${ahead === 1 ? "" : "s"} not landed)` : "") +
          (room.background.has(name) ? "  (background)" : "");
        const u = room.usageOf(name);
        out(`  ${name.padEnd(8)} mode ${mode.padEnd(12)} session ${room.state.sessions[name] ?? "-"}  profile ${room.configOf(name).profile}  role ${room.roleOf(name) ?? "none"}${u ? `  context ${contextLine(u)}` : ""}${benched}`);
        const pins = room.configOf(name).skillPins;
        if (pins?.length) out(`    skill pins · ${pins.join(", ")}`);
      }
      if (room.queued.length) out(`  next: ${room.queued.join(" → ")}`);
      out(`  wake ${room.wakeSummary} · seat-to-seat cap ${room.cap ?? "off"} · moderator ${room.moderator?.label ?? "off"}`);
      return;
    }
    case "/context": {
      for (const name of room.seatNames) out(`  ${name.padEnd(8)} ${contextLine(room.usageOf(name))}`);
      return;
    }
    case "/compact":
    case "/cmd": {
      const [seat, ...rest] = args;
      if (!seat || !room.seatNames.includes(seat)) {
        return out(`  usage: ${cmd === "/compact" ? "/compact <seat> [what to keep]" : "/cmd <seat> /<command> [args]"}; seats: ${room.seatNames.join(", ")}`);
      }
      const line = cmd === "/compact" ? `compact ${rest.join(" ")}` : rest.join(" ");
      if (!line.trim()) {
        const cmds = room.commandsOf(seat);
        return out(cmds.length ? cmds.map((c) => `  /${c.name.padEnd(14)} ${c.description}`).join("\n") : `  ${seat} advertises no commands`);
      }
      const before = room.usageOf(seat);
      out(`  ${seat}: /${line.trim().replace(/^\//, "")} ...`);
      try {
        const said = await room.seatCommand(seat, line);
        if (said) out(said.split("\n").map((l) => `  ${l}`).join("\n"));
        if (cmd === "/compact") out(`  ${seat}: ${contextLine(before)} → ${contextLine(room.usageOf(seat))}`);
      } catch (err) {
        out(`  ${(err as Error).message}`);
      }
      return;
    }
    case "/bg": {
      const [seat, ...task] = args;
      if (!seat || !room.seatNames.includes(seat) || task.length === 0) return out(`  usage: /bg <seat> <task>`);
      room.startBackground(seat, task.join(" "));
      return;
    }
    case "/stop": {
      const [seat] = args;
      if (!seat || !room.seatNames.includes(seat)) return out(`  usage: /stop <seat>; in the background: ${[...room.background.keys()].join(", ") || "none"}`);
      if (!(await room.stopBackground(seat))) out(`  ${seat} is not working in the background`);
      return;
    }
    case "/check": {
      const rest = text.trim().slice(cmd.length).trim();
      if (rest === "off") room.setLandCheck(null);
      else if (rest) room.setLandCheck(rest);
      out(`  landing check: ${room.state.landCheck ?? "none (/check <command> sets one)"}`);
      return;
    }
    case "/mute":
    case "/unmute": {
      const [seat] = args;
      if (seat && room.seatNames.includes(seat)) room.setMuted(seat, cmd === "/mute");
      else if (seat) return out(`  no seat ${seat}`);
      out(`  muted: ${[...room.muted].join(", ") || "nobody"}`);
      return;
    }
    case "/land": {
      const [seat, flag] = args;
      if (!seat || !room.seatNames.includes(seat)) return out(`  usage: /land <seat> [--force]`);
      try {
        if (!(await room.land(seat, { force: flag === "--force" }))) out(`  ${seat} has no desk (the room is not using desks)`);
      } catch (err) {
        out(`  ${(err as Error).message}`);
      }
      return;
    }
    case "/unbench": {
      const [seat] = args;
      if (!seat || !room.seatNames.includes(seat)) return out(`  usage: /unbench <seat>; benched: ${[...room.benched].join(", ") || "none"}`);
      if (!room.unbench(seat)) out(`  ${seat} is not benched`);
      return;
    }
    case "/mode": {
      const [seat, id] = args;
      if (!seat || !room.seatNames.includes(seat)) return out(`  usage: /mode <seat> [id]; seats: ${room.seatNames.join(", ")}`);
      const modes = room.modesOf(seat);
      if (!id) {
        if (!modes) return out(`  ${seat} advertises no modes (its config file is the lever)`);
        for (const m of modes.available) out(`  ${m.id === (room.state.modes[seat] ?? modes.current) ? "*" : " "} ${m.id.padEnd(20)} ${m.name}`);
        return;
      }
      try {
        await room.setMode(seat, id);
        out(`  ${seat}: mode ${id}`);
      } catch (err) {
        out(`  ${(err as Error).message}`);
      }
      return;
    }
    case "/perm": {
      const [seat, action, ...rest] = args;
      if (!seat || !room.seatNames.includes(seat)) return out(`  usage: /perm <seat> [allow|ask|deny <pattern>]`);
      if (action) {
        if ((action !== "allow" && action !== "ask" && action !== "deny") || rest.length === 0) {
          return out(`  usage: /perm <seat> allow|ask|deny <pattern>`);
        }
        room.addRule(seat, action, rest.join(" "));
      }
      const p = room.policyOf(seat);
      out(`  ${seat}: allow ${JSON.stringify(p.allow)}  ask ${JSON.stringify(p.ask)}  deny ${JSON.stringify(p.deny)}`);
      out(`  (deny beats ask beats allow; unmatched calls ask you)`);
      return;
    }
    case "/unperm": {
      const [seat, ...rest] = args;
      if (!seat || rest.length === 0) return out(`  usage: /unperm <seat> <pattern>`);
      out(room.removeRule(seat, rest.join(" ")) ? `  removed` : `  no such rule`);
      return;
    }
    default:
      out(`  unknown command ${cmd}; /help`);
  }
}

/** "62% (124k of 200k)", or a note that the harness does not say. */
export function contextLine(u: { used: number; size: number } | undefined): string {
  if (!u || !u.size) return "not reported by its harness";
  const k = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
  return `${Math.round((u.used / u.size) * 100)}% (${k(u.used)} of ${k(u.size)})`;
}
