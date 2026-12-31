// Real shell fixture. The descendant stays in the shell's process group:
// it is deliberately not detached, so group cancellation must reach both.
const { appendFileSync } = require("node:fs");
const { spawn } = require("node:child_process");

const file = process.argv[2];
const record = (event) => appendFileSync(file, `${JSON.stringify({ event, pid: process.pid })}\n`);
if (process.argv[3] === "descendant") {
  process.on("SIGTERM", () => { record("descendant-sigterm"); process.exit(0); });
  record("descendant-started");
  setInterval(() => {}, 1000);
} else {
  const child = spawn(process.execPath, [__filename, file, "descendant"], {
    detached: false,
    stdio: "ignore",
  });
  child.on("error", () => process.exit(2));
  process.on("SIGTERM", () => { record("shell-child-sigterm"); process.exit(0); });
  record("shell-child-started");
  setInterval(() => {}, 1000);
}
