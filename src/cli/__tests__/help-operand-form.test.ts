/**
 * The standard help operand: `dirgha help <verb>` must be the same command as
 * `dirgha <verb> --help` for every public verb (audit row 89, 1 Jan 2027).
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

import { SUBCOMMAND_MANIFEST } from "../subcommands/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const cliPath = join(repoRoot, "bin", "dirgha.mjs");
const sandboxHome = mkdtempSync(join(tmpdir(), "dirgha-help-home-"));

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
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

describe("dirgha help <verb>", () => {
  beforeAll(() => {
    expect(
      existsSync(join(repoRoot, "dist", "cli", "main.js")),
      "dist/cli/main.js is missing — run `npm run build` before this suite",
    ).toBe(true);
  });

  afterAll(() => {
    rmSync(sandboxHome, { recursive: true, force: true });
  });

  it("prints the same usage as <verb> --help for every public verb", () => {
    const verbs = SUBCOMMAND_MANIFEST.map((entry) => entry.name);
    expect(verbs.length).toBeGreaterThan(50);

    const mismatches: string[] = [];
    for (const verb of verbs) {
      const direct = run([verb, "--help"]);
      const viaHelp = run(["help", verb]);
      const identical =
        direct.status === viaHelp.status && direct.stdout === viaHelp.stdout;
      // `db` is dispatched to the native host; its help path is a separate
      // audit item, and without that binary both spellings fail the same way.
      const helped =
        verb === "db" || (viaHelp.status === 0 && viaHelp.stdout.trim() !== "");
      if (!identical || !helped) {
        mismatches.push(
          `${verb}: direct=${direct.status}/${direct.stdout.length} help=${viaHelp.status}/${viaHelp.stdout.length}`,
        );
      }
    }
    expect(mismatches).toEqual([]);
  }, 180_000);

  it("reaches a verb alias through the same operand", () => {
    const aliased = SUBCOMMAND_MANIFEST.find(
      (entry) => (entry.aliases?.length ?? 0) > 0,
    );
    expect(aliased).toBeDefined();
    const direct = run([aliased!.name, "--help"]);
    const viaAlias = run(["help", aliased!.aliases![0]!]);
    expect(viaAlias.status).toBe(0);
    expect(viaAlias.stdout).toBe(direct.stdout);
  });

  it("keeps a trailing operand from running the command", () => {
    // `help ledger tail` asks for usage, not for the tail command.
    const viaHelp = run(["help", "ledger", "tail"]);
    expect(viaHelp.status).toBe(0);
    expect(viaHelp.stdout).toContain("dirgha ledger");
    expect(viaHelp.stdout).not.toContain("scope default is empty");
  });
});
