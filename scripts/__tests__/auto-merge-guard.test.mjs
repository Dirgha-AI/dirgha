import assert from "node:assert/strict";
import test from "node:test";
import { evaluate, renderMarkdown, reviewCreatorFromStatuses } from "../auto-merge-guard.mjs";

const BODY = ["## Ticket", "- ID: local-1", "", "## Scope", "- src/work/**", "- CHANGELOG.md"].join("\n");

test("passes a scoped change with a test", () => {
  const verdict = evaluate({
    files: [
      { path: "src/work/agent.ts", additions: 10, deletions: 2 },
      { path: "src/work/__tests__/agent.test.ts", additions: 20, deletions: 0 },
      { path: "CHANGELOG.md", additions: 2, deletions: 0 },
    ],
    diffText: "diff --git a/src/work/agent.ts b/src/work/agent.ts\n+const x = 1;\n",
    body: BODY,
    labels: ["auto-merge", "risk:low"],
  });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.autoMergeEligible, true);
  assert.equal(verdict.risk, "low");
  assert.deepEqual(verdict.findings, []);
});

test("fails out-of-scope paths, missing tests and founder-gate paths", () => {
  const verdict = evaluate({
    files: [
      { path: "src/pr/ship.ts", additions: 5, deletions: 0 },
      { path: "src/safety/policy.ts", additions: 1, deletions: 0 },
    ],
    diffText: "diff --git a/src/pr/ship.ts b/src/pr/ship.ts\n+const x = 1;\n",
    body: BODY,
    labels: ["auto-merge"],
  });
  assert.equal(verdict.ok, false);
  assert.deepEqual(verdict.outOfScope, ["src/pr/ship.ts", "src/safety/policy.ts"]);
  assert.equal(verdict.missingTests, true);
  const rules = verdict.findings.map((finding) => finding.rule);
  assert.ok(rules.includes("scope_violation"));
  assert.ok(rules.includes("tests_missing"));
  assert.ok(rules.includes("founder_gate"));
  assert.equal(verdict.autoMergeEligible, false);
});

test("flags version bumps and blast radius over the limit", () => {
  const versionDiff = [
    "diff --git a/package.json b/package.json",
    "--- a/package.json",
    "+++ b/package.json",
    '-  "version": "2.2.9",',
    '+  "version": "2.3.0",',
  ].join("\n");
  const bump = evaluate({
    files: [{ path: "package.json", additions: 1, deletions: 1 }],
    diffText: versionDiff,
    body: BODY,
    labels: ["auto-merge"],
  });
  assert.equal(bump.founderGate, true);
  assert.ok(bump.findings.some((finding) => finding.rule === "founder_gate"));

  const big = evaluate({
    files: Array.from({ length: 16 }, (_, index) => ({ path: `src/file-${index}.ts`, additions: 10, deletions: 0 })),
    diffText: "",
    body: BODY,
    labels: ["auto-merge"],
  });
  assert.equal(big.founderGate, true);
  assert.equal(big.blastRadius.exceeds, true);
});

test("ignores generated fixtures for blast radius and warns on missing scope", () => {
  const fixtures = evaluate({
    files: [
      { path: "fixtures/big.json", additions: 5000, deletions: 0 },
      { path: "docs/work-items.md", additions: 3, deletions: 0 },
    ],
    diffText: "",
    body: "no scope",
    labels: ["auto-merge"],
  });
  assert.equal(fixtures.blastRadius.files, 1);
  assert.equal(fixtures.blastRadius.exceeds, false);
  assert.equal(fixtures.scopeDeclared, false);
  assert.equal(fixtures.ok, true);
  assert.equal(fixtures.autoMergeEligible, false);
  assert.ok(fixtures.findings.some((finding) => finding.rule === "scope_missing"));
});

test("reads the river-review creator from the REST combined status, newest first", () => {
  // gh pr view --json statusCheckRollup has no creator on a StatusContext; the
  // REST statuses endpoint does, and the newest river-review entry wins.
  assert.equal(reviewCreatorFromStatuses({ statuses: [] }), null);
  assert.equal(
    reviewCreatorFromStatuses({
      statuses: [
        { context: "river-review", state: "success", creator: { login: "old-reviewer" }, updated_at: "2026-12-28T10:00:00Z" },
        { context: "river-review", state: "success", creator: { login: "new-reviewer" }, updated_at: "2026-12-28T12:00:00Z" },
        { context: "other", state: "success", creator: { login: "someone" }, updated_at: "2026-12-28T13:00:00Z" },
      ],
    }),
    "new-reviewer",
  );
});

test("renders a review comment", () => {
  const verdict = evaluate({
    files: [{ path: "src/work/agent.ts", additions: 5, deletions: 0 }],
    diffText: "",
    body: BODY,
    labels: ["auto-merge"],
  });
  const markdown = renderMarkdown(verdict, { pr: 42, headSha: "a".repeat(40) });
  assert.match(markdown, /## Automated review — FAIL/);
  assert.match(markdown, /tests_missing/);
  assert.match(markdown, /<!-- dirgha-loop-review -->/);
});
