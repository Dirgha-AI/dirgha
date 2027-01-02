/**
 * Default Guard decision log wiring for CLI entry points.
 *
 * Drives the real subcommand handlers and the readline REPL with isolated
 * HOME/workspace/identity directories, deterministic scripted providers and
 * no network calls. Each test proves the entry point constructs its own
 * default Guard decision log, writes the decision there, and either emits a
 * signed `guard.decision` receipt (local identity key present) or an unsigned
 * hash-chained record (no identity key).
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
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
import { MockProvider, type ScriptStep } from "../../__tests__/fixtures/mock-provider.js";
import {
  CUSTOM_PROVIDERS,
  type CustomProvider,
} from "../../providers/custom-provider.js";
import { ProviderRegistry } from "../../providers/index.js";
import { createToolRegistry } from "../../tools/registry.js";
import { builtInTools } from "../../tools/index.js";
import { createSessionStore } from "../../context/session.js";
import { DEFAULT_CONFIG, type DirghaConfig } from "../config.js";
import { askSubcommand } from "../subcommands/ask.js";
import { verifySubcommand } from "../subcommands/verify.js";
import { resumeSubcommand } from "../subcommands/resume.js";
import { runSubcommand } from "../subcommands/run.js";
import { runInteractive } from "../interactive.js";

const fixtures: DefaultGuardFixture[] = [];

afterEach(() => {
  CUSTOM_PROVIDERS.delete(GUARD_TEST_MODEL_PREFIX);
  while (fixtures.length > 0) {
    fixtures.pop()!.restore();
  }
  vi.restoreAllMocks();
});

function fixture(opts: { signed?: boolean } = {}): DefaultGuardFixture {
  const created = createDefaultGuardFixture(opts);
  fixtures.push(created);
  return created;
}

function registerProvider(steps: ScriptStep[]): void {
  CUSTOM_PROVIDERS.set(
    GUARD_TEST_MODEL_PREFIX,
    new MockProvider(steps) as unknown as CustomProvider,
  );
}

async function capture(
  fn: () => Promise<number>,
): Promise<{ code: number; out: string; err: string }> {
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
  try {
    const code = await fn();
    return { code, out: out.join(""), err: err.join("") };
  } finally {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
  }
}

const FS_READ_STEPS: ScriptStep[] = [
  { type: "tool_use", name: "fs_read", input: { path: "notes.txt" } },
  { type: "text", content: "read notes" },
];

async function seedResumeSession(): Promise<string> {
  const id = "guard-entrypoint-resume";
  const store = createSessionStore();
  const session = await store.create(id);
  await session.append({
    type: "message",
    ts: "2026-12-19T00:00:00.000Z",
    message: { role: "user", content: "seed question" },
  });
  await session.append({
    type: "message",
    ts: "2026-12-19T00:00:01.000Z",
    message: { role: "assistant", content: "seed answer" },
  });
  session.close();
  return id;
}

describe("ask default Guard decision log", () => {
  it("records a signed guard.decision receipt for a tool call", async () => {
    const f = fixture();
    registerProvider(FS_READ_STEPS);
    const { code, err } = await capture(() =>
      askSubcommand.run(
        [
          "--cwd",
          f.cwd,
          "-m",
          GUARD_TEST_MODEL,
          "--no-lsp",
          "--json",
          "read notes.txt",
        ],
        { cwd: f.cwd },
      ),
    );
    expect(err).toBe("");
    expect(code).toBe(0);
    expectSignedGuardRecord(f, {
      tool: "fs_read",
      action: "read",
      effect: "allow",
    });
  });

  it("writes an unsigned record when no signing identity exists", async () => {
    const f = fixture({ signed: false });
    registerProvider(FS_READ_STEPS);
    const { code } = await capture(() =>
      askSubcommand.run(
        [
          "--cwd",
          f.cwd,
          "-m",
          GUARD_TEST_MODEL,
          "--no-lsp",
          "--json",
          "read notes.txt",
        ],
        { cwd: f.cwd },
      ),
    );
    expect(code).toBe(0);
    expectUnsignedGuardRecord(f, {
      tool: "fs_read",
      action: "read",
      effect: "allow",
    });
  });

  it("denies a secret read through the installed headless permission engine and receipts the denial", async () => {
    const f = fixture();
    writeFileSync(join(f.cwd, ".env"), "PLACEHOLDER=not-a-secret\n", "utf8");
    registerProvider([
      { type: "tool_use", name: "fs_read", input: { path: ".env" } },
      { type: "text", content: "could not read" },
    ]);
    const { code, err } = await capture(() =>
      askSubcommand.run(
        [
          "--cwd",
          f.cwd,
          "-m",
          GUARD_TEST_MODEL,
          "--no-lsp",
          "--json",
          "read .env",
        ],
        { cwd: f.cwd },
      ),
    );
    expect(err).toBe("");
    expect(code).toBe(0);
    expectSignedGuardRecord(f, {
      tool: "fs_read",
      action: "read",
      effect: "deny",
      reasonIncludes: "secret isolation",
    });
  });
});

describe("verify default Guard decision log", () => {
  it("records a signed guard.decision receipt for a tool call", async () => {
    const f = fixture();
    registerProvider(FS_READ_STEPS);
    const { code, err } = await capture(() =>
      verifySubcommand.run(
        [
          "--cwd",
          f.cwd,
          "-m",
          GUARD_TEST_MODEL,
          "--accept",
          "true",
          "read notes.txt",
        ],
        { cwd: f.cwd },
      ),
    );
    expect(err).toBe("");
    expect(code).toBe(0);
    expectSignedGuardRecord(f, {
      tool: "fs_read",
      action: "read",
      effect: "allow",
    });
  });

  it("writes an unsigned record when no signing identity exists", async () => {
    const f = fixture({ signed: false });
    registerProvider(FS_READ_STEPS);
    const { code } = await capture(() =>
      verifySubcommand.run(
        [
          "--cwd",
          f.cwd,
          "-m",
          GUARD_TEST_MODEL,
          "--accept",
          "true",
          "read notes.txt",
        ],
        { cwd: f.cwd },
      ),
    );
    expect(code).toBe(0);
    expectUnsignedGuardRecord(f, {
      tool: "fs_read",
      action: "read",
      effect: "allow",
    });
  });
});

describe("run default Guard decision log", () => {
  it("records a signed guard.decision receipt through the run subcommand", async () => {
    const f = fixture();
    registerProvider(FS_READ_STEPS);
    const { code, err } = await capture(() =>
      runSubcommand.run(
        [
          "--cwd",
          f.cwd,
          "-m",
          GUARD_TEST_MODEL,
          "--output-format",
          "json",
          "read notes.txt",
        ],
        { cwd: f.cwd },
      ),
    );
    expect(err).toBe("");
    expect(code).toBe(0);
    expectSignedGuardRecord(f, {
      tool: "fs_read",
      action: "read",
      effect: "allow",
    });
  });

  it("writes an unsigned record when no signing identity exists", async () => {
    const f = fixture({ signed: false });
    registerProvider(FS_READ_STEPS);
    const { code } = await capture(() =>
      runSubcommand.run(
        [
          "--cwd",
          f.cwd,
          "-m",
          GUARD_TEST_MODEL,
          "--output-format",
          "json",
          "read notes.txt",
        ],
        { cwd: f.cwd },
      ),
    );
    expect(code).toBe(0);
    expectUnsignedGuardRecord(f, {
      tool: "fs_read",
      action: "read",
      effect: "allow",
    });
  });
});

describe("resume default Guard decision log", () => {
  it("records a signed guard.decision receipt for a tool call", async () => {
    const f = fixture();
    const sessionId = await seedResumeSession();
    registerProvider(FS_READ_STEPS);
    const previousCwd = process.cwd();
    process.chdir(f.cwd);
    try {
      const { code } = await capture(() =>
        resumeSubcommand.run(
          [sessionId, "--model", GUARD_TEST_MODEL, "--json", "read notes.txt"],
          { cwd: f.cwd },
        ),
      );
      expect(code).toBe(0);
      expectSignedGuardRecord(f, {
        tool: "fs_read",
        action: "read",
        effect: "allow",
      });
    } finally {
      process.chdir(previousCwd);
    }
  });

  it("writes an unsigned record when no signing identity exists", async () => {
    const f = fixture({ signed: false });
    const sessionId = await seedResumeSession();
    registerProvider(FS_READ_STEPS);
    const previousCwd = process.cwd();
    process.chdir(f.cwd);
    try {
      const { code } = await capture(() =>
        resumeSubcommand.run(
          [sessionId, "--model", GUARD_TEST_MODEL, "--json", "read notes.txt"],
          { cwd: f.cwd },
        ),
      );
      expect(code).toBe(0);
      expectUnsignedGuardRecord(f, {
        tool: "fs_read",
        action: "read",
        effect: "allow",
      });
    } finally {
      process.chdir(previousCwd);
    }
  });

  it("gates mutating calls in plan mode and receipts the denial", async () => {
    const f = fixture();
    const sessionId = await seedResumeSession();
    registerProvider([
      {
        type: "tool_use",
        name: "fs_write",
        input: { path: "blocked.txt", content: "must not write" },
      },
      { type: "text", content: "done" },
    ]);
    const previousCwd = process.cwd();
    process.chdir(f.cwd);
    try {
      const { code } = await capture(() =>
        resumeSubcommand.run(
          [
            sessionId,
            "--model",
            GUARD_TEST_MODEL,
            "--mode",
            "plan",
            "--json",
            "write blocked.txt",
          ],
          { cwd: f.cwd },
        ),
      );
      expect(code).toBe(0);
      expect(existsSync(join(f.cwd, "blocked.txt"))).toBe(false);
      expectSignedGuardRecord(f, {
        tool: "fs_write",
        action: "write",
        effect: "deny",
        ruleId: "mode-plan",
        reasonIncludes: "plan_mode:",
      });
    } finally {
      process.chdir(previousCwd);
    }
  });

  it("allows a workspace write in a non-TTY resume (headless policy, no approval block)", async () => {
    const f = fixture();
    const sessionId = await seedResumeSession();
    registerProvider([
      {
        type: "tool_use",
        name: "fs_write",
        input: { path: "resumed.txt", content: "resumed ok\n" },
      },
      { type: "text", content: "done" },
    ]);
    const previousCwd = process.cwd();
    process.chdir(f.cwd);
    try {
      const { code, out } = await capture(() =>
        resumeSubcommand.run(
          [sessionId, "--model", GUARD_TEST_MODEL, "--json", "write resumed.txt"],
          { cwd: f.cwd },
        ),
      );
      expect(code).toBe(0);
      expect(out).not.toContain("no approval prompt is available");
      expect(readFileSync(join(f.cwd, "resumed.txt"), "utf8")).toBe("resumed ok\n");
    } finally {
      process.chdir(previousCwd);
    }
  });
});

interface ReplHarness {
  output: () => string;
  feed: (line: string) => Promise<void>;
  close: () => Promise<void>;
}

function countPrompts(output: string): number {
  return output.split("> ").length - 1;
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

async function startRepl(f: DefaultGuardFixture): Promise<ReplHarness> {
  const input = new PassThrough();
  const chunks: string[] = [];
  const stdinSpy = vi
    .spyOn(process, "stdin", "get")
    .mockReturnValue(input as unknown as typeof process.stdin);
  const stdoutSpy = vi
    .spyOn(process.stdout, "write")
    .mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
  const stderrSpy = vi
    .spyOn(process.stderr, "write")
    .mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
  const exitSpy = vi
    .spyOn(process, "exit")
    .mockImplementation((() => undefined) as never);
  const sigintBefore = new Set(process.listeners("SIGINT"));
  const sigtermBefore = new Set(process.listeners("SIGTERM"));

  const config: DirghaConfig = {
    ...DEFAULT_CONFIG,
    model: GUARD_TEST_MODEL,
    cheapModel: GUARD_TEST_MODEL,
    summaryModel: GUARD_TEST_MODEL,
    maxTurns: 2,
    screenReaderMode: true,
    kbAutoInject: false,
    autoMemory: false,
    skills: { enabled: false },
  };
  const sessions = createSessionStore({
    directory: join(f.home, ".dirgha", "sessions"),
  });

  await runInteractive({
    registry: createToolRegistry(builtInTools),
    providers: new ProviderRegistry(),
    sessions,
    config,
    cwd: f.cwd,
  });
  await waitFor(() => countPrompts(chunks.join("")) >= 1, "initial prompt");

  return {
    output: () => chunks.join(""),
    async feed(line: string): Promise<void> {
      const before = countPrompts(chunks.join(""));
      input.write(`${line}\n`);
      await waitFor(
        () => countPrompts(chunks.join("")) >= before + 1,
        `prompt after: ${line}`,
      );
    },
    async close(): Promise<void> {
      input.end();
      await new Promise((resolve) => setImmediate(resolve));
      for (const listener of process.listeners("SIGINT")) {
        if (!sigintBefore.has(listener)) {
          process.removeListener("SIGINT", listener);
        }
      }
      for (const listener of process.listeners("SIGTERM")) {
        if (!sigtermBefore.has(listener)) {
          process.removeListener("SIGTERM", listener);
        }
      }
      exitSpy.mockRestore();
      stderrSpy.mockRestore();
      stdoutSpy.mockRestore();
      stdinSpy.mockRestore();
    },
  };
}

describe("runInteractive (readline REPL) default Guard decision log", () => {
  it("records a signed guard.decision receipt for a tool call", async () => {
    const f = fixture();
    registerProvider(FS_READ_STEPS);
    const repl = await startRepl(f);
    try {
      await repl.feed("read notes.txt");
      expectSignedGuardRecord(f, {
        tool: "fs_read",
        action: "read",
        effect: "allow",
      });
    } finally {
      await repl.close();
    }
  });

  it("writes an unsigned record when no signing identity exists", async () => {
    const f = fixture({ signed: false });
    registerProvider(FS_READ_STEPS);
    const repl = await startRepl(f);
    try {
      await repl.feed("read notes.txt");
      expectUnsignedGuardRecord(f, {
        tool: "fs_read",
        action: "read",
        effect: "allow",
      });
    } finally {
      await repl.close();
    }
  });
});
