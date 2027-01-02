/**
 * Canonical CLI exit-code contract, proven by execution (docs/EXIT-CODES.md).
 *
 * Every case spawns the real launcher (`bin/dirgha.mjs`, the same pattern as
 * `bin/dirgha.test.mjs`) so the observed code is the one a shell or an agent
 * actually receives — including the launcher's own fast paths for `--help`,
 * `--version` and `demo`, which never reach `dist/cli/main.js`.
 *
 * Hermetic by construction: an isolated HOME, NO_COLOR, the startup update
 * check disabled, and provider API keys stripped from the child env. Every
 * path exercised here exits before any model or network call, so the suite
 * stays deterministic offline.
 *
 * Prerequisite: a built `dist/`. Like `bin/dirgha.test.mjs`, this suite
 * tests the shipped launcher, and an unbuilt checkout makes the launcher
 * refuse most verbs with exit 1 ("TypeScript CLI is not built") — a
 * different contract. Run `npm run build` first.
 *
 * Location note: this lives in `src/cli/__tests__/` (vitest, hermetic-home
 * setup, serial files) rather than `bin/exit-codes.test.mjs` (node --test)
 * because the contract under test is `src/cli/main.ts` behaviour observed
 * through the launcher, and the vitest offline config is the suite the
 * repo runs by default (`npm test`).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const cliPath = join(repoRoot, "bin", "dirgha.mjs");

const sandboxHome = mkdtempSync(join(tmpdir(), "dirgha-exit-home-"));

const STRIPPED_ENV = [
  "OPENROUTER_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "DEEPSEEK_API_KEY",
  "GROQ_API_KEY",
  "NVIDIA_API_KEY",
  "XAI_API_KEY",
  "MISTRAL_API_KEY",
  "FIREWORKS_API_KEY",
  "TOGETHER_API_KEY",
  "DIRGHA_SESSION_ID",
  "DIRGHA_SANDBOX_MODE",
  "DIRGHA_SANDBOX_NETWORK",
  "DIRGHA_MODE",
  "DIRGHA_DEMO_GATE_PATH",
] as const;

function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: sandboxHome,
    USERPROFILE: sandboxHome,
    NO_COLOR: "1",
    DIRGHA_NO_UPDATE_CHECK: "1",
  };
  for (const name of STRIPPED_ENV) delete env[name];
  return env;
}

function run(args: string[], input = "") {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    encoding: "utf8",
    cwd: repoRoot,
    timeout: 15_000,
    env: childEnv(),
    input,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

describe("CLI exit-code contract (executed through bin/dirgha.mjs)", () => {
  beforeAll(() => {
    expect(
      existsSync(join(repoRoot, "dist", "cli", "main.js")),
      "dist/cli/main.js is missing — run `npm run build` before this suite (see docs/EXIT-CODES.md)",
    ).toBe(true);
  });

  afterAll(() => {
    rmSync(sandboxHome, { recursive: true, force: true });
  });

  it("--help exits 0 and prints usage", () => {
    const { status, stdout, stderr } = run(["--help"]);
    expect(status).toBe(0);
    expect(stdout).toContain("Usage:");
    expect(stdout).toMatch(/--log-level <level>\s+.*DEBUG \| INFO \| WARN \| ERROR/);
    expect(stdout).toMatch(/--print-logs\s+.*stderr/);
    expect(stderr).toBe("");
  });

  it("doctor help lists the global diagnostics options on both help paths", () => {
    for (const args of [["doctor", "--help"], ["doctor", "--v1", "--help"]]) {
      const { status, stdout } = run(args);
      expect(status).toBe(0);
      expect(stdout).toContain("--log-level <level>");
      expect(stdout).toContain("DEBUG | INFO | WARN | ERROR");
      expect(stdout).toContain("--print-logs");
      expect(stdout).toContain("stderr");
    }
  });

  it("--version exits 0 and prints the package version", () => {
    const { status, stdout, stderr } = run(["--version"]);
    expect(status).toBe(0);
    expect(stdout.trim()).toMatch(/^@dirgha\/code \d+\.\d+\.\d+/);
    expect(stderr).toBe("");
  });

  it("an unknown verb near a real command exits 1 with a suggestion on stderr", () => {
    const { status, stdout, stderr } = run(["logi"]);
    expect(status).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain('unknown command "logi"');
    expect(stderr).toContain('Did you mean "login"?');
    expect(stderr).toContain('dirgha ask "logi"');
  });

  it("an unknown verb with no close match exits 2 with an unknown-command hint", () => {
    const { status, stdout, stderr } = run(["does-not-exist"]);
    expect(status).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain('unknown command "does-not-exist"');
    expect(stderr).toContain('dirgha ask "does-not-exist"');
    expect(stderr).not.toContain("DEEPSEEK_API_KEY");
  });

  it("a value option with no value is refused (exit 2) instead of falling back", () => {
    const { status, stdout, stderr } = run(["ask", "--model"]);
    expect(status).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain("dirgha: option --model requires a value");
    expect(stderr).toContain("--model <value>");
  });

  it("treats `help` and `help <verb>` like --help (exit 0)", () => {
    const top = run(["help"]);
    expect(top.status).toBe(0);
    expect(top.stdout).toContain("Usage:");
    expect(top.stderr).toBe("");
    const scoped = run(["help", "verify"]);
    expect(scoped.status).toBe(0);
    expect(scoped.stdout).toContain("usage: dirgha verify");
  });

  it("treats `version` like --version (exit 0)", () => {
    const { status, stdout, stderr } = run(["version"]);
    expect(status).toBe(0);
    expect(stdout.trim()).toMatch(/^(@dirgha\/code|dirgha) \d+\.\d+\.\d+/);
    expect(stderr).toBe("");
  });

  it("gateway --help prints usage and exits 0 without starting the server", () => {
    const { status, stdout } = run(["gateway", "--help"]);
    expect(status).toBe(0);
    expect(stdout).toContain("Usage: dirgha gateway");
    expect(stdout).toContain("--port");
  });

  it("verify --help lists every accepted flag", () => {
    const { status, stdout } = run(["verify", "--help"]);
    expect(status).toBe(0);
    for (const flag of ["--accept", "--max-attempts", "--retries", "--accept-timeout", "--json"]) {
      expect(stdout).toContain(flag);
    }
  });

  it("policy sign without --key is a usage error (exit 2)", () => {
    const { status, stderr } = run(["policy", "sign", "manifest.json"]);
    expect(status).toBe(2);
    expect(stderr).toContain("Usage: dirgha policy sign");
  });

  it("policy verify without --pubkey is a usage error (exit 2)", () => {
    const { status, stderr } = run(["policy", "verify", "manifest.json"]);
    expect(status).toBe(2);
    expect(stderr).toContain("Usage: dirgha policy verify");
  });

  it("demo --bogus exits 2 (usage)", () => {
    const { status, stdout, stderr } = run(["demo", "--bogus"]);
    expect(status).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain("unknown option: --bogus");
  });

  it("demo exits 0 when every proof step passes", () => {
    // Cheap (~0.5s, offline, source-only path in the launcher). The full
    // digest/tamper contract stays in src/demo/__tests__/offline-demo.test.mjs;
    // this pins only the exit code through the shipped launcher.
    const { status, stdout } = run(["demo"]);
    expect(status).toBe(0);
    expect(stdout).toContain("RESULT PASS");
  });

  it("submit-paper with no doi exits 1 and prints usage", () => {
    const { status, stdout } = run(["submit-paper"]);
    expect(status).toBe(1);
    expect(stdout).toContain("usage: dirgha submit-paper <doi>");
  });

  it("an invalid --sandbox value is a hard error: exit 1, nothing runs", () => {
    const { status, stdout, stderr } = run(["--sandbox=bogus", "hello prompt"]);
    expect(status).toBe(1);
    expect(stderr).toContain('invalid --sandbox value "bogus"');
    // No agent run and no help dump: the prompt was refused, not executed.
    expect(stdout).toBe("");
  });

  it("a generic subcommand's code passes through dispatch unchanged (agent --help → 0)", () => {
    const { status, stdout } = run(["agent", "--help"]);
    expect(status).toBe(0);
    expect(stdout).toContain("dirgha agent");
  });

  it("ask usage errors exit 2 with usage on stderr", () => {
    const missing = run(["ask"]);
    expect(missing.status).toBe(2);
    expect(missing.stdout).toBe("");
    expect(missing.stderr).toContain("usage: dirgha ask");

    const unknown = run(["ask", "--output-format", "json", "hi"]);
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain("unsupported option(s) --output-format");

    const mode = run(["ask", "--mode", "bogus", "hi"]);
    expect(mode.status).toBe(2);
    expect(mode.stderr).toContain("invalid --mode");

    const turns = run(["ask", "--max-turns", "abc", "hi"]);
    expect(turns.status).toBe(2);
    expect(turns.stderr).toContain("--max-turns must be a positive integer");
  });

  it("ask with no provider key exits 2 and names the missing key", () => {
    const { status, stdout, stderr } = run([
      "ask",
      "--no-mcp",
      "--no-lsp",
      "hi",
    ]);
    expect(status).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain("[ask]");
    expect(stderr).toContain("DEEPSEEK_API_KEY");
  });

  it("--print with no prompt and empty stdin exits 1 after printing help", () => {
    const { status, stdout } = run(["--print"], "");
    expect(status).toBe(1);
    expect(stdout).toContain("coding agent CLI");
  });

  it("run --output-format json emits one result document when provider setup fails (exit 3)", () => {
    const { status, stdout, stderr } = run([
      "run",
      "hi",
      "--output-format",
      "json",
    ]);
    expect(status).toBe(3);
    expect(stderr).toBe("");
    const lines = stdout.trim().split("\n");
    expect(lines).toHaveLength(1);
    const doc = JSON.parse(lines[0]!);
    expect(doc).toMatchObject({
      v: 1,
      ok: false,
      status: "error",
      stopReason: "error",
      turns: 0,
      text: "",
      error: { code: "RUN_FAILED" },
    });
    expect(doc.error.message.length).toBeGreaterThan(0);
  });

  it("--log-level rejects an unknown level with exit 2", () => {
    const { status, stdout, stderr } = run(["--log-level", "TRACE", "status"]);
    expect(status).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain('invalid --log-level value "TRACE"');
  });

  it("--log-level DEBUG --print-logs writes a log line to stderr", () => {
    const { stderr } = run(["--log-level", "DEBUG", "--print-logs", "doctor", "--json"]);
    expect(stderr).toContain("[INFO] dirgha doctor log-level=DEBUG");
  });
});
