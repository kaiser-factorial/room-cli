import { acquireProcessClaim } from "../../src/process-lock.js";

const release = acquireProcessClaim(process.argv[2], "lock");
process.stdout.write("ready\n");
process.once("SIGTERM", () => { release(); process.exit(0); });
setInterval(() => undefined, 1000);
