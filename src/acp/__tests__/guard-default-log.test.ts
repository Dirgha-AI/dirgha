/**
 * Default Guard decision log wiring for the ACP server.
 *
 * Drives the real `AcpServer` over an in-memory JSON-RPC transport with a
 * deterministic scripted provider and an isolated HOME/identity/workspace.
 * Proves the server's default log records each tool call and signs
 * `guard.decision` receipts when a local identity key exists; without one it
 * writes unsigned hash-chained records.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  createDefaultGuardFixture,
  expectSignedGuardRecord,
  expectUnsignedGuardRecord,
  GUARD_TEST_MODEL,
  GUARD_TEST_MODEL_PREFIX,
  type DefaultGuardFixture,
} from "../../__tests__/fixtures/guard-default-entrypoint.js";
import { MockProvider } from "../../__tests__/fixtures/mock-provider.js";
import {
  CUSTOM_PROVIDERS,
  type CustomProvider,
} from "../../providers/custom-provider.js";
import { ProviderRegistry } from "../../providers/index.js";
import { createToolRegistry } from "../../tools/registry.js";
import { builtInTools } from "../../tools/index.js";
import { createSessionStore } from "../../context/session.js";
import { DEFAULT_CONFIG, type DirghaConfig } from "../../cli/config.js";
import { AcpServer } from "../server.js";

const fixtures: DefaultGuardFixture[] = [];

afterEach(() => {
  CUSTOM_PROVIDERS.delete(GUARD_TEST_MODEL_PREFIX);
  while (fixtures.length > 0) {
    fixtures.pop()!.restore();
  }
});

function fixture(opts: { signed?: boolean } = {}): DefaultGuardFixture {
  const created = createDefaultGuardFixture(opts);
  fixtures.push(created);
  return created;
}

function registerProvider(): void {
  CUSTOM_PROVIDERS.set(
    GUARD_TEST_MODEL_PREFIX,
    new MockProvider([
      { type: "tool_use", name: "fs_read", input: { path: "notes.txt" } },
      { type: "text", content: "read notes" },
    ]) as unknown as CustomProvider,
  );
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

class FakeIdeClient {
  private readonly queue: JsonRpcMessage[] = [];
  private readonly waiters: Array<(message: JsonRpcMessage) => void> = [];
  private buffer = "";
  private nextId = 1;

  constructor(
    private readonly input: PassThrough,
    private readonly output: PassThrough,
  ) {
    this.output.setEncoding("utf8");
    this.output.on("data", (chunk: string) => {
      this.buffer += chunk;
      let newline: number;
      while ((newline = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, newline).trim();
        this.buffer = this.buffer.slice(newline + 1);
        if (!line) continue;
        const message = JSON.parse(line) as JsonRpcMessage;
        const waiter = this.waiters.shift();
        if (waiter) waiter(message);
        else this.queue.push(message);
      }
    });
  }

  send(message: JsonRpcMessage): void {
    this.input.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  request(method: string, params?: Record<string, unknown>): number {
    const id = this.nextId++;
    this.send({ id, method, params });
    return id;
  }

  async next(timeoutMs = 15_000): Promise<JsonRpcMessage> {
    const queued = this.queue.shift();
    if (queued) return queued;
    return new Promise<JsonRpcMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error("FakeIdeClient: timed out waiting for a message"));
      }, timeoutMs);
      const waiter = (message: JsonRpcMessage): void => {
        clearTimeout(timer);
        resolve(message);
      };
      this.waiters.push(waiter);
    });
  }

  async responseFor(
    id: number,
    timeoutMs = 15_000,
  ): Promise<JsonRpcMessage & { notifications: JsonRpcMessage[] }> {
    const notifications: JsonRpcMessage[] = [];
    for (;;) {
      const message = await this.next(timeoutMs);
      if (message.id === id && !message.method) {
        return { ...message, notifications };
      }
      notifications.push(message);
    }
  }

  async call(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<JsonRpcMessage & { notifications: JsonRpcMessage[] }> {
    const id = this.request(method, params);
    return this.responseFor(id);
  }
}

interface Harness {
  ide: FakeIdeClient;
  input: PassThrough;
  server: AcpServer;
  close: () => Promise<void>;
}

async function startServer(f: DefaultGuardFixture): Promise<Harness> {
  const input = new PassThrough();
  const output = new PassThrough();
  const ide = new FakeIdeClient(input, output);
  const config: DirghaConfig = {
    ...DEFAULT_CONFIG,
    model: GUARD_TEST_MODEL,
    cheapModel: GUARD_TEST_MODEL,
    summaryModel: GUARD_TEST_MODEL,
    maxTurns: 2,
    skills: { enabled: false },
  };
  const server = new AcpServer({
    registry: createToolRegistry(builtInTools),
    providers: new ProviderRegistry(),
    sessions: createSessionStore({
      directory: join(f.home, ".dirgha", "sessions"),
    }),
    config,
    cwd: f.cwd,
    input,
    output,
    requestTimeoutMs: 15_000,
  });
  server.start();
  return {
    ide,
    input,
    server,
    close: async (): Promise<void> => {
      input.end();
      await server.close();
    },
  };
}

async function runPrompt(ide: FakeIdeClient): Promise<void> {
  const init = await ide.call("initialize", {
    protocolVersion: 1,
    clientInfo: { name: "guard-test-ide", version: "1.0.0" },
  });
  expect(init.error).toBeUndefined();

  const created = await ide.call("session/new", {
    cwd: "/tmp/project",
    mcpServers: [],
  });
  expect(created.error).toBeUndefined();
  const sessionId = String(created.result?.sessionId ?? "");
  expect(sessionId.length).toBeGreaterThan(0);

  const prompt = await ide.call("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "read notes.txt" }],
  });
  expect(prompt.error).toBeUndefined();
}

describe("AcpServer default Guard decision log", () => {
  it("records a signed guard.decision receipt for a tool call", async () => {
    const f = fixture();
    registerProvider();
    const harness = await startServer(f);
    try {
      await runPrompt(harness.ide);
      expectSignedGuardRecord(f, {
        tool: "fs_read",
        action: "read",
        effect: "allow",
      });
    } finally {
      await harness.close();
    }
  });

  it("writes an unsigned record when no signing identity exists", async () => {
    const f = fixture({ signed: false });
    registerProvider();
    const harness = await startServer(f);
    try {
      await runPrompt(harness.ide);
      expectUnsignedGuardRecord(f, {
        tool: "fs_read",
        action: "read",
        effect: "allow",
      });
    } finally {
      await harness.close();
    }
  });

  it("fails closed on malformed signing identity before running the prompt", async () => {
    const f = fixture({ signed: false });
    mkdirSync(f.identityDir, { recursive: true });
    writeFileSync(
      join(f.identityDir, "private-keys.json"),
      JSON.stringify({ schema: "wrong", keys: {} }),
      "utf8",
    );
    registerProvider();
    const harness = await startServer(f);
    try {
      const init = await harness.ide.call("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "guard-test-ide", version: "1.0.0" },
      });
      expect(init.error).toBeUndefined();
      const created = await harness.ide.call("session/new", {
        cwd: "/tmp/project",
        mcpServers: [],
      });
      expect(created.error).toBeUndefined();
      const sessionId = String(created.result?.sessionId ?? "");
      const prompt = await harness.ide.call("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "read notes.txt" }],
      });
      expect(prompt.error).toBeDefined();
      expect(prompt.error?.message).toContain(
        "invalid private-keys.json schema",
      );
      expect(f.text()).toBe("");
    } finally {
      await harness.close();
    }
  });
});
