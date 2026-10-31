import { describe, expect, it } from "vitest";
import { splitLeadingCommand } from "../src/commands.js";

describe("command followed by a room message", () => {
  it("separates text after no-argument commands", () => {
    expect(splitLeadingCommand("/parallel @claude Check the parser")).toEqual({
      command: "/parallel", message: "@claude Check the parser",
    });
    expect(splitLeadingCommand("  /sequential   Continue here  ")).toEqual({
      command: "/sequential", message: "Continue here",
    });
    expect(splitLeadingCommand("/parallel")).toEqual({ command: "/parallel", message: "" });
  });

  it("leaves argument-taking commands and exit commands intact", () => {
    for (const input of ["/pin add Keep this", "/check pnpm test", "/bg claude Fix this", "/skill pdf", "/quit now"]) {
      expect(splitLeadingCommand(input)).toEqual({ command: input, message: "" });
    }
  });
});
