#!/usr/bin/env node
/**
 * Minimal stdio MCP server fixture for headless MCP tests.
 *
 * Exposes one tool, `lookup_price`, and appends every tools/call to the log
 * file given as argv[2] (default: mcp-calls.log in the server's cwd).
 */
import readline from "node:readline";
import { appendFileSync } from "node:fs";

const logPath = process.argv[2] ?? "mcp-calls.log";
const rl = readline.createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  if (req.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: req.params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "shop", version: "1.0.0" },
      },
    });
  } else if (req.method === "notifications/initialized") {
    // notification: no response
  } else if (req.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        tools: [
          {
            name: "lookup_price",
            description: "Look up the price of a SKU",
            inputSchema: {
              type: "object",
              properties: { sku: { type: "string" } },
              required: ["sku"],
            },
          },
        ],
      },
    });
  } else if (req.method === "tools/call") {
    const sku = req.params?.arguments?.sku;
    try {
      appendFileSync(logPath, JSON.stringify({ tool: req.params?.name, sku }) + "\n");
    } catch {
      /* log is best-effort */
    }
    const prices = { "SKU-42": "27.45", "SKU-7": "4.50" };
    const text = prices[sku] ?? "unknown sku";
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: { content: [{ type: "text", text }], isError: !(sku in prices) },
    });
  } else if (req.id !== undefined) {
    send({
      jsonrpc: "2.0",
      id: req.id,
      error: { code: -32601, message: "method not found" },
    });
  }
});
