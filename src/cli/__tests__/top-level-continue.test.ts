/**
 * Top-level `dirgha --continue` / `dirgha --session <id>` launcher flags
 * (parity row S-07). The one-shot prompt path and the interactive launcher
 * both accept them; these cases exercise the launcher's own usage errors
 * before any model call, so they stay offline and deterministic.
 *
 * Spawns the real launcher, so the suite needs a built `dist/` like
 * exit-codes.test.ts.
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
const sandboxHome = mkdtempSync(join(tmpdir(), "dirgha-continue-home-"));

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

function run(args: string[]) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: sandboxHome,
    USERPROFILE: sandboxHome,
    NO_COLOR: "1",
    DIRGHA_NO_UPDATE_CHECK: "1",
  };
  for (const name of STRIPPED_ENV) delete env[name];
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    encoding: "utf8",
    cwd: repoRoot,
    timeout: 20_000,
    env,
    input: "",
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

describe("top-level --continue / --session", () => {
  beforeAll(() => {
    expect(
      existsSync(join(repoRoot, "dist", "cli", "main.js")),
      "dist/cli/main.js is missing — run `npm run build` before this suite",
    ).toBe(true);
  });

  afterAll(() => {
    rmSync(sandboxHome, { recursive: true, force: true });
  });

  it("--continue with no saved session exits 2 and says so", () => {
    const result = run(["--continue", "follow up"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("no saved session to continue");
  });

  it("--continue together with --session exits 2", () => {
    const result = run(["--continue", "--session", "s-1", "follow up"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("--continue or --session");
  });

  it("--session without an id exits 2 naming the option", () => {
    const result = run(["--session"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("--session");
  });
});
