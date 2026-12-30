/**
 * Guards the scheduled backup drill.
 *
 * The drill is only a control if something runs it without a human. This test
 * pins the workflow that schedules it (weekly + on demand, Node 24, read-only
 * permissions, action SHAs matching ci-heavy.yml) and checks that the operator
 * runbook still describes the cryptographic verification it performs. It is
 * text-based on purpose: no YAML dependency, no pinned job names or order.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function read(relativePath) {
  return readFileSync(resolve(ROOT, relativePath), "utf8");
}

test("a weekly workflow runs the backup drill on Node 24 with read-only permissions", () => {
  const workflow = read(".github/workflows/backup-drill.yml");
  assert.match(workflow, /^on:\s*$/m, "workflow must declare triggers");
  assert.match(workflow, /schedule:/, "drill must be scheduled");
  assert.match(workflow, /cron:\s*"[^"]*\*\s+1"/, "drill schedule must be weekly (Monday)");
  assert.match(workflow, /workflow_dispatch:/, "drill must be dispatchable on demand");
  assert.match(workflow, /permissions:\s*\n\s*contents:\s*read/, "workflow must be read-only");
  assert.match(workflow, /node-version:\s*24\b/, "drill must run on Node 24");
  assert.match(workflow, /npm run backup:drill/, "workflow must invoke npm run backup:drill");
});

test("the scheduled workflow pins the same action SHAs as ci-heavy.yml", () => {
  const workflow = read(".github/workflows/backup-drill.yml");
  const ci = read(".github/workflows/ci-heavy.yml");
  for (const action of ["actions/checkout@", "actions/setup-node@"]) {
    const pinned = new RegExp(`${action.replace("/", "\\/")}([a-f0-9]{40})`).exec(ci);
    assert.ok(pinned, `ci-heavy.yml no longer pins ${action}`);
    assert.ok(
      workflow.includes(`${action}${pinned[1]}`),
      `backup-drill.yml must pin ${action}${pinned[1]} like ci-heavy.yml`,
    );
  }
});

test("the drill runbook documents the cryptographic verification it now performs", () => {
  const runbook = read("docs/operations/BACKUP-RESTORE-DRILL.md");
  assert.match(runbook, /POST \/api\/v1\/evidence\/bundles\/verify/);
  assert.match(runbook, /tamper/i);
  assert.match(runbook, /backup-drill\.yml|Backup drill/);
  const limits = read("docs/KNOWN-LIMITS.md");
  assert.match(limits, /backup-drill\.yml|Backup drill/);
  assert.match(limits, /cryptograph/i);
});
