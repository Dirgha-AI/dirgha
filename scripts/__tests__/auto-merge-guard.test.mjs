import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { evaluate, renderMarkdown, reviewCreatorFromStatuses, reviewSignals, reviewVerdictFromBody } from "../auto-merge-guard.mjs";

const GUARD = join(dirname(fileURLToPath(import.meta.url)), "..", "auto-merge-guard.mjs");

const BODY = ["## Ticket", "- ID: local-1", "", "## Scope", "- src/work/**", "- CHANGELOG.md"].join("\n");
const HEAD = "a".repeat(40);
const APPROVAL = [{ id: 1, state: "APPROVED", user: { login: "reviewer" }, commit_id: HEAD, submitted_at: "2027-01-01T09:00:00Z" }];

test("passes a scoped change with a test and an exact-head approval", () => {
  const verdict = evaluate({
    files: [
      { path: "src/work/agent.ts", additions: 10, deletions: 2 },
      { path: "src/work/__tests__/agent.test.ts", additions: 20, deletions: 0 },
      { path: "CHANGELOG.md", additions: 2, deletions: 0 },
    ],
    diffText: "diff --git a/src/work/agent.ts b/src/work/agent.ts\n+const x = 1;\n",
    body: BODY,
    labels: ["auto-merge", "risk:low"],
    author: "worker",
    headSha: HEAD,
    reviews: APPROVAL,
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
    author: "worker",
    headSha: HEAD,
    reviews: APPROVAL,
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

function runGuardWithFakeGh(
  mode,
  view,
  { diff = "", statuses = { statuses: [] }, reviews = [], issueComments = [], reviewComments = [] } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "guard-gh-"));
  const log = join(dir, "calls.log");
  const viewFile = join(dir, "view.json");
  const diffFile = join(dir, "diff.txt");
  const statusFile = join(dir, "status.json");
  const reviewsFile = join(dir, "reviews.json");
  const issueCommentsFile = join(dir, "issue-comments.json");
  const reviewCommentsFile = join(dir, "review-comments.json");
  writeFileSync(viewFile, JSON.stringify(view));
  writeFileSync(diffFile, diff);
  writeFileSync(statusFile, JSON.stringify(statuses));
  writeFileSync(reviewsFile, JSON.stringify(reviews));
  writeFileSync(issueCommentsFile, JSON.stringify(issueComments));
  writeFileSync(reviewCommentsFile, JSON.stringify(reviewComments));
  writeFileSync(
    join(dir, "gh"),
    [
      "#!/usr/bin/env bash",
      'printf "%s\\n" "$*" >> "$GH_LOG"',
      'case "$*" in',
      '  "pr view"*) cat "$GH_VIEW" ;;',
      '  "pr diff"*) cat "$GH_DIFF" ;;',
      '  "api "*"/commits/"*"/status"*) cat "$GH_STATUS" ;;',
      '  "api "*"/pulls/"*"/reviews"*) cat "$GH_REVIEWS" ;;',
      '  "api "*"/issues/"*"/comments"*) cat "$GH_ISSUE_COMMENTS" ;;',
      '  "api "*"/pulls/"*"/comments"*) cat "$GH_REVIEW_COMMENTS" ;;',
      "  *) echo '{}' ;;",
      "esac",
      "",
    ].join("\n"),
  );
  chmodSync(join(dir, "gh"), 0o755);
  const result = spawnSync(process.execPath, [GUARD, "--mode", mode, "--pr", "7", "--repo", "o/r"], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      GH_LOG: log,
      GH_VIEW: viewFile,
      GH_DIFF: diffFile,
      GH_STATUS: statusFile,
      GH_REVIEWS: reviewsFile,
      GH_ISSUE_COMMENTS: issueCommentsFile,
      GH_REVIEW_COMMENTS: reviewCommentsFile,
    },
  });
  const calls = readFileSync(log, "utf8").trim().split("\n");
  rmSync(dir, { recursive: true, force: true });
  return { result, calls };
}

function runMergeWithFakeGh(view, options = {}) {
  return runGuardWithFakeGh("merge", view, options);
}

const GREEN_STATUSES = {
  statuses: [{ context: "river-review", state: "success", creator: { login: "reviewer" }, updated_at: "2027-01-01T09:00:00Z" }],
};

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
    reviews: APPROVAL,
  });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.eligible, true);
  assert.ok(calls.some((call) => call === "pr merge 7 --repo o/r --auto --squash"), calls.join("\n"));
  assert.ok(!calls.some((call) => call.includes("--disable-auto")), calls.join("\n"));
});

const CLEAN_FILES = [
  { path: "src/work/agent.ts", additions: 10, deletions: 2 },
  { path: "src/work/__tests__/agent.test.ts", additions: 20, deletions: 0 },
];

test("fails green checks when the latest independent review requested changes", () => {
  const reviews = [
    { id: 1, state: "COMMENTED", user: { login: "reviewer" }, submitted_at: "2027-01-01T08:20:00Z" },
    { id: 2, state: "CHANGES_REQUESTED", user: { login: "reviewer" }, submitted_at: "2027-01-01T08:29:00Z" },
  ];
  const merge = runGuardWithFakeGh("merge", prView(), { statuses: GREEN_STATUSES, reviews });
  assert.equal(merge.result.status, 0, merge.result.stderr);
  const output = JSON.parse(merge.result.stdout);
  assert.equal(output.eligible, false);
  assert.deepEqual(output.verdict.changesRequestedBy, ["reviewer"]);
  assert.ok(output.verdict.findings.some((finding) => finding.rule === "review_changes_requested"));
  assert.ok(!merge.calls.some((call) => call.includes("--auto")), merge.calls.join("\n"));

  const review = runGuardWithFakeGh("review", prView(), { statuses: GREEN_STATUSES, reviews });
  assert.equal(review.result.status, 1);
  assert.match(review.result.stdout, /review_changes_requested/);
});

test("a later approval from the same reviewer clears their request for changes", () => {
  const head = "a".repeat(40);
  const signals = reviewSignals({
    author: "worker",
    headSha: head,
    reviews: [
      { id: 1, state: "CHANGES_REQUESTED", user: { login: "reviewer" }, commit_id: head, submitted_at: "2027-01-01T08:20:00Z" },
      { id: 2, state: "APPROVED", user: { login: "reviewer" }, commit_id: head, submitted_at: "2027-01-01T09:00:00Z" },
    ],
  });
  assert.deepEqual(signals.changesRequestedBy, []);
  assert.deepEqual(signals.approvedBy, ["reviewer"]);
});

test("an approval only counts on the current head, never on a newer push", () => {
  const oldHead = "a".repeat(40);
  const newHead = "b".repeat(40);
  const approvals = [{ id: 1, state: "APPROVED", user: { login: "reviewer" }, commit_id: oldHead, submitted_at: "2027-01-01T09:00:00Z" }];
  const verdict = evaluate({
    files: CLEAN_FILES,
    diffText: "",
    body: BODY,
    labels: ["auto-merge", "founder-gate"],
    author: "worker",
    headSha: newHead,
    reviews: approvals,
  });
  assert.equal(verdict.founderGateApproved, false);
  assert.equal(verdict.ok, false);
  assert.ok(verdict.findings.some((finding) => finding.rule === "founder_gate_approval_missing"));

  const sameHead = evaluate({
    files: CLEAN_FILES,
    diffText: "",
    body: BODY,
    labels: ["auto-merge", "founder-gate"],
    author: "worker",
    headSha: oldHead,
    reviews: approvals,
  });
  assert.equal(sameHead.founderGateApproved, true);
  assert.equal(sameHead.ok, true);
});

test("a COMMENTED review body starting with REQUEST_CHANGES blocks, and a later approval clears it", () => {
  const head = "a".repeat(40);
  const commented = [{ id: 1, state: "COMMENTED", user: { login: "reviewer" }, commit_id: head, body: "REQUEST_CHANGES: two blocking findings", submitted_at: "2027-01-01T09:00:00Z" }];
  const blocked = evaluate({
    files: CLEAN_FILES,
    diffText: "",
    body: BODY,
    labels: ["auto-merge"],
    author: "worker",
    headSha: head,
    reviews: commented,
  });
  assert.equal(blocked.ok, false);
  assert.deepEqual(blocked.changesRequestedBy, ["reviewer"]);

  const cleared = evaluate({
    files: CLEAN_FILES,
    diffText: "",
    body: BODY,
    labels: ["auto-merge"],
    author: "worker",
    headSha: head,
    reviews: [
      ...commented,
      { id: 2, state: "APPROVED", user: { login: "reviewer" }, commit_id: head, submitted_at: "2027-01-01T10:00:00Z" },
    ],
  });
  assert.equal(cleared.ok, true);
  assert.deepEqual(cleared.changesRequestedBy, []);
  assert.deepEqual(cleared.approvedBy, ["reviewer"]);
});

test("an independent REQUEST_CHANGES comment blocks, and the author's own is ignored", () => {
  const own = evaluate({
    files: CLEAN_FILES,
    diffText: "",
    body: BODY,
    labels: ["auto-merge"],
    author: "worker",
    headSha: HEAD,
    reviews: APPROVAL,
    comments: [{ body: "REQUEST_CHANGES: self note", user: { login: "worker" } }],
  });
  assert.equal(own.ok, true);

  const blocking = evaluate({
    files: CLEAN_FILES,
    diffText: "",
    body: BODY,
    labels: ["auto-merge"],
    author: "worker",
    headSha: HEAD,
    comments: [{ body: "REQUEST_CHANGES: two blocking findings", user: { login: "reviewer" } }],
  });
  assert.equal(blocking.ok, false);
  assert.deepEqual(blocking.changesRequestedBy, ["reviewer"]);
  assert.ok(blocking.findings.some((finding) => finding.rule === "review_changes_requested"));
});

test("a founder-gate label without approval fails even with green checks", () => {
  const merge = runGuardWithFakeGh("merge", prView({ labels: [{ name: "auto-merge" }, { name: "founder-gate" }] }), {
    statuses: GREEN_STATUSES,
  });
  assert.equal(merge.result.status, 0, merge.result.stderr);
  const output = JSON.parse(merge.result.stdout);
  assert.equal(output.eligible, false);
  assert.equal(output.verdict.founderGateApproved, false);
  assert.ok(output.verdict.findings.some((finding) => finding.rule === "founder_gate_approval_missing"));

  const review = runGuardWithFakeGh("review", prView({ labels: [{ name: "auto-merge" }, { name: "founder-gate" }] }), {
    statuses: GREEN_STATUSES,
  });
  assert.equal(review.result.status, 1);
  assert.match(review.result.stdout, /founder_gate_approval_missing/);
});

test("a founder-gate label passes with an approving review from a non-author", () => {
  const head = "a".repeat(40);
  const reviewerApproval = [{ id: 1, state: "APPROVED", user: { login: "reviewer" }, commit_id: head, submitted_at: "2027-01-01T09:00:00Z" }];
  const verdict = evaluate({
    files: CLEAN_FILES,
    diffText: "",
    body: BODY,
    labels: ["auto-merge", "founder-gate"],
    author: "worker",
    headSha: head,
    reviews: reviewerApproval,
  });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.founderGateApproved, true);
  assert.deepEqual(verdict.approvedBy, ["reviewer"]);

  const review = runGuardWithFakeGh("review", prView({ labels: [{ name: "auto-merge" }, { name: "founder-gate" }] }), {
    statuses: GREEN_STATUSES,
    reviews: reviewerApproval,
  });
  assert.equal(review.result.status, 0, review.result.stdout);

  const authorSelfApproval = evaluate({
    files: CLEAN_FILES,
    diffText: "",
    body: BODY,
    labels: ["auto-merge", "founder-gate"],
    author: "worker",
    headSha: head,
    reviews: [{ id: 1, state: "APPROVED", user: { login: "worker" }, commit_id: head, submitted_at: "2027-01-01T09:00:00Z" }],
  });
  assert.equal(authorSelfApproval.ok, false);
  assert.equal(authorSelfApproval.founderGateApproved, false);
});

test("risk:high needs the founder-gate-approved label and an independent approval on the head", () => {
  const unapproved = evaluate({
    files: CLEAN_FILES,
    diffText: "",
    body: BODY,
    labels: ["auto-merge", "risk:high"],
    author: "worker",
    headSha: HEAD,
  });
  assert.equal(unapproved.ok, false);
  assert.ok(unapproved.findings.some((finding) => finding.rule === "founder_gate_approval_missing"));
  assert.ok(unapproved.findings.some((finding) => finding.rule === "review_approval_missing"));

  const labelled = evaluate({
    files: CLEAN_FILES,
    diffText: "",
    body: BODY,
    labels: ["auto-merge", "risk:high", "founder-gate-approved"],
    author: "worker",
    headSha: HEAD,
  });
  assert.equal(labelled.founderGateApproved, true);
  assert.equal(labelled.ok, false);
  assert.ok(labelled.findings.some((finding) => finding.rule === "review_approval_missing"));

  const approved = evaluate({
    files: CLEAN_FILES,
    diffText: "",
    body: BODY,
    labels: ["auto-merge", "risk:high", "founder-gate-approved"],
    author: "worker",
    headSha: HEAD,
    reviews: APPROVAL,
  });
  assert.equal(approved.ok, true);
});

test("green checks with an independent approval on the exact head pass the review guard", () => {
  const review = runGuardWithFakeGh("review", prView(), { statuses: GREEN_STATUSES, reviews: APPROVAL });
  assert.equal(review.result.status, 0, review.result.stdout);
  assert.match(review.result.stdout, /Automated review — PASS/);
});

test("a green PR with no independent review fails the review guard closed", () => {
  for (const labels of [[{ name: "auto-merge" }], [{ name: "risk:low" }]]) {
    const review = runGuardWithFakeGh("review", prView({ labels }), { statuses: GREEN_STATUSES, reviews: [] });
    assert.equal(review.result.status, 1, review.result.stdout);
    assert.match(review.result.stdout, /review_approval_missing/);
  }
  const merge = runGuardWithFakeGh("merge", prView(), { statuses: GREEN_STATUSES, reviews: [] });
  assert.equal(merge.result.status, 0, merge.result.stderr);
  const output = JSON.parse(merge.result.stdout);
  assert.equal(output.eligible, false);
  assert.ok(output.verdict.findings.some((finding) => finding.rule === "review_approval_missing"));
});

test("an approval on an older head never counts for the current head", () => {
  const oldHead = "a".repeat(40);
  const newHead = "b".repeat(40);
  const staleReview = {
    id: 1,
    state: "COMMENTED",
    user: { login: "reviewer" },
    commit_id: oldHead,
    body: `**APPROVE** — independent review (second model), head \`${oldHead}\`.`,
    submitted_at: "2027-01-01T09:00:00Z",
  };
  const verdict = evaluate({
    files: CLEAN_FILES,
    diffText: "",
    body: BODY,
    labels: ["risk:low"],
    author: "worker",
    headSha: newHead,
    reviews: [staleReview],
  });
  assert.equal(verdict.ok, false);
  assert.deepEqual(verdict.approvedBy, []);
  assert.deepEqual(verdict.staleApprovedBy, ["reviewer"]);
  assert.ok(verdict.findings.some((finding) => finding.rule === "review_approval_missing"));

  const namedMismatch = evaluate({
    files: CLEAN_FILES,
    diffText: "",
    body: BODY,
    labels: ["risk:low"],
    author: "worker",
    headSha: newHead,
    reviews: [{ ...staleReview, commit_id: newHead }],
  });
  assert.equal(namedMismatch.ok, false);
  assert.deepEqual(namedMismatch.approvedBy, []);

  const review = runGuardWithFakeGh("review", prView({ headRefOid: newHead, labels: [{ name: "risk:low" }] }), {
    statuses: GREEN_STATUSES,
    reviews: [staleReview],
  });
  assert.equal(review.result.status, 1, review.result.stdout);
  assert.match(review.result.stdout, /review_approval_missing/);
});

test("a shared-account independent APPROVE comment review counts only on the exact head", () => {
  const head = "c".repeat(40);
  const approve = {
    id: 1,
    state: "COMMENTED",
    user: { login: "salikshah" },
    commit_id: head,
    body: `**APPROVE** — independent review (second model), head \`${head}\`.\n\nChecked the diff.`,
    submitted_at: "2027-01-01T12:48:37Z",
  };
  const onHead = evaluate({
    files: CLEAN_FILES,
    diffText: "",
    body: BODY,
    labels: ["risk:low"],
    author: "salikshah",
    headSha: head,
    reviews: [approve],
  });
  assert.equal(onHead.ok, true);
  assert.deepEqual(onHead.approvedBy, ["salikshah"]);

  const wrongHead = evaluate({
    files: CLEAN_FILES,
    diffText: "",
    body: BODY,
    labels: ["risk:low"],
    author: "salikshah",
    headSha: "d".repeat(40),
    reviews: [approve],
  });
  assert.equal(wrongHead.ok, false);
  assert.deepEqual(wrongHead.approvedBy, []);
  assert.ok(wrongHead.findings.some((finding) => finding.rule === "review_approval_missing"));

  const plainComment = evaluate({
    files: CLEAN_FILES,
    diffText: "",
    body: BODY,
    labels: ["risk:low"],
    author: "salikshah",
    headSha: head,
    reviews: [{ ...approve, body: "APPROVE: looks fine" }],
  });
  assert.equal(plainComment.ok, false);
});

test("a shared-account REQUEST_CHANGES verdict blocks the review guard", () => {
  const head = "c".repeat(40);
  const request = {
    id: 1,
    state: "COMMENTED",
    user: { login: "salikshah" },
    commit_id: head,
    body: `**REQUEST_CHANGES** — independent review (second model), head \`${head}\`.\n\nTwo blocking findings.`,
    submitted_at: "2027-01-01T08:30:09Z",
  };
  const verdict = evaluate({
    files: CLEAN_FILES,
    diffText: "",
    body: BODY,
    labels: ["risk:low"],
    author: "salikshah",
    headSha: head,
    reviews: [request],
  });
  assert.equal(verdict.ok, false);
  assert.deepEqual(verdict.changesRequestedBy, ["salikshah"]);
  assert.ok(verdict.findings.some((finding) => finding.rule === "review_changes_requested"));
});

test("parses APPROVE and REQUEST_CHANGES verdicts from bold comment-review bodies", () => {
  assert.equal(reviewVerdictFromBody("**APPROVE** — independent review (second model), head `abc1234`."), "APPROVE");
  assert.equal(reviewVerdictFromBody("**REQUEST_CHANGES** — independent review (second model), head `abc1234`."), "REQUEST_CHANGES");
  assert.equal(reviewVerdictFromBody("Independent review (second model, PLAN CRITIC thread) — **APPROVE**, head `abc1234`."), "APPROVE");
  assert.equal(reviewVerdictFromBody("APPROVE WITH CHANGES — head `abc1234`."), null);
  assert.equal(reviewVerdictFromBody("LGTM"), null);
});
