/**
 * Suite-level guard for named skips (dirgha-M18-acp-e2e-env).
 *
 * The ACP/demo/e2e slices used to fail in a package-only checkout because
 * `dist/` was absent. They now build the CLI in setup (see `built-cli.ts`)
 * and may skip only with the machine-readable reason `needs_built_cli`.
 * This guard fails if any test file in this suite skips for a reason that
 * is not on that allow-list, so a new silent skip cannot creep in and turn
 * a red suite green by omission. A run that skips everything via
 * `needs_built_cli` is still visible to a release script, which asserts on
 * the skip count/reason in the `node --test` summary; this guard keeps the
 * set of possible reasons closed.
 *
 * This file is excluded from the scan because it necessarily contains the
 * skip patterns it searches for.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  ALLOWED_SKIP_REASONS,
  NEEDS_BUILT_CLI_REASON,
  NEEDS_BWRAP_REASON,
  missingBuiltCliArtifacts,
  skipUnlessBuilt,
} from "./built-cli.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const SELF = "skip-allowlist.test.ts";

/**
 * The slices that gate on the built CLI, with the minimum number of gated
 * tests each must keep. Dropping a gate must be a deliberate edit to this
 * list, never a side effect.
 */
const BUILT_CLI_GATES: Array<{ file: string; minGatedTests: number }> = [
  { file: "acp.test.ts", minGatedTests: 10 },
  { file: "demo.test.ts", minGatedTests: 2 },
  { file: "e2e.test.ts", minGatedTests: 1 },
];

const SKIP_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  { label: "direct .skip( call", pattern: /\.skip\s*\(/ },
  { label: "test-context .skip( call", pattern: /\bt\.skip\s*\(/ },
  { label: "skip option", pattern: /\{\s*skip\s*:/ },
  { label: "skip:true/false option", pattern: /\bskip\s*:\s*(true|false)\b/ },
];

test("every skip in the control-plane suite uses an allow-listed reason", () => {
  // The allow-list is pinned here: adding a reason is a deliberate edit
  // to both this assertion and ALLOWED_SKIP_REASONS in built-cli.ts.
  assert.deepEqual([...ALLOWED_SKIP_REASONS], ["needs_built_cli", "needs_bwrap"]);
  assert.equal(NEEDS_BUILT_CLI_REASON, "needs_built_cli");
  assert.equal(NEEDS_BWRAP_REASON, "needs_bwrap");

  const files = readdirSync(TEST_DIR)
    .filter((name) => name.endsWith(".test.ts") && name !== SELF)
    .sort();
  assert.ok(files.length > 0, "the suite scan found no test files");

  const violations: string[] = [];
  for (const file of files) {
    const text = readFileSync(join(TEST_DIR, file), "utf8");
    for (const { label, pattern } of SKIP_PATTERNS) {
      if (pattern.test(text)) {
        violations.push(
          `${file}: ${label} — route the skip through an allow-listed helper in built-cli.ts so its reason stays on the allow-list`,
        );
      }
    }
    if (/\bskipUnlessBuilt\s*\(/.test(text) && !/from "\.\/built-cli\.ts"/.test(text) && !/from '\.\/built-cli\.ts'/.test(text)) {
      violations.push(`${file}: uses skipUnlessBuilt without importing it from ./built-cli.ts`);
    }
  }

  // The helper is the one place allowed to call t.skip, and it must do so
  // with the allow-listed constant.
  const helper = readFileSync(join(TEST_DIR, "built-cli.ts"), "utf8");
  if (!/\bt\.skip\(`\$\{NEEDS_BUILT_CLI_REASON\}/.test(helper)) {
    violations.push("built-cli.ts: t.skip must be called with the NEEDS_BUILT_CLI_REASON constant");
  }
  if (!/\bt\.skip\(`\$\{NEEDS_BWRAP_REASON\}/.test(helper)) {
    violations.push("built-cli.ts: t.skip must be called with the NEEDS_BWRAP_REASON constant");
  }
  if (!helper.includes(`"${NEEDS_BUILT_CLI_REASON}"`) && !helper.includes(`'${NEEDS_BUILT_CLI_REASON}'`)) {
    violations.push(`built-cli.ts: NEEDS_BUILT_CLI_REASON must equal "${NEEDS_BUILT_CLI_REASON}"`);
  }
  if (!helper.includes(`"${NEEDS_BWRAP_REASON}"`) && !helper.includes(`'${NEEDS_BWRAP_REASON}'`)) {
    violations.push(`built-cli.ts: NEEDS_BWRAP_REASON must equal "${NEEDS_BWRAP_REASON}"`);
  }

  assert.deepEqual(violations, [], "non-allow-listed skips found");
});

test("the built-CLI slices keep their gates", () => {
  for (const { file, minGatedTests } of BUILT_CLI_GATES) {
    const text = readFileSync(join(TEST_DIR, file), "utf8");
    const gated = text.match(/skipUnlessBuilt\(t\)/g)?.length ?? 0;
    assert.ok(
      gated >= minGatedTests,
      `${file}: only ${gated} gated test(s), expected at least ${minGatedTests} — a dropped gate turns a skip into a missing-artifact failure`,
    );
  }
});

test("the built CLI is present, or its absence is the named needs_built_cli skip", async (t) => {
  // Not a silent pass: when the build is impossible this test skips with
  // the allow-listed reason and is counted separately from the passes.
  if (await skipUnlessBuilt(t)) return;
  assert.deepEqual(missingBuiltCliArtifacts(), []);
});
