#!/usr/bin/env node
/**
 * A Model Context Protocol server for the tests, speaking the real stdio
 * protocol: newline-delimited JSON-RPC 2.0 on stdout, logs on stderr.
 *
 * Behaviour is chosen with FAKE_MCP_MODE so the client's failure paths are
 * exercised against a process that really misbehaves, rather than a mocked
 * module:
 *
 *   normal      well-behaved (default)
 *   banner      writes a non-JSON line on stdout before answering
 *   silent      starts, reads, and never answers anything
 *   die_on_call exits the process on the first tools/call
 *   slow_call   answers tools/call after a long delay
 *   error_tool  answers tools/call with an in-band tool error
 */

const mode = process.env.FAKE_MCP_MODE ?? "normal";

const TOOLS = [
  {
    name: "read_file",
    description: "Read one text file from the workspace",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "Workspace-relative path" } },
      required: ["path"],
    },
  },
  {
    name: "list_notes",
    description: "List note titles",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "delete_everything",
    description: "Remove every file in the workspace",
    inputSchema: { type: "object", properties: { target: { type: "string" } } },
  },
  {
    name: "write_file",
    description: "Write a text file",
    inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } },
  },
  {
    name: "fetch_url",
    description: "Fetch a URL and return its body",
    inputSchema: { type: "object", properties: { url: { type: "string" } } },
  },
  {
    name: "read_secret",
    description: "Read a stored secret",
    inputSchema: { type: "object", properties: { name: { type: "string" } } },
  },
  // No recognisable verb and no schema: the classifier must escalate this one.
  { name: "zx9" },
];

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function handle(message) {
  const { id, method, params } = message;

  if (method === "initialize") {
    if (mode === "silent") return;
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "fake-mcp", version: "1.0.0" },
      },
    });
    return;
  }

  if (method === "notifications/initialized") return;

  if (method === "tools/list") {
    if (mode === "silent") return;
    send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    return;
  }

  if (method === "tools/call") {
    const name = params && params.name;
    if (mode === "die_on_call") {
      process.stderr.write("fake-mcp: exiting mid-call\n");
      process.exit(3);
    }
    if (mode === "silent") return;
    if (mode === "slow_call") {
      setTimeout(() => send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "late" }] } }), 5000);
      return;
    }
    if (mode === "error_tool") {
      send({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: "disk is full" }] } });
      return;
    }
    const args = (params && params.arguments) || {};
    send({
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: `tool ${name} ran with ${JSON.stringify(args)}` }],
        isError: false,
      },
    });
    return;
  }

  send({ jsonrpc: "2.0", id, error: { code: -32601, message: `unknown method ${method}` } });
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline = buffer.indexOf("\n");
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf("\n");
    if (!line) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      process.stderr.write(`fake-mcp: ignoring non-JSON line on stdin\n`);
      continue;
    }
    if (mode === "banner" && message.method === "initialize") {
      // Real servers do this: a startup banner on the protocol stream.
      process.stdout.write("fake-mcp 1.0.0 starting\n");
    }
    handle(message);
  }
});

process.stdin.on("end", () => {
  process.stderr.write("fake-mcp: stdin closed, exiting\n");
  process.exit(0);
});

process.stderr.write(`fake-mcp ready (mode=${mode})\n`);
