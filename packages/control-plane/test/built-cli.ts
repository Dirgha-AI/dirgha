/**
 * Built-CLI prerequisite for the ACP, demo and e2e slices.
 *
 * Those slices run the real CLI engine from `dist/` (the same build
 * `bin/dirgha.mjs` runs), so a package-only checkout with no `dist/` used to
 * fail them with a missing-artifact error. This helper makes the harness
 * self-contained instead: if the artifact is missing it builds it with the
 * repository's own build (`npm run build` — the existing `tsc` step, no new
 * dependency; integrate-first per the factory POLICY), serialised across the
 * parallel `node --test` file processes with a lock directory beside `dist/`.
 *
 * Only where that build is genuinely impossible in the test environment
 * (no `node_modules`/`tsc`, `npm` absent, build exits non-zero) does a
 * dependent test skip, and then only with the machine-readable reason
 * `needs_built_cli`, so a release script can assert on the skip count and
 * reason instead of reading a failure list. Never weaken an assertion when
 * the artifact is present: callers skip before any assertion runs.
 *
 * Call `await ensureBuiltCli()` at module top level (during file load, not
 * inside a timed test) so the build time is not charged against a per-test
 * timeout in a process that is merely waiting for another process's build.
 */

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";

interface BuildOutput {
  stdout: string;
  stderr: string;
}

interface BuildError extends Error {
  stdout?: string;
  stderr?: string;
}

function runBuild(npm: string, cliRoot: string): Promise<BuildOutput> {
  return new Promise<BuildOutput>((resolveRun, rejectRun) => {
    execFile(
      npm,
      ["run", "build"],
      { cwd: cliRoot, timeout: BUILD_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, env: process.env },
      (error, stdout, stderr) => {
        if (error) {
          const err = error as BuildError;
          err.stdout = String(stdout);
          err.stderr = String(stderr);
          rejectRun(err);
          return;
        }
        resolveRun({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

/** The built-CLI skip reason. */
export const NEEDS_BUILT_CLI_REASON = "needs_built_cli";

/** The bubblewrap sandbox integration skip reason. */
export const NEEDS_BWRAP_REASON = "needs_bwrap";

/** Allow-list asserted by `skip-allowlist.test.ts`; extend it only there. */
export const ALLOWED_SKIP_REASONS: readonly string[] = [
  NEEDS_BUILT_CLI_REASON,
  NEEDS_BWRAP_REASON,
];

const TEST_DIR = dirname(fileURLToPath(import.meta.url));

/** Repository root above `packages/control-plane/test/`. */
export const REPO_ROOT = resolve(TEST_DIR, "..", "..", "..");

/** CLI checkout to build/use: an explicit `DIRGHA_CLI_ROOT` wins. */
export const CLI_ROOT = process.env.DIRGHA_CLI_ROOT?.trim() || REPO_ROOT;

/** Artifacts the ACP engine, the demo CLI and the e2e chain actually load. */
export const REQUIRED_CLI_ARTIFACTS: readonly string[] = [
  "dist/cli/main.js",
  "dist/safety/policy.js",
  "dist/safety/headless-policy.js",
  "dist/safety/lokahi-runtime.js",
];

const BUILD_TIMEOUT_MS = 300_000;
const LOCK_WAIT_MS = 300_000;
const LOCK_STALE_MS = 10 * 60_000;

export type BuiltCliResult =
  | { ok: true; cliRoot: string }
  | { ok: false; reason: string; detail: string; cliRoot: string };

/** Required artifacts missing under `cliRoot` (empty when the build is usable). */
export function missingBuiltCliArtifacts(cliRoot: string = CLI_ROOT): string[] {
  return REQUIRED_CLI_ARTIFACTS.filter((rel) => !existsSync(join(cliRoot, ...rel.split("/"))));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function tail(text: string, max = 2000): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `…${trimmed.slice(-max)}`;
}

async function ensureBuiltCliInner(): Promise<BuiltCliResult> {
  const cliRoot = CLI_ROOT;
  if (missingBuiltCliArtifacts(cliRoot).length === 0) return { ok: true, cliRoot };

  const lockPath = join(cliRoot, ".dirgha-test-build.lock");
  const deadline = Date.now() + LOCK_WAIT_MS;

  // Acquire the build lock, or wait for the process that holds it to finish.
  for (;;) {
    try {
      mkdirSync(lockPath);
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        return {
          ok: false,
          reason: NEEDS_BUILT_CLI_REASON,
          cliRoot,
          detail: `cannot create the build lock at ${lockPath} (${code ?? String(error)}); missing ${missingBuiltCliArtifacts(cliRoot).join(", ")}`,
        };
      }
      // A lock left by a dead build must not wedge the suite forever.
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
          rmSync(lockPath, { recursive: true, force: true });
          continue;
        }
      } catch {
        // Lock vanished between mkdir and stat; retry from the top.
        continue;
      }
      if (missingBuiltCliArtifacts(cliRoot).length === 0) return { ok: true, cliRoot };
      if (Date.now() > deadline) {
        return {
          ok: false,
          reason: NEEDS_BUILT_CLI_REASON,
          cliRoot,
          detail: `another test process held the build lock at ${lockPath} for over ${LOCK_WAIT_MS}ms and the artifact is still missing: ${missingBuiltCliArtifacts(cliRoot).join(", ")}`,
        };
      }
      await sleep(500);
    }
  }

  try {
    writeFileSync(join(lockPath, "pid"), `${process.pid}\n`, "utf8");
    // A sibling process may have built it while we waited for the lock.
    if (missingBuiltCliArtifacts(cliRoot).length === 0) return { ok: true, cliRoot };

    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    try {
      const { stdout, stderr } = await runBuild(npm, cliRoot);
      const stillMissing = missingBuiltCliArtifacts(cliRoot);
      if (stillMissing.length > 0) {
        return {
          ok: false,
          reason: NEEDS_BUILT_CLI_REASON,
          cliRoot,
          detail: `${npm} run build exited 0 but the artifact is still missing (${stillMissing.join(", ")}); stdout: ${tail(stdout)}; stderr: ${tail(stderr)}`,
        };
      }
      return { ok: true, cliRoot };
    } catch (error) {
      const err = error as { stdout?: string; stderr?: string; message?: string; code?: unknown };
      return {
        ok: false,
        reason: NEEDS_BUILT_CLI_REASON,
        cliRoot,
        detail: `building the CLI (${npm} run build in ${cliRoot}) failed: ${err.message ?? String(err)}; missing ${missingBuiltCliArtifacts(cliRoot).join(", ")}; stdout: ${tail(err.stdout ?? "")}; stderr: ${tail(err.stderr ?? "")}`,
      };
    }
  } finally {
    rmSync(lockPath, { recursive: true, force: true });
  }
}

let cached: Promise<BuiltCliResult> | null = null;

/** Ensure the built CLI exists in this process, building it at most once. */
export function ensureBuiltCli(): Promise<BuiltCliResult> {
  cached ??= ensureBuiltCliInner();
  return cached;
}

/**
 * Gate a test on the built CLI. Returns true when the test has been skipped
 * with the allow-listed `needs_built_cli` reason (caller must return).
 */
export async function skipUnlessBuilt(t: TestContext): Promise<boolean> {
  const built = await ensureBuiltCli();
  if (built.ok) return false;
  t.skip(`${NEEDS_BUILT_CLI_REASON}: ${built.detail}`);
  return true;
}

/**
 * Gate an integration test on a runtime capability (currently bubblewrap
 * namespaces). Returns true when the test has been skipped with the
 * allow-listed `needs_bwrap` reason (caller must return).
 */
export function skipUnlessBwrap(
  t: TestContext,
  availability: { available: boolean; reason: string },
): boolean {
  if (availability.available) return false;
  t.skip(`${NEEDS_BWRAP_REASON}: ${availability.reason}`);
  return true;
}
