/**
 * Default Guard decision log wiring for the `src/cli/main.ts` entry point.
 *
 * Runs the real top-level `main()` one-shot path once per test (with a fresh
 * module registry), isolated HOME/workspace/identity/log, a deterministic
 * scripted provider, offline mode and no update check. Proves the CLI entry
 * point constructs its own default Guard decision log, records the tool
 * decision there and signs `guard.decision` receipts when a local identity
 * key exists; without one it writes unsigned hash-chained records.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { PassThrough } from "node:stream";

afterEach(() => {
  vi.restoreAllMocks();
});

async function runMainOnce(signed: boolean): Promise<void> {
  vi.resetModules();
  const {
    createDefaultGuardFixture,
    expectSignedGuardRecord,
    expectUnsignedGuardRecord,
    GUARD_TEST_MODEL,
    GUARD_TEST_MODEL_PREFIX,
  } = await import("../../__tests__/fixtures/guard-default-entrypoint.js");
  const { MockProvider } = await import("../../__tests__/fixtures/mock-provider.js");
  const { CUSTOM_PROVIDERS } = await import("../../providers/custom-provider.js");

  const fixture = createDefaultGuardFixture({ signed });
  const input = new PassThrough();
  const stdinSpy = vi
    .spyOn(process, "stdin", "get")
    .mockReturnValue(input as unknown as typeof process.stdin);

  CUSTOM_PROVIDERS.set(
    GUARD_TEST_MODEL_PREFIX,
    new MockProvider([
      { type: "tool_use", name: "fs_read", input: { path: "notes.txt" } },
      { type: "text", content: "read notes" },
    ]) as unknown as Parameters<typeof CUSTOM_PROVIDERS.set>[1],
  );

  const out: string[] = [];
  const err: string[] = [];
  const stdoutSpy = vi
    .spyOn(process.stdout, "write")
    .mockImplementation((chunk: unknown) => {
      out.push(String(chunk));
      return true;
    });
  const stderrSpy = vi
    .spyOn(process.stderr, "write")
    .mockImplementation((chunk: unknown) => {
      err.push(String(chunk));
      return true;
    });

  const trackedEvents = [
    "uncaughtException",
    "unhandledRejection",
    "SIGTERM",
    "SIGINT",
  ] as const;
  const listenersBefore = new Map<string, Set<(...args: unknown[]) => void>>();
  for (const event of trackedEvents) {
    listenersBefore.set(event, new Set(process.listeners(event)));
  }
  const errorListenersBefore = {
    stdin: new Set(process.stdin.listeners("error")),
    stdout: new Set(process.stdout.listeners("error")),
    stderr: new Set(process.stderr.listeners("error")),
  };

  const origArgv = process.argv;
  const origCwd = process.cwd();
  const origExitCode = process.exitCode;
  process.chdir(fixture.cwd);
  process.env.DIRGHA_OFFLINE = "1";
  process.env.DIRGHA_NO_UPDATE_CHECK = "1";
  process.env.DIRGHA_NO_INK = "1";
  process.argv = [
    "node",
    "dirgha",
    "--offline",
    "--no-lsp",
    "--json",
    "-m",
    GUARD_TEST_MODEL,
    "read notes.txt",
  ];

  const waitFor = async (predicate: () => boolean, label: string): Promise<void> => {
    const started = Date.now();
    while (!predicate()) {
      if (Date.now() - started > 15_000) {
        throw new Error(`timed out waiting for ${label}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  try {
    await import("../main.js");
    await waitFor(
      () =>
        fixture.text() !== "" && out.join("").includes('"type":"agent_end"'),
      "main() guard record and agent_end",
    );
    // Let teardown writes settle before restoring stdout/stderr so no late
    // output leaks into the test runner.
    await new Promise((resolve) => setTimeout(resolve, 250));

    expect(err.join("")).not.toContain("Fatal:");
    expect(out.join("")).toContain('"type":"agent_end"');
    if (signed) {
      expectSignedGuardRecord(fixture, {
        tool: "fs_read",
        action: "read",
        effect: "allow",
      });
    } else {
      expectUnsignedGuardRecord(fixture, {
        tool: "fs_read",
        action: "read",
        effect: "allow",
      });
    }
  } finally {
    process.argv = origArgv;
    process.chdir(origCwd);
    process.exitCode = origExitCode;
    for (const event of trackedEvents) {
      const before = listenersBefore.get(event)!;
      for (const listener of process.listeners(event)) {
        if (!before.has(listener)) process.removeListener(event, listener);
      }
    }
    for (const [stream, before] of [
      [process.stdin, errorListenersBefore.stdin],
      [process.stdout, errorListenersBefore.stdout],
      [process.stderr, errorListenersBefore.stderr],
    ] as const) {
      for (const listener of stream.listeners("error")) {
        if (!before.has(listener)) stream.removeListener("error", listener);
      }
    }
    CUSTOM_PROVIDERS.delete(GUARD_TEST_MODEL_PREFIX);
    fixture.restore();
    stderrSpy.mockRestore();
    stdoutSpy.mockRestore();
    stdinSpy.mockRestore();
  }
}

describe("main() default Guard decision log", () => {
  it("records a signed guard.decision receipt for a tool call", async () => {
    await runMainOnce(true);
  }, 30_000);

  it("writes an unsigned record when no signing identity exists", async () => {
    await runMainOnce(false);
  }, 30_000);
});
