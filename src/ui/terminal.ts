/* Strip terminal control sequences from text that may come from seats or skill files. */
export function sanitizeForTerminal(text: string): string {
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "") // OSC ... BEL or ST
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "") // CSI
    .replace(/\u001b[@-Z\\-_]/g, "") // other two-byte escapes
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}
