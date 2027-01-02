/**
 * `dirgha ask` flag validation and exit codes.
 *
 * Ask used to ignore unknown flags (so `--output-format json` silently ran
 * text mode), accept a non-numeric `--max-turns` and an arbitrary `--mode`,
 * and return 1 for usage and provider errors while every other headless verb
 * returns 2 for usage. These tests pin the validated surface; no network or
 * model call is made.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askSubcommand } from "../subcommands/ask.js";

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

const API_KEY_ENVS = [
  "DEEPSEEK_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENROUTER_API_KEY",
  "GEMINI_API_KEY",
  "GROQ_API_KEY",
  "NVIDIA_API_KEY",
] as const;

describe("dirgha ask flag validation and exit codes", () => {
  const saved: Record<string, string | undefined> = {};
  const roots: string[] = [];
  let cwd: string;

  beforeEach(() => {
    for (const name of API_KEY_ENVS) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
    cwd = mkdtempSync(join(tmpdir(), "dirgha-ask-flags-"));
    roots.push(cwd);
  });

  afterEach(() => {
    for (const name of API_KEY_ENVS) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    while (roots.length > 0) {
      rmSync(roots.pop()!, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
  });

  it("rejects a missing prompt with usage on stderr and exit 2", async () => {
    const { code, out, err } = await capture(() =>
      askSubcommand.run([], { cwd }),
    );
    expect(code).toBe(2);
    expect(out).toBe("");
    expect(err).toContain("usage: dirgha ask");
  });

  it("rejects unknown flags instead of silently ignoring them", async () => {
    const outputFormat = await capture(() =>
      askSubcommand.run(["--output-format", "json", "hi"], { cwd }),
    );
    expect(outputFormat.code).toBe(2);
    expect(outputFormat.out).toBe("");
    expect(outputFormat.err).toContain("unsupported option(s) --output-format");
    expect(outputFormat.err).toContain(
      'dirgha run "<prompt>" --output-format json',
    );

    const typo = await capture(() =>
      askSubcommand.run(["--modle", "x", "hi"], { cwd }),
    );
    expect(typo.code).toBe(2);
    expect(typo.err).toContain("unsupported option(s) --modle");
  });

  it("validates --max-turns, --mode and --cwd as usage errors (exit 2)", async () => {
    const turns = await capture(() =>
      askSubcommand.run(["--max-turns", "abc", "hi"], { cwd }),
    );
    expect(turns.code).toBe(2);
    expect(turns.err).toContain("--max-turns must be a positive integer");

    const zeroTurns = await capture(() =>
      askSubcommand.run(["--max-turns", "0", "hi"], { cwd }),
    );
    expect(zeroTurns.code).toBe(2);
    expect(zeroTurns.err).toContain("--max-turns must be a positive integer");

    const mode = await capture(() =>
      askSubcommand.run(["--mode", "bogus", "hi"], { cwd }),
    );
    expect(mode.code).toBe(2);
    expect(mode.err).toContain("invalid --mode");

    const missingCwd = await capture(() =>
      askSubcommand.run(["--cwd", join(cwd, "does-not-exist"), "hi"], { cwd }),
    );
    expect(missingCwd.code).toBe(2);
    expect(missingCwd.err).toContain("--cwd: directory does not exist");
  });

  it("--help lists every flag ask accepts", async () => {
    const { code, out, err } = await capture(() =>
      askSubcommand.run(["--help"], { cwd }),
    );
    expect(code).toBe(0);
    expect(err).toBe("");
    for (const flag of [
      "--model",
      "--system",
      "--mode",
      "--max-turns",
      "--cwd",
      "--max-identical-refusals",
      "--max-identical-errors",
      "--max-repeated-tool-calls",
      "--max-identical-content-repeats",
      "--max-turns-without-progress",
      "--max-no-progress-turns",
      "--provider-timeout-ms",
      "--no-mcp",
      "--lsp",
      "--no-lsp",
      "--json",
    ]) {
      expect(out).toContain(flag);
    }
  });

  it("returns 2 with a provider error, and a json error event in --json mode, when the key is missing", async () => {
    const plain = await capture(() =>
      askSubcommand.run(["--no-mcp", "--no-lsp", "hi"], { cwd }),
    );
    expect(plain.code).toBe(2);
    expect(plain.out).toBe("");
    expect(plain.err).toContain("[ask]");
    expect(plain.err).toContain("DEEPSEEK_API_KEY is required");
    expect(plain.err).toContain("dirgha setup");

    const json = await capture(() =>
      askSubcommand.run(["--no-mcp", "--no-lsp", "--json", "hi"], { cwd }),
    );
    expect(json.code).toBe(2);
    expect(json.err).toBe("");
    const events = json.out
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as { type: string; message?: string; reason?: string });
    const error = events.find((event) => event.type === "error");
    expect(error).toBeDefined();
    expect(error?.reason).toBe("provider");
    expect(error?.message).toContain("DEEPSEEK_API_KEY is required");
  });

  it("uses stored-provider remediation instead of the first-run hint", async () => {
    process.env.OPENROUTER_API_KEY = "test-not-a-real-key";
    const result = await capture(() =>
      askSubcommand.run(
        ["--no-mcp", "--no-lsp", "--model", "deepseek-v4-pro", "hi"],
        { cwd },
      ),
    );
    expect(result.code).toBe(2);
    expect(result.out).toBe("");
    expect(result.err).toContain("DEEPSEEK_API_KEY is required");
    expect(result.err).toContain("Stored keys: OPENROUTER_API_KEY");
    expect(result.err).not.toContain("New to Dirgha?");
  });
});
