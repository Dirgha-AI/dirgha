/**
 * A global help flag before a verb (`dirgha -h mcp`, `dirgha --help mcp start`)
 * is a help request for that verb. It must print that verb's usage and exit 0
 * — never dispatch the verb with the help flag stripped (which started the mcp
 * server / sent an ask prompt in some handlers).
 *
 * Exercised through the real launcher so the top-level parse → dispatch path is
 * what is covered. Prerequisite: a built `dist/` (same as exit-codes.test.ts).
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
const sandboxHome = mkdtempSync(join(tmpdir(), "dirgha-global-help-"));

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

function run(args: string[]) {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    encoding: "utf8",
    cwd: repoRoot,
    timeout: 15_000,
    env: childEnv(),
    input: "",
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

describe("global -h/--help before a subcommand shows that verb's help", () => {
  beforeAll(() => {
    expect(
      existsSync(join(repoRoot, "dist", "cli", "main.js")),
      "dist/cli/main.js is missing — run `npm run build` before this suite",
    ).toBe(true);
  });

  afterAll(() => {
    rmSync(sandboxHome, { recursive: true, force: true });
  });

  it("`dirgha -h mcp` prints mcp usage and exits 0 instead of running mcp", () => {
    const { status, stdout, stderr } = run(["-h", "mcp"]);
    expect(status).toBe(0);
    expect(stdout).toContain("usage: dirgha mcp serve");
    expect(stderr).toBe("");
  });

  it("`dirgha --help mcp start` prints mcp usage and starts no server", () => {
    const { status, stdout, stderr } = run(["--help", "mcp", "start"]);
    expect(status).toBe(0);
    expect(stdout).toContain("usage: dirgha mcp serve");
    expect(stderr).toBe("");
  });

  it("`dirgha -h ask hello` prints ask usage instead of sending a prompt", () => {
    const { status, stdout } = run(["-h", "ask", "hello"]);
    expect(status).toBe(0);
    expect(stdout).toContain('usage: dirgha ask "<prompt>"');
  });

  it("`dirgha --help codemap` prints codemap usage instead of building a map", () => {
    const { status, stdout, stderr } = run(["--help", "codemap"]);
    expect(status).toBe(0);
    expect(stdout).toContain("Usage: dirgha codemap");
    expect(stderr).toBe("");
  });
});
