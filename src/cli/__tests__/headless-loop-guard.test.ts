/**
 * Loop-guard behaviour in headless `ask`: a normal test-fix-retest loop (the
 * same failing command run again after an edit, with different error text)
 * must not abort under the default thresholds, while an explicit
 * `--max-identical-refusals` / `--max-identical-errors` override still trips
 * the guard on a true loop.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { askSubcommand } from "../subcommands/ask.js";
import { runSubcommand } from "../subcommands/run.js";
import { MockProvider, type ScriptStep } from "../../__tests__/fixtures/mock-provider.js";
import {
  createDefaultGuardFixture,
  type DefaultGuardFixture,
} from "../../__tests__/fixtures/guard-default-entrypoint.js";
import {
  CUSTOM_PROVIDERS,
  type CustomProvider,
} from "../../providers/custom-provider.js";

const fixtures: DefaultGuardFixture[] = [];

const FAIL_SCRIPT = `import { readFileSync, writeFileSync, existsSync } from "node:fs";
const n = existsSync("fail-count.txt") ? Number(readFileSync("fail-count.txt", "utf8")) + 1 : 1;
writeFileSync("fail-count.txt", String(n));
console.error(\`failure #\${n}: assertion \${n} failed\`);
process.exit(1);
`;

function fixture(): DefaultGuardFixture {
  const f = createDefaultGuardFixture();
  fixtures.push(f);
  writeFileSync(join(f.cwd, "fail.mjs"), FAIL_SCRIPT, "utf8");
  return f;
}

function registerProvider(prefix: string, steps: ScriptStep[]): void {
  CUSTOM_PROVIDERS.set(
    prefix,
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

function parseEvents(text: string): Array<{ type: string; pattern?: string; stopReason?: string }> {
  return text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as { type: string; pattern?: string; stopReason?: string });
}

const TEST_FIX_RETEST_STEPS: ScriptStep[] = [
  { type: "tool_use", name: "shell", input: { command: "node fail.mjs" } },
  { type: "tool_use", name: "fs_write", input: { path: "fix.txt", content: "attempt 1" } },
  { type: "tool_use", name: "shell", input: { command: "node fail.mjs" } },
  { type: "tool_use", name: "fs_write", input: { path: "fix.txt", content: "attempt 2" } },
  { type: "tool_use", name: "shell", input: { command: "node fail.mjs" } },
  { type: "text", content: "done" },
];

afterEach(() => {
  CUSTOM_PROVIDERS.delete("looptest");
  while (fixtures.length > 0) fixtures.pop()!.restore();
  vi.restoreAllMocks();
});

describe("headless ask loop guard", () => {
  it("completes a test-fix-retest loop under the default thresholds", async () => {
    const f = fixture();
    registerProvider("looptest", TEST_FIX_RETEST_STEPS);
    const { code, out, err } = await capture(() =>
      askSubcommand.run(
        [
          "--cwd",
          f.cwd,
          "-m",
          "looptest/mock",
          "--no-lsp",
          "--no-mcp",
          "--json",
          "fix the failing test",
        ],
        { cwd: f.cwd },
      ),
    );
    expect(err).toBe("");
    expect(code).toBe(0);
    const events = parseEvents(out);
    expect(events.some((e) => e.type === "loop_detected")).toBe(false);
    const end = events.find((e) => e.type === "agent_end");
    expect(end?.stopReason).toBe("end_turn");
    const shellStarts = events.filter(
      (e) => e.type === "tool_exec_start" && (e as { name?: string }).name === "shell",
    );
    expect(shellStarts).toHaveLength(3);
  });

  it("aborts the same loop when --max-identical-refusals is lowered to 2", async () => {
    const f = fixture();
    registerProvider("looptest", TEST_FIX_RETEST_STEPS);
    const { code, out } = await capture(() =>
      askSubcommand.run(
        [
          "--cwd",
          f.cwd,
          "-m",
          "looptest/mock",
          "--no-lsp",
          "--no-mcp",
          "--max-identical-refusals",
          "2",
          "--json",
          "fix the failing test",
        ],
        { cwd: f.cwd },
      ),
    );
    expect(code).toBe(0);
    const events = parseEvents(out);
    const loop = events.find((e) => e.type === "loop_detected");
    expect(loop?.pattern).toBe("repeated_refusal");
    const end = events.find((e) => e.type === "agent_end");
    expect(end?.stopReason).toBe("loop");
  });

  it("trips repeated_error when the same error text repeats and --max-identical-errors is set", async () => {
    const f = fixture();
    writeFileSync(
      join(f.cwd, "same-fail.mjs"),
      "console.error('same failure text'); process.exit(1);\n",
      "utf8",
    );
    registerProvider("looptest", [
      { type: "tool_use", name: "shell", input: { command: "node same-fail.mjs" } },
      { type: "tool_use", name: "fs_write", input: { path: "fix.txt", content: "attempt 1" } },
      { type: "tool_use", name: "shell", input: { command: "node same-fail.mjs" } },
      { type: "text", content: "done" },
    ]);
    const { code, out } = await capture(() =>
      askSubcommand.run(
        [
          "--cwd",
          f.cwd,
          "-m",
          "looptest/mock",
          "--no-lsp",
          "--no-mcp",
          "--max-identical-errors",
          "2",
          "--json",
          "fix the failing test",
        ],
        { cwd: f.cwd },
      ),
    );
    expect(code).toBe(0);
    const events = parseEvents(out);
    const loop = events.find((e) => e.type === "loop_detected");
    expect(loop?.pattern).toBe("repeated_error");
  });

  it("rejects invalid loop-guard and timeout flag values", async () => {
    const f = fixture();
    const ask = await capture(() =>
      askSubcommand.run(
        ["--cwd", f.cwd, "--max-identical-refusals", "0", "hi"],
        { cwd: f.cwd },
      ),
    );
    expect(ask.code).toBe(1);
    expect(ask.err).toContain("--max-identical-refusals must be a positive integer");

    const askTimeout = await capture(() =>
      askSubcommand.run(
        ["--cwd", f.cwd, "--provider-timeout-ms", "abc", "hi"],
        { cwd: f.cwd },
      ),
    );
    expect(askTimeout.code).toBe(1);
    expect(askTimeout.err).toContain("--provider-timeout-ms must be a positive integer");

    const run = await capture(() =>
      runSubcommand.run(
        ["--cwd", f.cwd, "--max-identical-errors", "0", "hi"],
        { cwd: f.cwd },
      ),
    );
    expect(run.code).toBe(2);
    expect(run.err).toContain("--max-identical-errors must be a positive integer");
  });
});
