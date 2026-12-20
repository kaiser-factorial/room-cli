// Assemble the Windows distribution from the same TypeScript build as Room.
// Preserve relative imports. Only Node, OpenSSH and Codex are required.
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
const output = new URL("../dist/room-companion/", import.meta.url);
for (const dir of ["hub", "ui"]) mkdirSync(new URL(dir, output), { recursive: true });
for (const name of ["hub/companion.js", "hub/codex-queue.js", "ui/names.js", "ui/colours.js", "ui/terminal.js"]) {
  copyFileSync(new URL("../dist/src/" + name, import.meta.url), new URL(name, output));
}
writeFileSync(new URL("companion.js", output), `import { runCompanion } from "./hub/companion.js";
runCompanion(process.argv.slice(2)).catch(err => { console.error(err.message); process.exitCode = 1; });
`);
writeFileSync(new URL("package.json", output), JSON.stringify({ private: true, type: "module" }) + "\n");
copyFileSync(new URL("../companion/README.md", import.meta.url), new URL("README.md", output));
