import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseFlags } from "../../flags.js";
import { findSubcommand } from "../index.js";
import {
  askSubcommand,
  gateFailureFeedback,
  runGoalLoop,
  type GoalAttemptRecord,
  type GoalGateResult,
} from "../ask.js";

function captureStreams(): { text(): string; errorText(): string; restore(): void } {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const outSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    outChunks.push(String(chunk));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    errChunks.push(String(chunk));
    return true;
  });
  return {
    text: () => outChunks.join(""),
    errorText: () => errChunks.join(""),
    restore: () => {
      outSpy.mockRestore();
      errSpy.mockRestore();
    },
  };
}

const ENV_KEYS = ["HOME", "USERPROFILE", "DIRGHA_MODEL", "DIRGHA_PROFILE"] as const;

let home: string;
let cwd: string;
let savedEnv: Record<string, string | undefined>;

async function runAsk(
  args: string[],
): Promise<{ code: number; text: string; error: string }> {
  const cap = captureStreams();
  const code = await askSubcommand.run(args, { cwd });
  const text = cap.text();
  const error = cap.errorText();
  cap.restore();
  return { code, text, error };
}

/** Fake gate returning the queued results in order (last one repeats). */
function fakeGate(results: GoalGateResult[]): {
  runGate: (attempt: number) => Promise<GoalGateResult>;
  calls: number[];
} {
  const calls: number[] = [];
  return {
    calls,
    runGate: async (attempt: number) => {
      calls.push(attempt);
      return results[Math.min(calls.length - 1, results.length - 1)]!;
    },
  };
}

describe("dirgha ask --goal", () => {
  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    // Hermetic HOME so loadConfig (reached by the invalid-attempts path)
    // never reads the developer's real ~/.dirgha.
    home = mkdtempSync(join(tmpdir(), "dirgha-ask-goal-home-"));
    cwd = mkdtempSync(join(tmpdir(), "dirgha-ask-goal-cwd-"));
    process.env.HOME = home;
    process.env.USERPROFILE = home; // os.homedir() on Windows
    delete process.env.DIRGHA_MODEL;
    delete process.env.DIRGHA_PROFILE;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  it("is registered", () => {
    expect(findSubcommand("ask")?.name).toBe("ask");
  });

  it("--help/-h exit 0 with --goal/--accept usage and zero side effects", async () => {
    const { code, text, error } = await runAsk(["--help"]);
    expect(code).toBe(0);
    expect(error).toBe("");
    expect(text).toContain("dirgha ask");
    expect(text).toContain("--goal");
    expect(text).toContain("--accept");

    const short = await runAsk(["-h"]);
    expect(short.code).toBe(0);
    expect(short.text).toContain("--goal");
    expect(short.text).toContain("--accept");

    expect(existsSync(join(cwd, ".dirgha"))).toBe(false);
  });

  it("--goal without --accept exits 2 with usage on stderr (verify style)", async () => {
    for (const args of [
      ["fix the bug", "--goal"],
      ["--goal", "fix the bug"],
      ["--goal", "fix the bug", "--accept"],
    ]) {
      const { code, text, error } = await runAsk(args);
      expect(code).toBe(2);
      expect(text).toBe("");
      expect(error).toContain("dirgha ask");
      expect(error).toContain("--goal");
      expect(error).toContain("--accept");
    }
  });

  it("--goal is a boolean flag: it does not consume the prompt", () => {
    const { flags, positionals } = parseFlags(["--goal", "fix the bug", "--accept", "npm test"]);
    expect(flags.goal).toBe(true);
    expect(flags.accept).toBe("npm test");
    expect(positionals).toEqual(["fix the bug"]);
  });

  it("invalid --max-attempts with --goal exits 2", async () => {
    const { code, text, error } = await runAsk([
      "fix the bug",
      "--goal",
      "--accept",
      "npm test",
      "--max-attempts",
      "0",
    ]);
    expect(code).toBe(2);
    expect(text).toBe("");
    expect(error).toContain("--max-attempts must be a positive integer (default 3)");
  });

  it("gate passes first try: single attempt, passed, no feedback", async () => {
    const seen: Array<{ attempt: number; feedback: GoalGateResult | null }> = [];
    const { runGate, calls } = fakeGate([{ exit: 0, stdout: "ok\n", stderr: "" }]);
    const records: GoalAttemptRecord[] = [];

    const result = await runGoalLoop({
      maxAttempts: 3,
      runAttempt: async (attempt, feedback) => {
        seen.push({ attempt, feedback });
      },
      runGate,
      onAttempt: (record) => {
        records.push(record);
      },
    });

    expect(result.passed).toBe(true);
    expect(result.attempts).toHaveLength(1);
    expect(result.attempts[0]).toEqual({
      attempt: 1,
      passed: true,
      gateExit: 0,
      gateStdout: "ok\n",
      gateStderr: "",
    });
    expect(seen).toEqual([{ attempt: 1, feedback: null }]);
    expect(calls).toEqual([1]);
    expect(records).toEqual(result.attempts);
  });

  it("gate fails then passes: 2 attempts, failure fed back to attempt 2", async () => {
    const firstGate: GoalGateResult = { exit: 1, stdout: "boom-out\n", stderr: "boom-err\n" };
    const seen: Array<{ attempt: number; feedback: GoalGateResult | null }> = [];
    const { runGate, calls } = fakeGate([
      firstGate,
      { exit: 0, stdout: "fixed\n", stderr: "" },
    ]);

    const result = await runGoalLoop({
      maxAttempts: 3,
      runAttempt: async (attempt, feedback) => {
        seen.push({ attempt, feedback });
      },
      runGate,
    });

    expect(result.passed).toBe(true);
    expect(result.attempts.map((a) => a.gateExit)).toEqual([1, 0]);
    expect(result.attempts.map((a) => a.passed)).toEqual([false, true]);
    expect(seen).toEqual([
      { attempt: 1, feedback: null },
      { attempt: 2, feedback: firstGate },
    ]);
    expect(calls).toEqual([1, 2]);

    // The feedback text the real runner pushes as a user turn.
    const text = gateFailureFeedback(firstGate);
    expect(text).toContain("The acceptance command FAILED (exit 1)");
    expect(text).toContain("boom-out");
    expect(text).toContain("boom-err");
  });

  it("attempts exhausted: passed=false with a record per attempt", async () => {
    const seen: Array<GoalGateResult | null> = [];
    const records: GoalAttemptRecord[] = [];
    const { runGate } = fakeGate([
      { exit: 1, stdout: "no\n", stderr: "" },
      { exit: 2, stdout: "", stderr: "bad\n" },
      { exit: 7, stdout: "", stderr: "" },
    ]);

    const result = await runGoalLoop({
      maxAttempts: 3,
      runAttempt: async (_attempt, feedback) => {
        seen.push(feedback);
      },
      runGate,
      onAttempt: (record) => {
        records.push(record);
      },
    });

    expect(result.passed).toBe(false);
    expect(result.attempts.map((a) => a.attempt)).toEqual([1, 2, 3]);
    expect(result.attempts.map((a) => a.gateExit)).toEqual([1, 2, 7]);
    expect(result.attempts.every((a) => !a.passed)).toBe(true);
    expect(seen.map((f) => f?.exit ?? null)).toEqual([null, 1, 2]);
    expect(records).toEqual(result.attempts);
  });
});
