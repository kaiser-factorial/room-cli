import { describe, expect, it } from "vitest";
import { TerminalNames, nameColour } from "../src/ui/names.js";
import { renderMarkdown } from "../src/ui/markdown.js";
import { sanitizeForTerminal } from "../src/ui/terminal.js";
import { messageLine } from "../src/hub/host.js";
import { receipt, render } from "../src/coordination/history.js";
import type { HubMessage } from "../src/hub/hub.js";

const styled = (token: string, index = nameColour(token.replace(/^@/, ""))) =>
  `\x1b[1;38;5;${index}m${token}\x1b[22;39m`;

describe("terminal participant names", () => {
  it("uses stable, bold colours for speakers, mentions, aliases, dotted names and @all", () => {
    const names = new TerminalNames(true);
    for (const name of ["Build-Lead", "Build-Agent", "QA.1", "QA-Review"]) names.add(name);
    const text = "Build-Lead> @Build-Agent, @qa.1. @ALL! QA-Review";
    const out = names.highlight(text);
    expect(sanitizeForTerminal(out)).toBe(text);
    for (const name of ["Build-Lead", "@Build-Agent", "@qa.1", "@ALL", "QA-Review"])
      expect(out).toContain(styled(name));
    expect(nameColour("build-agent")).toBe(nameColour("Build-Agent"));
    expect(nameColour("codex2")).toBe(141);
    expect(new Set(["Build-Agent", "Build-Lead", "QA-Review"].map(nameColour)).size).toBe(3);
    expect(names.highlight("Build-Agent2 QA.12 my@QA.1 ./Build-Agent/file")).toBe("Build-Agent2 QA.12 my@QA.1 ./Build-Agent/file");
  });

  it("learns roster and presence labels and highlights history and receipts without changing transport text", () => {
    const names = new TerminalNames(true);
    expect(names.display("- Kai [waiting]: 3 unread\n- Lee (you): 0 unread\n- Pat (human)")).toContain(styled("Pat"));
    expect(names.display("Lin resumed (codex-local).")).toContain(styled("Lin"));
    const m: HubMessage = { id: 9, from: "QA", to: ["Reviewer"], at: "", text: "Kai, Lee, Pat, Lin @Reviewer", re: 5,
      reSnippet: { from: "Author", text: "hi" } };
    for (const text of [messageLine(m), render([m])]) {
      const output = names.display(text);
      for (const token of ["QA", "Reviewer", "Author", "Lin", "Pat", "Kai", "Lee", "@Reviewer"]) expect(output).toContain(styled(token));
      expect(sanitizeForTerminal(output)).toBe(text);
      expect(new TerminalNames(false).display(text)).toBe(text);
      expect(text).not.toContain("\x1b");
    }
    expect(new TerminalNames(true).display(receipt(m))).toContain(styled("Reviewer"));
  });

  it("preserves custom colours and Markdown, and excludes literal code, emails and terminal controls", () => {
    const names = new TerminalNames(true);
    names.add("Kai", 123);
    const code = "`@Kai` a@Kai.test\n```ts\n@Kai\n```";
    expect(names.display(code)).toBe(code);
    const md = renderMarkdown("@Kai **ready** " + code, { enabled: true, prose: text => names.highlight(text) });
    expect(md.split(styled("@Kai", 123))).toHaveLength(2);
    expect(md).toContain("\x1b[1mready\x1b[22m");
    expect(names.display("\x1b[2J@Kai\x1b]0;injected\x07")).toBe(styled("@Kai", 123));
    expect(new TerminalNames(false).display("\x1b[2J@Kai")).toBe("@Kai");
  });
});
