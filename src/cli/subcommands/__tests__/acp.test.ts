/**
 * `dirgha acp` — the Agent Client Protocol verb.
 *
 * Any ACP-speaking agent or IDE spawns `dirgha acp` and drives a Dirgha
 * session over newline-delimited JSON-RPC 2.0 on stdio. These tests prove
 * the verb is in the manifest and that the subcommand hands its transport
 * to the existing AcpServer.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../../config.js";
import { createToolRegistry } from "../../../tools/registry.js";
import { builtInTools } from "../../../tools/index.js";
import { ProviderRegistry } from "../../../providers/index.js";
import { createSessionStore } from "../../../context/session.js";
import { findSubcommandManifest, loadSubcommand } from "../index.js";
import { createAcpSubcommand } from "../acp.js";

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  result?: Record<string, any>;
  error?: { code: number; message: string };
}

function waitFor(predicate: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error(`timeout waiting for ${label}`));
      setTimeout(tick, 10);
    };
    tick();
  });
}

const cleanups: string[] = [];
afterEach(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("dirgha acp", () => {
  it("is a dispatchable manifest verb", async () => {
    expect(findSubcommandManifest("acp")?.name).toBe("acp");
    expect((await loadSubcommand("acp"))?.name).toBe("acp");
  });

  it("prints usage and exits 0 on --help", async () => {
    const chunks: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
    const code = await createAcpSubcommand().run(["--help"], { cwd: process.cwd() });
    expect(code).toBe(0);
    expect(chunks.join("")).toContain("usage: dirgha acp");
  });

  it("serves initialize, session/new and shutdown over stdio", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-acp-"));
    cleanups.push(dir);
    const input = new PassThrough();
    const output = new PassThrough();
    const inbox: JsonRpcMessage[] = [];
    let buffer = "";
    output.setEncoding("utf8");
    output.on("data", (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) inbox.push(JSON.parse(line) as JsonRpcMessage);
      }
    });

    const cmd = createAcpSubcommand({
      input,
      output,
      registry: createToolRegistry(builtInTools),
      providers: new ProviderRegistry(),
      sessions: createSessionStore({ directory: join(dir, "sessions") }),
      config: { ...DEFAULT_CONFIG, model: "deepseek/deepseek-v4.1-flash-1214" },
    });

    const done = cmd.run([], { cwd: dir });

    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
    await waitFor(() => inbox.length >= 1, "initialize reply");
    expect(inbox[0]?.id).toBe(1);
    expect(inbox[0]?.result?.agentInfo?.name).toBe("dirgha");

    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new", params: {} })}\n`);
    await waitFor(() => inbox.length >= 2, "session/new reply");
    expect(typeof inbox[1]?.result?.sessionId).toBe("string");

    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "shutdown" })}\n`);
    await waitFor(() => inbox.length >= 3, "shutdown reply");
    expect(inbox[2]?.result).toEqual({ ok: true });

    expect(await done).toBe(0);
  });
});
