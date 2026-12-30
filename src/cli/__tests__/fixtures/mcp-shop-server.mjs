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
const discoveryMode = process.env.MCP_DISCOVERY_FIXTURE === "1";
const baselineMode = process.env.MCP_TOOLS_ONLY_FIXTURE === "1";
const log = (event) => {
  try { appendFileSync(logPath, JSON.stringify(event) + "\n"); } catch { /* best effort */ }
};
let initialized = !discoveryMode;
if (discoveryMode || baselineMode) {
  log({ event: "started", pid: process.pid });
  process.stderr.write("fixture diagnostics stay on stderr\n");
}
process.once("SIGTERM", () => {
  log({ event: "shutdown" });
  process.exit(0);
});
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
  if (discoveryMode || baselineMode) log({ event: "request", method: req.method, params: req.params });
  if (req.method === "initialize") {
    if (process.env.MCP_INIT_ERROR_FIXTURE === "1") {
      send({ jsonrpc: "2.0", id: req.id, error: { code: -32001, message: "initialization refused" } });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: req.params?.protocolVersion ?? "2024-11-05",
        capabilities: discoveryMode && !baselineMode
          ? { tools: {}, resources: {}, prompts: {} }
          : { tools: {} },
        serverInfo: { name: "shop", version: "1.0.0" },
      },
    });
  } else if (req.method === "notifications/initialized") {
    initialized = true;
    log({ event: "initialized" });
  } else if (!initialized) {
    send({ jsonrpc: "2.0", id: req.id, error: { code: -32002, message: "requests before initialized are refused" } });
  } else if (req.method === "tools/list") {
    if (process.env.MCP_LIST_STALLED_FIXTURE === "1") return;
    if (baselineMode) {
      send({ jsonrpc: "2.0", id: req.id, result: { tools: [] } });
      return;
    }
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
  } else if (baselineMode && ["resources/list", "resources/templates/list", "resources/read", "prompts/list", "prompts/get"].includes(req.method)) {
    send({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: `${req.method} unsupported in tools-only mode` } });
  } else if (req.method === "resources/list") {
    send({ jsonrpc: "2.0", id: req.id, result: { resources: [
      { uri: "fixture://readme", name: "Fixture readme", mimeType: "text/plain" },
    ] } });
  } else if (req.method === "resources/templates/list") {
    send({ jsonrpc: "2.0", id: req.id, result: { resourceTemplates: [
      { uriTemplate: "fixture://items/{id}", name: "Fixture item" },
    ] } });
  } else if (req.method === "resources/read") {
    if (process.env.MCP_STALLED_FIXTURE === "1") return;
    if (req.params?.uri !== "fixture://readme") {
      send({ jsonrpc: "2.0", id: req.id, error: { code: -32002, message: "resource refused" } });
    } else {
      send({ jsonrpc: "2.0", id: req.id, result: { contents: [
        { uri: "fixture://readme", mimeType: "text/plain", text: process.env.MCP_LARGE_RESOURCE_FIXTURE === "1"
          ? `${"x".repeat(1024 * 1024)}must-not-leak-through-discovery`
          : "real local MCP fixture contents" },      ] } });
    }
  } else if (req.method === "prompts/list") {
    send({ jsonrpc: "2.0", id: req.id, result: { prompts: [
      { name: "fixture-briefing", description: "A real prompt fixture", arguments: [{ name: "topic", required: true }] },
    ] } });
  } else if (req.method === "prompts/get") {
    send({ jsonrpc: "2.0", id: req.id, result: { messages: [
      { role: "user", content: { type: "text", text: `Brief me on ${req.params?.arguments?.topic ?? "MCP"}` } },
    ] } });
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
