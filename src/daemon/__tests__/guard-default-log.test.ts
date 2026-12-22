/**
 * Default Guard decision log wiring for the daemon server.
 *
 * The daemon server reads stdin and writes stdout through `node:process`
 * bindings captured when `node:process` named exports are first initialized.
 * This suite installs an in-memory stdin getter before dynamically importing
 * any repository module that touches `node:process`, then drives the real
 * JSON-RPC protocol (`session.start` -> `prompt.submit` -> `event.stream`)
 * with a deterministic scripted provider and isolated HOME/identity/workspace.
 */

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { DefaultGuardFixture } from "../../__tests__/fixtures/guard-default-entrypoint.js";
import type { DirghaConfig } from "../../cli/config.js";

const daemonInput = new PassThrough();
let stdinSpy: ReturnType<typeof vi.spyOn>;
let DaemonServer: typeof import("../server.js").DaemonServer;
let createDefaultGuardFixture: typeof import("../../__tests__/fixtures/guard-default-entrypoint.js").createDefaultGuardFixture;
let expectSignedGuardRecord: typeof import("../../__tests__/fixtures/guard-default-entrypoint.js").expectSignedGuardRecord;
let expectUnsignedGuardRecord: typeof import("../../__tests__/fixtures/guard-default-entrypoint.js").expectUnsignedGuardRecord;
let GUARD_TEST_MODEL: string;
let GUARD_TEST_MODEL_PREFIX: string;
let MockProvider: typeof import("../../__tests__/fixtures/mock-provider.js").MockProvider;
let CUSTOM_PROVIDERS: typeof import("../../providers/custom-provider.js").CUSTOM_PROVIDERS;
let ProviderRegistry: typeof import("../../providers/index.js").ProviderRegistry;
let createToolRegistry: typeof import("../../tools/registry.js").createToolRegistry;
let builtInTools: typeof import("../../tools/index.js").builtInTools;
let createSessionStore: typeof import("../../context/session.js").createSessionStore;
let DEFAULT_CONFIG: DirghaConfig;

beforeAll(async () => {
  stdinSpy = vi
    .spyOn(process, "stdin", "get")
    .mockReturnValue(daemonInput as unknown as typeof process.stdin);
  const serverMod = await import("../server.js");
  DaemonServer = serverMod.DaemonServer;
  const fixtureMod = await import(
    "../../__tests__/fixtures/guard-default-entrypoint.js"
  );
  createDefaultGuardFixture = fixtureMod.createDefaultGuardFixture;
  expectSignedGuardRecord = fixtureMod.expectSignedGuardRecord;
  expectUnsignedGuardRecord = fixtureMod.expectUnsignedGuardRecord;
  GUARD_TEST_MODEL = fixtureMod.GUARD_TEST_MODEL;
  GUARD_TEST_MODEL_PREFIX = fixtureMod.GUARD_TEST_MODEL_PREFIX;
  ({ MockProvider } = await import("../../__tests__/fixtures/mock-provider.js"));
  ({ CUSTOM_PROVIDERS } = await import(
    "../../providers/custom-provider.js"
  ));
  ({ ProviderRegistry } = await import("../../providers/index.js"));
  ({ createToolRegistry } = await import("../../tools/registry.js"));
  ({ builtInTools } = await import("../../tools/index.js"));
  ({ createSessionStore } = await import("../../context/session.js"));
  ({ DEFAULT_CONFIG } = await import("../../cli/config.js"));
});

afterAll(() => {
  daemonInput.removeAllListeners();
  stdinSpy.mockRestore();
});

const fixtures: DefaultGuardFixture[] = [];

afterEach(() => {
  daemonInput.removeAllListeners("data");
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
    ]) as unknown as Parameters<typeof CUSTOM_PROVIDERS.set>[1],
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

function parseLines(lines: string[]): JsonRpcMessage[] {
  return lines
    .join("")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as JsonRpcMessage);
}

async function waitFor(
  predicate: () => boolean,
  label: string,
  timeoutMs = 15_000,
): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await new Promise((resolve) => setImmediate(resolve));
}

interface DaemonHarness {
  lines: string[];
  request: (id: number, method: string, params?: Record<string, unknown>) => void;
  waitForResponse: (id: number) => Promise<JsonRpcMessage>;
  waitForNotification: (
    predicate: (message: JsonRpcMessage) => boolean,
    label: string,
  ) => Promise<JsonRpcMessage>;
  close: () => void;
}

function startServer(f: DefaultGuardFixture): DaemonHarness {
  const lines: string[] = [];
  const stdoutSpy = vi
    .spyOn(process.stdout, "write")
    .mockImplementation((chunk: unknown) => {
      lines.push(String(chunk));
      return true;
    });
  const config: DirghaConfig = {
    ...DEFAULT_CONFIG,
    model: GUARD_TEST_MODEL,
    cheapModel: GUARD_TEST_MODEL,
    summaryModel: GUARD_TEST_MODEL,
    maxTurns: 2,
    skills: { enabled: false },
  };
  const server = new DaemonServer({
    registry: createToolRegistry(builtInTools),
    providers: new ProviderRegistry(),
    sessions: createSessionStore({
      directory: join(f.home, ".dirgha", "sessions"),
    }),
    config,
    cwd: f.cwd,
  });
  server.start();
  return {
    lines,
    request(id, method, params) {
      daemonInput.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
      );
    },
    async waitForResponse(id: number): Promise<JsonRpcMessage> {
      await waitFor(
        () => parseLines(lines).some((m) => m.id === id && !m.method),
        `response ${id}`,
      );
      const found = parseLines(lines).find((m) => m.id === id && !m.method);
      if (!found) throw new Error(`response ${id} disappeared`);
      return found;
    },
    async waitForNotification(
      predicate: (message: JsonRpcMessage) => boolean,
      label: string,
    ): Promise<JsonRpcMessage> {
      await waitFor(
        () => parseLines(lines).some((m) => m.method && predicate(m)),
        label,
      );
      const found = parseLines(lines).find((m) => m.method && predicate(m));
      if (!found) throw new Error(`${label} disappeared`);
      return found;
    },
    close() {
      stdoutSpy.mockRestore();
    },
  };
}

async function runPrompt(
  f: DefaultGuardFixture,
  harness: DaemonHarness,
): Promise<string> {
  harness.request(1, "session.start", {});
  const started = await harness.waitForResponse(1);
  expect(started.error).toBeUndefined();
  const sessionId = String(started.result?.sessionId ?? "");
  expect(sessionId.length).toBeGreaterThan(0);

  harness.request(2, "prompt.submit", {
    sessionId,
    prompt: "read notes.txt",
  });
  const submitted = await harness.waitForResponse(2);
  expect(submitted.error).toBeUndefined();
  await harness.waitForNotification(
    (message) =>
      message.method === "event.stream" &&
      (message.params?.event as { type?: string } | undefined)?.type ===
        "agent_end",
    "agent_end event",
  );
  return sessionId;
}

describe("DaemonServer default Guard decision log", () => {
  it("records a signed guard.decision receipt for a tool call", async () => {
    const f = fixture();
    registerProvider();
    const harness = startServer(f);
    try {
      await runPrompt(f, harness);
      expectSignedGuardRecord(f, {
        tool: "fs_read",
        action: "read",
        effect: "allow",
      });
    } finally {
      harness.close();
    }
  });

  it("writes an unsigned record when no signing identity exists", async () => {
    const f = fixture({ signed: false });
    registerProvider();
    const harness = startServer(f);
    try {
      await runPrompt(f, harness);
      expectUnsignedGuardRecord(f, {
        tool: "fs_read",
        action: "read",
        effect: "allow",
      });
    } finally {
      harness.close();
    }
  });

  it("fails closed on malformed signing identity and returns a JSON-RPC error", async () => {
    const f = fixture({ signed: false });
    mkdirSync(f.identityDir, { recursive: true });
    writeFileSync(
      join(f.identityDir, "private-keys.json"),
      JSON.stringify({ schema: "wrong", keys: {} }),
      "utf8",
    );
    registerProvider();
    const harness = startServer(f);
    try {
      harness.request(1, "session.start", {});
      const started = await harness.waitForResponse(1);
      const sessionId = String(started.result?.sessionId ?? "");
      harness.request(2, "prompt.submit", {
        sessionId,
        prompt: "read notes.txt",
      });
      const submitted = await harness.waitForResponse(2);
      expect(submitted.error).toBeDefined();
      expect(submitted.error?.message).toContain(
        "invalid private-keys.json schema",
      );
      expect(f.text()).toBe("");
    } finally {
      harness.close();
    }
  });
});
