/**
 * Regression tests: a turn's assistant and tool messages are persisted by the
 * kernel loop once, never again by the CLI entry points that call it.
 *
 * Before this fix `run`, `resume`, the readline REPL and the Ink TUI each
 * re-appended `result.messages` after the loop returned, so every resumed
 * session carried two copies of every turn.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  createDefaultGuardFixture,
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

function fixture(): DefaultGuardFixture {
  const created = createDefaultGuardFixture();
  fixtures.push(created);
  return created;
}

function registerProvider(steps: ScriptStep[]): void {
  CUSTOM_PROVIDERS.set(
    GUARD_TEST_MODEL_PREFIX,
    new MockProvider(steps) as unknown as CustomProvider,
  );
}

const READ_STEPS: ScriptStep[] = [
  { type: "tool_use", name: "fs_read", input: { path: "notes.txt" } },
  { type: "text", content: "read notes" },
];

interface PersistedMessage {
  role: string;
  content: unknown;
}

function messageEntries(home: string): Array<{ session: string; message: PersistedMessage }> {
  const dir = join(home, ".dirgha", "sessions");
  let files: string[] = [];
  try {
    files = readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
  } catch {
    return [];
  }
  const entries: Array<{ session: string; message: PersistedMessage }> = [];
  for (const file of files) {
    const raw = readFileSync(join(dir, file), "utf8");
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      let parsed: { type?: string; message?: PersistedMessage };
      try {
        parsed = JSON.parse(line) as { type?: string; message?: PersistedMessage };
      } catch {
        continue;
      }
      if (parsed.type === "message" && parsed.message) {
        entries.push({ session: file, message: parsed.message });
      }
    }
  }
  return entries;
}

async function waitForEntries(
  home: string,
  label: string,
  predicate: (entries: Array<{ session: string; message: PersistedMessage }>) => boolean,
  timeoutMs = 10_000,
): Promise<Array<{ session: string; message: PersistedMessage }>> {
  const started = Date.now();
  for (;;) {
    const entries = messageEntries(home);
    if (predicate(entries)) return entries;
    if (Date.now() - started > timeoutMs) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function textOf(message: PersistedMessage): string {
  return JSON.stringify(message.content);
}

describe("a turn is persisted once", () => {
  it("run persists each assistant and tool message exactly once", async () => {
    const f = fixture();
    registerProvider(READ_STEPS);
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const code = await runSubcommand.run(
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
      );
      expect(code).toBe(0);
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
    }
    const entries = await waitForEntries(f.home, "run turn", (list) =>
      list.some((e) => e.message.role === "assistant" && textOf(e.message).includes("read notes")),
    );
    const messages = entries.map((e) => e.message);
    expect(messages).toHaveLength(4);
    expect(messages.filter((m) => m.role === "user" && textOf(m).includes("tool_result"))).toHaveLength(1);
    expect(messages.filter((m) => m.role === "assistant")).toHaveLength(2);
    expect(messages.filter((m) => textOf(m).includes('"read notes"'))).toHaveLength(1);
  });

  it("resume persists only the new turn's messages once", async () => {
    const f = fixture();
    const store = createSessionStore();
    const id = "persist-once-resume";
    const seeded = await store.create(id);
    await seeded.append({
      type: "message",
      ts: "2026-12-19T00:00:00.000Z",
      message: { role: "user", content: "seed question" },
    });
    await seeded.append({
      type: "message",
      ts: "2026-12-19T00:00:01.000Z",
      message: { role: "assistant", content: "seed answer" },
    });
    seeded.close();
    registerProvider(READ_STEPS);
    const previousCwd = process.cwd();
    process.chdir(f.cwd);
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const code = await resumeSubcommand.run(
        [id, "--model", GUARD_TEST_MODEL, "--json", "read notes.txt"],
        { cwd: f.cwd },
      );
      expect(code).toBe(0);
    } finally {
      process.chdir(previousCwd);
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
    }
    const entries = await waitForEntries(f.home, "resume turn", (list) =>
      list.some((e) => e.message.role === "assistant" && textOf(e.message).includes("read notes")),
    );
    const messages = entries.map((e) => e.message);
    expect(messages).toHaveLength(6);
    expect(messages.filter((m) => textOf(m).includes("seed question"))).toHaveLength(1);
    expect(messages.filter((m) => textOf(m).includes("seed answer"))).toHaveLength(1);
    expect(messages.filter((m) => m.role === "user" && textOf(m).includes("tool_result"))).toHaveLength(1);
    expect(messages.filter((m) => textOf(m).includes('"read notes"'))).toHaveLength(1);
    expect(messages.filter((m) => m.role === "assistant")).toHaveLength(3);
  });

  it("the readline REPL persists each message of a turn once", async () => {
    const f = fixture();
    registerProvider(READ_STEPS);
    const input = new PassThrough();
    const chunks: string[] = [];
    const stdinSpy = vi
      .spyOn(process, "stdin", "get")
      .mockReturnValue(input as unknown as typeof process.stdin);
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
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
    try {
      await runInteractive({
        registry: createToolRegistry(builtInTools),
        providers: new ProviderRegistry(),
        sessions,
        config,
        cwd: f.cwd,
      });
      const prompts = () => chunks.join("").split("> ").length - 1;
      const started = Date.now();
      while (prompts() < 1) {
        if (Date.now() - started > 10_000) throw new Error("timed out waiting for prompt");
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      input.write("read notes.txt\n");
      const entries = await waitForEntries(f.home, "REPL turn", (list) =>
        list.some((e) => e.message.role === "assistant" && textOf(e.message).includes("read notes")),
      );
      const messages = entries.map((e) => e.message);
      expect(messages).toHaveLength(4);
      expect(messages.filter((m) => m.role === "user" && textOf(m).includes("tool_result"))).toHaveLength(1);
      expect(messages.filter((m) => m.role === "assistant")).toHaveLength(2);
      expect(messages.filter((m) => textOf(m).includes('"read notes"'))).toHaveLength(1);
    } finally {
      input.end();
      await new Promise((resolve) => setImmediate(resolve));
      for (const listener of process.listeners("SIGINT")) {
        if (!sigintBefore.has(listener)) process.removeListener("SIGINT", listener);
      }
      for (const listener of process.listeners("SIGTERM")) {
        if (!sigtermBefore.has(listener)) process.removeListener("SIGTERM", listener);
      }
      exitSpy.mockRestore();
      stderrSpy.mockRestore();
      stdoutSpy.mockRestore();
      stdinSpy.mockRestore();
    }
  });
});
