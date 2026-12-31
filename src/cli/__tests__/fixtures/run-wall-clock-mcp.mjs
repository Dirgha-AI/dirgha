import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";

// A faithful newline-delimited MCP stdio server, not an in-memory shortcut.
const file = process.env.DIRGHA_TEST_LIFECYCLE_LOG;
const record = (event) => appendFileSync(file, `${JSON.stringify({ event, pid: process.pid })}\n`);
mkdirSync(dirname(file), { recursive: true });
writeFileSync(file, "");
record("mcp_ready");
process.on("SIGTERM", () => { record("mcp_sigterm"); process.exit(143); });
process.on("exit", (code) => record(`mcp_exit_${code}`));
process.stdin.on("end", () => { record("mcp_stdin_end"); process.exit(0); });
const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
reader.on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  let result = {};
  if (message.method === "initialize") {
    result = { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "deadline-fixture", version: "1" } };
  } else if (message.method === "tools/list") {
    result = { tools: [] };
  } else if (message.method === "ping") {
    result = {};
  } else {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "unknown fixture method" } })}\n`);
    return;
  }
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`);
});
