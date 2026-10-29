import { runAttachedHost, runHost } from "../../src/hub/host.js";

const [mode, name, human] = process.argv.slice(2);
if (mode === "host") await runHost(name, human, { colour: false });
else if (mode === "attach") await runAttachedHost(name, human);
else throw new Error(`unknown hosted terminal mode ${mode}`);
