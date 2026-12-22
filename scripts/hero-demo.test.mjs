/**
 * Tests for scripts/hero-demo.mjs (UN10 governed-teammates hero demo).
 * Run with: node --test scripts/hero-demo.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");
const SCRIPT = path.join(HERE, "hero-demo.mjs");

test("hero demo passes all governed-teammates steps from a fresh temp HOME and repo", () => {
  const callerHome = fs.mkdtempSync(path.join(os.tmpdir(), "dirgha-hero-test-home-"));
  try {
    const res = spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", SCRIPT, "--json"],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          HOME: callerHome,
          USERPROFILE: callerHome,
        },
        encoding: "utf8",
        timeout: 300_000,
      },
    );
    assert.equal(res.status, 0, `script failed:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);
    const result = JSON.parse(res.stdout);
    assert.equal(result.schema, "dirgha.hero-demo/v1");
    assert.equal(result.status, "PASS");
    assert.equal(result.steps.length, 7);
    assert.ok(result.steps.every((step) => step.ok), JSON.stringify(result.steps, null, 2));

    // 1. offline `dirgha demo` proof
    assert.equal(result.evidence.offlineDemo.status, "PASS");
    assert.equal(result.evidence.offlineDemo.verificationValid, true);
    assert.equal(result.evidence.offlineDemo.tamperRefused, true);

    // 3. Avatar team from the new engineering templates
    assert.equal(result.evidence.team.memberCount, 3);
    assert.deepEqual(result.evidence.team.templates, [
      "code-review-lead",
      "ci-triage-engineer",
      "release-captain",
    ]);

    // 4. policy gate + approval + audit entries
    const task = result.evidence.governedTask;
    assert.equal(task.stopReason, "end_turn");
    assert.ok(task.policyDecisions.some((d) => d.tool === "fs_write" && d.allowed && d.requiresApproval));
    assert.ok(task.policyDecisions.some((d) => d.tool === "shell" && d.allowed && d.requiresApproval));
    assert.equal(task.approvals.length, 2);
    assert.deepEqual(task.approvals.map((a) => a.tool), ["fs_write", "shell"]);
    assert.ok(task.approvals.every((a) => a.decision === "approve_once"));
    assert.ok(task.auditKinds.approval >= 2);
    assert.ok(task.auditKinds.policy_decision >= 2);
    assert.ok(task.auditKinds.tool >= 2);

    // 5. real file diff + verification command
    assert.equal(result.evidence.diff.file, "src/slug.mjs");
    assert.equal(result.evidence.diff.changed, true);
    assert.equal(result.evidence.verification.command, "node --test");
    assert.equal(result.evidence.verification.exitCode, 0);
    assert.equal(result.evidence.verification.shellToolExitZero, true);

    // 6. canonical receipts + evidence bundle verified offline
    assert.equal(result.evidence.evidenceBundle.receipts, 2);
    assert.equal(result.evidence.evidenceBundle.verifiedOffline, true);
    assert.equal(result.evidence.evidenceBundle.verifiedInProcess, 2);
    assert.equal(result.evidence.evidenceBundle.cliExit, 0);
    assert.equal(result.evidence.evidenceBundle.cliVerified, 2);

    // 7. Avatar usage/budget state + cap enforcement
    assert.equal(result.evidence.budget.members, 3);
    assert.equal(result.evidence.budget.rejectedOverBudget, true);
    assert.equal(result.evidence.budget.spentUnchangedAfterRejection, true);
    const spent = Object.fromEntries(
      result.evidence.budget.avatars.map((avatar) => [avatar.templateId, avatar.spentCents]),
    );
    assert.deepEqual(spent, {
      "code-review-lead": 125,
      "ci-triage-engineer": 75,
      "release-captain": 0,
    });

    // Hermetic: the caller's HOME was never used for ~/.dirgha state.
    assert.equal(fs.existsSync(path.join(callerHome, ".dirgha")), false);
  } finally {
    fs.rmSync(callerHome, { recursive: true, force: true });
  }
});

test("hero demo prints help and exits 0", () => {
  const res = spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", SCRIPT, "--help"],
    { cwd: REPO_ROOT, encoding: "utf8", timeout: 20_000 },
  );
  assert.equal(res.status, 0);
  assert.match(res.stdout, /hero-demo\.mjs/);
});
