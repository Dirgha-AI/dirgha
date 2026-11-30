import { McpStdioClient } from "./src/mcp/client.ts";
const client = new McpStdioClient({ command: process.execPath, args: ["test/fixtures/mcp-fake-server.mjs"], env: { FAKE_MCP_MODE: "normal" }, connectTimeoutMs: 4000 });
try {
  const info = await client.connect();
  console.log("INFO", JSON.stringify(info));
  const tools = await client.listTools();
  console.log("TOOLS", tools.length);
} catch (e) {
  console.log("FAILED", (e as Error).message, "| stderr:", JSON.stringify(client.stderr), "| pid:", client.pid);
}
await client.shutdown();
process.exit(0);
