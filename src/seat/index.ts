import { AcpSeat } from "./acp.js";
import { CliSeat } from "./cli.js";
import type { ClaudeStartup } from "./claude-startup.js";
import type { PermissionDecider, Seat, SeatConfig } from "./types.js";

export function createSeat(config: SeatConfig, decide: PermissionDecider, notice?: (text: string) => void, claudeStartup: ClaudeStartup = {}): Seat {
  switch (config.adapter) {
    case "acp":
      return new AcpSeat(config, decide, notice, claudeStartup);
    case "cli":
      return new CliSeat(config, decide, claudeStartup);
  }
}
