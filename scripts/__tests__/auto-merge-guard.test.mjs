import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { evaluate, renderMarkdown, reviewCreatorFromStatuses } from "../auto-merge-guard.mjs";

const GUARD = join(dirname(fileURLToPath(import.meta.url)), "..", "auto-merge-guard.mjs");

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

function runMergeWithFakeGh(view, { diff = "", statuses = { statuses: [] } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "guard-gh-"));
  const log = join(dir, "calls.log");
  const viewFile = join(dir, "view.json");
  const diffFile = join(dir, "diff.txt");
  const statusFile = join(dir, "status.json");
  writeFileSync(viewFile, JSON.stringify(view));
  writeFileSync(diffFile, diff);
  writeFileSync(statusFile, JSON.stringify(statuses));
  writeFileSync(
    join(dir, "gh"),
    [
      "#!/usr/bin/env bash",
      'printf "%s\\n" "$*" >> "$GH_LOG"',
      'case "$1 $2" in',
      '  "pr view") cat "$GH_VIEW" ;;',
      '  "pr diff") cat "$GH_DIFF" ;;',
      '  "api repos/"*) cat "$GH_STATUS" ;;',
      "  *) echo '{}' ;;",
      "esac",
      "",
    ].join("\n"),
  );
  chmodSync(join(dir, "gh"), 0o755);
  const result = spawnSync(process.execPath, [GUARD, "--mode", "merge", "--pr", "7", "--repo", "o/r"], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GH_LOG: log, GH_VIEW: viewFile, GH_DIFF: diffFile, GH_STATUS: statusFile },
  });
  const calls = readFileSync(log, "utf8").trim().split("\n");
  rmSync(dir, { recursive: true, force: true });
  return { result, calls };
}

const GREEN_ROLLUP = [
  ...["lint", "typecheck", "unit", "drift", "secret-scan", "review-guard"].map((name) => ({
    __typename: "CheckRun",
    name,
    status: "COMPLETED",
    conclusion: "SUCCESS",
  })),
  { __typename: "StatusContext", context: "river-review", state: "SUCCESS" },
];

function prView(overrides = {}) {
  return {
    number: 7,
    url: "https://github.com/o/r/pull/7",
    title: "work",
    headRefOid: "a".repeat(40),
    headRefName: "agent/work",
    labels: [{ name: "auto-merge" }],
    isDraft: false,
    mergeable: "MERGEABLE",
    body: BODY,
    files: [
      { path: "src/work/agent.ts", additions: 10, deletions: 2 },
      { path: "src/work/__tests__/agent.test.ts", additions: 20, deletions: 0 },
      { path: "CHANGELOG.md", additions: 2, deletions: 0 },
    ],
    statusCheckRollup: GREEN_ROLLUP,
    state: "OPEN",
    mergedAt: null,
    comments: [],
    author: { login: "worker" },
    autoMergeRequest: null,
    ...overrides,
  };
}

test("disarms an armed auto-merge when the current head is not eligible", () => {
  const { result, calls } = runMergeWithFakeGh(
    prView({
      files: [{ path: ".github/workflows/auto-merge.yml", additions: 1, deletions: 0 }],
      autoMergeRequest: { enabledAt: "2026-12-28T10:00:00Z", mergeMethod: "SQUASH" },
    }),
  );
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.eligible, false);
  assert.ok(calls.some((call) => call === "pr merge 7 --repo o/r --disable-auto"), calls.join("\n"));
  assert.ok(!calls.some((call) => call.includes("--auto")), calls.join("\n"));
  assert.ok(output.actions.includes("gh pr merge --disable-auto"));
});

test("arms auto-merge without disarming when the current head is eligible", () => {
  const { result, calls } = runMergeWithFakeGh(prView(), {
    statuses: { statuses: [{ context: "river-review", state: "success", creator: { login: "reviewer" }, updated_at: "2026-12-28T10:00:00Z" }] },
  });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.eligible, true);
  assert.ok(calls.some((call) => call === "pr merge 7 --repo o/r --auto --squash --delete-branch"), calls.join("\n"));
  assert.ok(!calls.some((call) => call.includes("--disable-auto")), calls.join("\n"));
});
