/**
 * The MCP stdio client against a real server process.
 *
 * The fake server is a real child process speaking newline-delimited JSON-RPC
 * over its pipes, in several modes — banner, silent, dying mid-call — so the
 * failure paths are the ones a broken server actually produces.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { McpError } from "../src/mcp/errors.ts";
import { McpStdioClient, type McpServerSpec } from "../src/mcp/client.ts";
import { buildChildEnv } from "../src/lib/child-env.ts";

const FAKE_SERVER = join(import.meta.dirname, "fixtures", "mcp-fake-server.mjs");

function spec(mode: string, overrides: Partial<McpServerSpec> = {}): McpServerSpec {
  return {
    command: process.execPath,
    args: [FAKE_SERVER],
    env: { FAKE_MCP_MODE: mode },
    // Generous by default: spawning a node child on a loaded box can take
    // seconds. The failure-path tests set their own tight budgets.
    connectTimeoutMs: 20_000,
    requestTimeoutMs: 20_000,
    ...overrides,
  };
}

function alive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("mcp: stdio client", () => {
  it("completes the handshake and lists tools", async () => {
    const client = new McpStdioClient(spec("normal"));
    try {
      const info = await client.connect();
      assert.equal(info.name, "fake-mcp");
      assert.equal(info.version, "1.0.0");
      assert.equal(info.protocolVersion, "2024-11-05");

      const tools = await client.listTools();
      const names = tools.map((tool) => tool.name);
      assert.ok(names.includes("read_file"));
      assert.ok(names.includes("delete_everything"));
      assert.ok(names.includes("zx9"), "an unclassifiable tool is still listed");
      const readFile = tools.find((tool) => tool.name === "read_file");
      assert.equal(typeof readFile?.inputSchema, "object", "the input schema survives the trip");
    } finally {
      await client.shutdown();
    }
  });

  it("caches tools/list until asked to refetch", async () => {
    const client = new McpStdioClient(spec("normal"));
    try {
      await client.connect();
      const first = await client.listTools();
      const second = await client.listTools();
      assert.equal(first, second, "the same cached array is returned");
    } finally {
      await client.shutdown();
    }
  });

  it("calls a tool and returns its result", async () => {
    const client = new McpStdioClient(spec("normal"));
    try {
      await client.connect();
      const result = (await client.callTool("read_file", { path: "notes.md" })) as {
        content: Array<{ text: string }>;
      };
      assert.match(result.content[0]?.text ?? "", /tool read_file ran with \{"path":"notes.md"\}/);
    } finally {
      await client.shutdown();
    }
  });

  it("turns an in-band tool error into a typed error", async () => {
    const client = new McpStdioClient(spec("error_tool"));
    try {
      await client.connect();
      await assert.rejects(client.callTool("read_file", { path: "x" }), (error: unknown) => {
        assert.ok(error instanceof McpError);
        assert.equal(error.code, "mcp_tool_error");
        assert.match(error.message, /disk is full/);
        return true;
      });
    } finally {
      await client.shutdown();
    }
  });

  it("ignores a startup banner on the protocol stream", async () => {
    const client = new McpStdioClient(spec("banner"));
    try {
      const info = await client.connect();
      assert.equal(info.name, "fake-mcp", "a non-JSON line on stdout does not break the handshake");
      const tools = await client.listTools();
      assert.ok(tools.length > 0);
    } finally {
      await client.shutdown();
    }
  });

  it("keeps stderr out of the protocol stream", async () => {
    const client = new McpStdioClient(spec("normal"));
    try {
      await client.connect();
      assert.match(client.stderr, /fake-mcp ready/, "the server's log line landed in stderr");
      const tools = await client.listTools();
      assert.ok(tools.length > 0, "and it did not disturb the protocol");
    } finally {
      await client.shutdown();
    }
  });

  it("fails a silent server with a typed timeout instead of hanging", async () => {
    const client = new McpStdioClient(spec("silent", { connectTimeoutMs: 400, requestTimeoutMs: 400 }));
    try {
      const started = Date.now();
      await assert.rejects(client.connect(), (error: unknown) => {
        assert.ok(error instanceof McpError);
        assert.equal(error.code, "mcp_connect_timeout");
        return true;
      });
      assert.ok(Date.now() - started < 3_000, "the deadline fired, the promise did not hang");
    } finally {
      await client.shutdown();
    }
  });

  it("reports a server that exits mid-call as a typed error", async () => {
    const client = new McpStdioClient(spec("die_on_call", { connectTimeoutMs: 20_000, requestTimeoutMs: 20_000 }));
    try {
      await client.connect();
      const started = Date.now();
      await assert.rejects(client.callTool("read_file", { path: "x" }), (error: unknown) => {
        assert.ok(error instanceof McpError);
        assert.equal(error.code, "mcp_server_exited");
        assert.match(error.message, /exited/i);
        return true;
      });
      assert.ok(Date.now() - started < 15_000, "the death is reported as an exit, not as the request timeout");
    } finally {
      await client.shutdown();
    }
  });

  it("rejects a call after shutdown rather than writing to a dead pipe", async () => {
    const client = new McpStdioClient(spec("normal"));
    await client.connect();
    await client.shutdown();
    await assert.rejects(client.callTool("read_file", { path: "x" }), (error: unknown) => {
      assert.ok(error instanceof McpError);
      assert.equal(error.code, "mcp_not_started");
      return true;
    });
  });

  it("leaves no orphan process behind", async () => {
    const client = new McpStdioClient(spec("normal"));
    await client.connect();
    const pid = client.pid;
    assert.equal(typeof pid, "number");
    assert.ok(alive(pid), "the server was running");

    await client.shutdown();
    // The exit event may land a tick after the promise resolves.
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(alive(pid), false, `the child ${pid} must be gone after shutdown`);
  });

  it("shuts down a server that never finishes a call", async () => {
    const client = new McpStdioClient(spec("slow_call", { connectTimeoutMs: 20_000, requestTimeoutMs: 30_000 }));
    await client.connect();
    const pid = client.pid;
    const pending = client.callTool("read_file", { path: "x" });
    const rejection = assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof McpError);
      assert.equal(error.code, "mcp_shutdown");
      return true;
    });
    const started = Date.now();
    await client.shutdown();
    await rejection;
    assert.ok(Date.now() - started < 20_000, "shutdown did not wait for the slow call");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(alive(pid), false, "the process is gone even though a call was in flight");
  });

  it("strips control-plane secrets from inherited child env while keeping spec env", () => {
    const prevMaster = process.env.DIRGHA_MASTER_KEY;
    const prevApi = process.env.OPENAI_API_KEY;
    process.env.DIRGHA_MASTER_KEY = "super-secret-master-key";
    process.env.OPENAI_API_KEY = "sk-secret-key";
    try {
      const env = buildChildEnv({ CUSTOM_TOKEN: "sealed-value" });
      assert.equal(env.DIRGHA_MASTER_KEY, undefined);
      assert.equal(env.OPENAI_API_KEY, undefined);
      assert.equal(env.CUSTOM_TOKEN, "sealed-value");
      assert.ok(env.PATH ?? env.Path, "OS PATH remains available for spawning binaries");
    } finally {
      if (prevMaster === undefined) delete process.env.DIRGHA_MASTER_KEY;
      else process.env.DIRGHA_MASTER_KEY = prevMaster;
      if (prevApi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevApi;
    }
  });
});
