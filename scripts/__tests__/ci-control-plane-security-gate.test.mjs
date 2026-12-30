/**
 * Pins the control-plane security gate in CI.
 *
 * The control-plane suite is ~100 test files and only a subset is gated. This
 * test fails if one of the security-critical suites stops being run by a
 * workflow command. It reads .github/workflows/ci-heavy.yml, follows one level of
 * `npm run <script>` through the root and packages/control-plane package.json
 * scripts, and requires every suite below to appear in an executed command.
 * It is deliberately text-based (no YAML dependency) and does not pin job
 * names, step order or indentation.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** Suites run by `npm run test:security` in packages/control-plane. */
const TEST_SECURITY_SUITES = [
  "approval-quorum.test.ts",
  "approval-quorum-ticket.test.ts",
  "approval-step-up.test.ts",
  "approval-stepup-verifier.test.ts",
  "approval-stepup-lockout.test.ts",
  "auth-lockout.test.ts",
  "auth-lockout-unlock.test.ts",
  "rate-limit-retention.test.ts",
  "retention-coverage.test.ts",
  "siem-export.test.ts",
  "retention-purge.test.ts",
  "loopback-enforcement.test.ts",
  "kms-rotation.test.ts",
  "passkey-login.test.ts",
];

/** Every security-critical suite that must stay gated, across all jobs. */
const SECURITY_SUITES = [
  ...TEST_SECURITY_SUITES,
  "runner-crash-recovery.test.ts", // npm run test:runner
  "crash-recovery.test.ts", // npm run test:runner
  "slo.test.ts", // named in the control-plane runner job
  "observability.test.ts", // named in the control-plane runner job
];

function readJson(relativePath) {
  return JSON.parse(readFileSync(resolve(REPO_ROOT, relativePath), "utf8"));
}

function collectCiCommands() {
  const ci = readFileSync(resolve(REPO_ROOT, ".github/workflows/ci-heavy.yml"), "utf8");
  const scripts = {
    ...readJson("package.json").scripts,
    ...readJson("packages/control-plane/package.json").scripts,
  };
  const commands = [];
  for (const line of ci.split("\n")) {
    const match = /^\s*(?:-\s+)?run:\s*(.+?)\s*$/.exec(line);
    if (match) commands.push(match[1]);
  }
  const invoked = commands.flatMap((command) =>
    [...command.matchAll(/npm run ([\w:.-]+)/g)].map((match) => match[1]),
  );
  for (const name of invoked) {
    // Other workspace scripts (e.g. desktop's) are irrelevant to this pin.
    if (scripts[name]) commands.push(scripts[name]);
  }
  return { invoked, text: commands.join("\n") };
}

test("test:security names the security-critical control-plane suites", () => {
  const script = readJson("packages/control-plane/package.json").scripts["test:security"];
  assert.equal(typeof script, "string", "packages/control-plane/package.json has no test:security script");
  assert.match(script, /^node --test\b/);
  for (const suite of TEST_SECURITY_SUITES) {
    assert.ok(script.includes(`test/${suite}`), `test:security does not run test/${suite}`);
  }
});

test("ci-heavy.yml runs every security-critical control-plane suite", () => {
  const { invoked, text } = collectCiCommands();
  assert.ok(invoked.includes("test:security"), "ci-heavy.yml no longer runs `npm run test:security`");
  assert.ok(invoked.includes("test:runner"), "ci-heavy.yml no longer runs `npm run test:runner`");
  for (const suite of SECURITY_SUITES) {
    assert.ok(text.includes(suite), `no CI command runs ${suite}`);
  }
});
