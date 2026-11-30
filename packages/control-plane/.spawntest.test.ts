import { test } from "node:test";
import { spawn } from "node:child_process";
import { join } from "node:path";
test("spawn under the test runner", async () => {
  const file = join(import.meta.dirname, "fixtures", "mcp-fake-server.mjs");
  const child = spawn(process.execPath, [file], { env: { ...process.env, FAKE_MCP_MODE: "normal" }, stdio: ["pipe", "pipe", "pipe"] });
  let out = ""; let err = "";
  child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "x", version: "1" } } }) + "\n");
  await new Promise((r) => setTimeout(r, 1500));
  child.kill();
  console.log("OUT=", JSON.stringify(out.slice(0, 120)), "ERR=", JSON.stringify(err.slice(0, 80)), "FILE=", file);
});
