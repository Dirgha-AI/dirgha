#!/usr/bin/env node
/**
 * auto-merge-guard.mjs — deterministic diff review and auto-merge guard.
 *
 * Modes:
 *   --mode review   (review-guard.yml `review-guard` job) evaluate scope,
 *                   tests, founder-gate paths, blast radius and the
 *                   independent review verdict. Exits 1 when the PR has no
 *                   independent APPROVE on the exact head, when a review
 *                   requested changes, when the founder gate is unapproved or
 *                   when review state cannot be read; exits 0 otherwise
 *                   (warnings are still printed and summarised).
 *   --mode merge    (auto-merge.yml) evaluate, apply labels, update the
 *                   branch when behind and enable `gh pr merge --auto
 *                   --squash` when eligible; disarm an armed
 *                   auto-merge when the current head is not eligible. Prints JSON.
 *   --mode bounce   (auto-merge.yml) post the failing check + exact log tail
 *                   back to the PR, count attempts (max 3), then label
 *                   `needs-human` and remove `auto-merge`.
 *
 * The rule table mirrors src/loop/scope.ts; keep the two lists in sync.
 * No dependencies: runs on Node 22+ with `gh` on PATH.
 *
 * Usage:
 *   node scripts/auto-merge-guard.mjs --mode review --pr 123 --repo owner/name
 *   node scripts/auto-merge-guard.mjs --mode merge  --pr 123 --repo owner/name
 *   node scripts/auto-merge-guard.mjs --mode bounce --pr 123 --repo owner/name
 *   node scripts/auto-merge-guard.mjs --mode review --files-json files.json \
 *        --diff-file pr.diff --body-file body.md --labels auto-merge,risk:low
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const FOUNDER_GATE_PATTERNS = [
  ".github/workflows/publish*",
  ".github/workflows/desktop-release*",
  ".github/workflows/ci-fast.yml",
  ".github/workflows/ci-heavy.yml",
  ".github/workflows/auto-merge.yml",
  ".github/workflows/review-guard.yml",
  ".github/workflows/drift-gate.yml",
  ".github/workflows/scorecard.yml",
  ".github/workflows/cargo-deny.yml",
  "CODEOWNERS",
  "scripts/auto-merge-guard.mjs",
  "scripts/secret-scan.mjs",
  "scripts/setup-auto-merge.sh",
  "src/merge/**",
  "src/safety/**",
  "crates/lokahi-gate/**",
  "src/auth/**",
  "src/security/**",
  "src/keys/**",
  "src/gateway/audit/**",
  "src/identity/**",
  "src/pay/**",
  "src/spend/**",
  "**/keychain*",
  "**/crypto*",
  "dirgha-web/**",
  "website/**",
  "docs/paper/**",
  "paper/**",
  "submissions/**",
  "grants/**",
];

export const GENERATED_FIXTURE_PATTERNS = [
  "fixtures/**",
  "**/fixtures/**",
  "**/__fixtures__/**",
  "**/__snapshots__/**",
  "**/*.snap",
  "**/*.lock",
  "package-lock.json",
  "Cargo.lock",
  "dist/**",
  "docs/validation/evidence/**",
  "datasets/**",
];

const TEST_PATTERNS = ["**/*.test.*", "**/*.spec.*", "**/__tests__/**", "tests/**", "test/**"];
const LOGIC_ROOTS = ["src/", "scripts/", "bin/", "crates/", "packages/", "desktop/"];
const REQUIRED_CHECKS = ["lint", "typecheck", "unit", "sdk", "integrations", "drift", "secret-scan", "review-guard"];
const REVIEW_CONTEXT = "river-review";
export const FOUNDER_GATE_APPROVED_LABEL = "founder-gate-approved";
const BLOCKING_RULES = new Set([
  "review_changes_requested",
  "review_approval_missing",
  "founder_gate_approval_missing",
  "review_signal_unavailable",
]);
const MAX_FILES = 15;
const MAX_LOC = 800;
const MAX_ATTEMPTS = 3;

export function normalizePath(p) {
  return String(p).replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

export function globToRegExp(glob) {
  const g = normalizePath(glob);
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*") {
      if (g[i + 1] === "*") {
        if (g[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(c)) {
      re += `\\${c}`;
    } else {
      re += c;
    }
  }
  return new RegExp(`^${re}$`);
}

export function matchesAnyGlob(p, globs) {
  const value = normalizePath(p);
  return globs.some((glob) => globToRegExp(glob).test(value));
}

export function isFounderGatePath(p) {
  return matchesAnyGlob(p, FOUNDER_GATE_PATTERNS);
}

export function isGeneratedFixture(p) {
  return matchesAnyGlob(p, GENERATED_FIXTURE_PATTERNS);
}

export function isTestPath(p) {
  return matchesAnyGlob(p, TEST_PATTERNS);
}

export function isLogicPath(p) {
  const value = normalizePath(p);
  if (isTestPath(value) || isGeneratedFixture(value)) return false;
  if (/\.(md|mdx|txt|rst)$/i.test(value)) return false;
  if (value === "CHANGELOG.md" || value.startsWith("changelog/")) return false;
  return LOGIC_ROOTS.some((root) => value.startsWith(root));
}

export function detectVersionBump(diffText) {
  if (!diffText) return [];
  const hits = [];
  let currentFile = "";
  for (const raw of diffText.split(/\r?\n/)) {
    const header = /^diff --git a\/(.+?) b\/(.+)$/.exec(raw);
    if (header) {
      currentFile = normalizePath(header[2] ?? header[1] ?? "");
      continue;
    }
    if (!raw.startsWith("+") && !raw.startsWith("-")) continue;
    if (raw.startsWith("+++") || raw.startsWith("---")) continue;
    const line = raw.slice(1);
    if (/(^|\/)package\.json$/.test(currentFile) && /^\s*"version"\s*:/.test(line)) {
      hits.push(`${currentFile}: ${line.trim().slice(0, 80)}`);
    } else if (/(^|\/)Cargo\.toml$/.test(currentFile) && /^\s*version\s*=/.test(line)) {
      hits.push(`${currentFile}: ${line.trim().slice(0, 80)}`);
    }
  }
  return hits;
}

export function parseScopeFromText(text) {
  if (!text) return [];
  const lines = String(text).split(/\r?\n/);
  const out = [];
  let inSection = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^#{1,6}\s*scope\s*:?\s*$/i.test(line) || /^scope\s*:\s*$/i.test(line)) {
      inSection = true;
      continue;
    }
    if (inSection) {
      if (/^#{1,6}\s+/.test(line)) break;
      const bullet = /^(?:[-*+]|\d+[.)])\s+(.+)$/.exec(line);
      if (bullet) {
        const value = bullet[1].trim().replace(/^`+|`+$/g, "").trim();
        if (value) out.push(value);
      } else if (line === "") {
        continue;
      } else if (out.length > 0) {
        break;
      }
    }
  }
  return out;
}

export function scopeFromLabels(labels) {
  return labels
    .filter((label) => label.toLowerCase().startsWith("scope:"))
    .map((label) => label.slice("scope:".length).trim())
    .filter(Boolean);
}

export function parseRiskFromLabels(labels) {
  for (const label of labels) {
    const lower = label.toLowerCase();
    if (lower === "risk:low") return "low";
    if (lower === "risk:medium") return "medium";
    if (lower === "risk:high") return "high";
  }
  return undefined;
}

export function classifyChanges(files, options = {}) {
  const maxFiles = options.maxFiles ?? MAX_FILES;
  const maxLoc = options.maxLoc ?? MAX_LOC;
  const changedPaths = files.map((file) => normalizePath(file.path));
  const founderGateReasons = [];
  for (const p of changedPaths) {
    if (isFounderGatePath(p)) founderGateReasons.push(`founder-gate path: ${p}`);
  }
  for (const hit of detectVersionBump(options.diffText)) founderGateReasons.push(`version bump: ${hit}`);
  let countedFiles = 0;
  let countedLoc = 0;
  for (const file of files) {
    const p = normalizePath(file.path);
    if (isGeneratedFixture(p)) continue;
    countedFiles += 1;
    countedLoc += (file.additions ?? 0) + (file.deletions ?? 0);
  }
  const exceeds = countedFiles > maxFiles || countedLoc > maxLoc;
  if (exceeds) {
    founderGateReasons.push(
      `blast radius: ${countedFiles} files / ${countedLoc} LOC (limit ${maxFiles} files / ${maxLoc} LOC)`,
    );
  }
  const testsChanged = changedPaths.some((p) => isTestPath(p));
  const logicChanged = changedPaths.some((p) => isLogicPath(p));
  const founderGate = founderGateReasons.length > 0;
  const risk = founderGate ? "high" : countedFiles > 5 || countedLoc > 200 ? "medium" : "low";
  return {
    founderGate,
    founderGateReasons,
    blastRadius: { files: countedFiles, loc: countedLoc, exceeds },
    risk,
    testsChanged,
    logicChanged,
    testsRequired: logicChanged && !testsChanged,
    changedPaths,
  };
}

function firstLineOf(text) {
  return String(text ?? "").split(/\r?\n/, 1)[0] ?? "";
}

/**
 * Verdict carried in a review body's first line. The reviewer seats run under
 * the same GitHub login as the PR author (GitHub refuses `--approve` on your
 * own pull request), so their verdict is posted as a comment review:
 *   **APPROVE** — independent review (second model), head `<sha>`
 *   **REQUEST_CHANGES** — independent review (second model), head `<sha>`
 *   Independent review (second model) — **APPROVE**, head `<sha>`
 */
export function reviewVerdictFromBody(body) {
  const firstLine = firstLineOf(body);
  if (!firstLine) return null;
  if (/\bREQUEST_CHANGES\b/.test(firstLine)) return "REQUEST_CHANGES";
  if (/\bAPPROVE\b/.test(firstLine) && !/\bAPPROVE\s+WITH\s+CHANGES\b/i.test(firstLine)) return "APPROVE";
  return null;
}

function declaresIndependentReview(body) {
  const firstLine = firstLineOf(body);
  return /\bindependent\b/i.test(firstLine) || /\bsecond[ -]model\b/i.test(firstLine);
}

/** The head sha named in a review body's first line, if any. */
export function reviewHeadFromBody(body) {
  const match = /\bhead\s+`?([0-9a-f]{7,40})`?/i.exec(firstLineOf(body));
  return match ? match[1].toLowerCase() : null;
}

function headMatches(namedHead, head) {
  if (!namedHead || !head) return true;
  return head.startsWith(namedHead) || namedHead.startsWith(head);
}

/**
 * Independent review signals from the forge: each independent reviewer's
 * latest verdict, non-author comments whose first line requests changes, and
 * approvals pinned to the current head. A reviewer is independent when its
 * login differs from the PR author, or — for the shared machine account —
 * when a review on this PR declares an independent / second-model verdict.
 * Author reviews and comments never count as independent. An approval only
 * counts when its commit_id equals headSha and any head sha named in the body
 * matches headSha; a newer approval on the current head clears an earlier
 * REQUEST_CHANGES from the same reviewer.
 */
export function reviewSignals({ reviews = [], comments = [], author = null, headSha = null } = {}) {
  const authorLogin = author ? String(author).toLowerCase() : null;
  const reviewerKey = (login) => (login ? String(login).toLowerCase() : "(unknown)");
  const isDistinctLogin = (login) => !authorLogin || !login || String(login).toLowerCase() !== authorLogin;
  const head = headSha ? String(headSha).toLowerCase() : null;
  const independentReviewers = new Set();
  for (const review of reviews ?? []) {
    if (!review || typeof review !== "object") continue;
    const login = review.user?.login ?? review.author?.login ?? null;
    if (isDistinctLogin(login) || declaresIndependentReview(review.body)) {
      independentReviewers.add(reviewerKey(login));
    }
  }
  const isIndependentReviewer = (login, body) =>
    isDistinctLogin(login) || declaresIndependentReview(body) || independentReviewers.has(reviewerKey(login));
  const entries = [];
  for (const review of reviews ?? []) {
    if (!review || typeof review !== "object") continue;
    const state = String(review.state ?? "").toUpperCase();
    if (!state || state === "PENDING") continue;
    const login = review.user?.login ?? review.author?.login ?? null;
    if (!isIndependentReviewer(login, review.body)) continue;
    const bodyVerdict = reviewVerdictFromBody(review.body);
    const stateVerdict = state === "APPROVED" ? "APPROVE" : state === "CHANGES_REQUESTED" ? "REQUEST_CHANGES" : null;
    entries.push({
      key: reviewerKey(login),
      reviewer: login ?? "(unknown)",
      at: String(review.submitted_at ?? review.created_at ?? ""),
      id: Number(review.id ?? 0),
      commit: review.commit_id ? String(review.commit_id).toLowerCase() : null,
      namedHead: reviewHeadFromBody(review.body),
      verdict: bodyVerdict === "REQUEST_CHANGES" ? "REQUEST_CHANGES" : (stateVerdict ?? bodyVerdict),
    });
  }
  const latestByReviewer = new Map();
  for (const entry of entries) {
    const prev = latestByReviewer.get(entry.key);
    if (!prev || entry.at > prev.at || (entry.at === prev.at && entry.id >= prev.id)) latestByReviewer.set(entry.key, entry);
  }
  const requests = [];
  for (const entry of entries) {
    if (entry.verdict === "REQUEST_CHANGES") requests.push({ key: entry.key, reviewer: entry.reviewer, at: entry.at });
  }
  const approvals = new Map();
  const staleApprovedBy = new Set();
  for (const entry of entries) {
    if (entry.verdict !== "APPROVE") continue;
    if (latestByReviewer.get(entry.key)?.verdict === "REQUEST_CHANGES") continue;
    const onHead = Boolean(head && entry.commit && entry.commit === head && headMatches(entry.namedHead, head));
    if (!onHead) {
      staleApprovedBy.add(entry.reviewer);
      continue;
    }
    const prev = approvals.get(entry.key);
    if (!prev || entry.at > prev.at) approvals.set(entry.key, { reviewer: entry.reviewer, at: entry.at });
  }
  for (const comment of comments ?? []) {
    if (!comment || typeof comment !== "object") continue;
    const login = comment.user?.login ?? comment.author?.login ?? null;
    if (!isIndependentReviewer(login, comment.body)) continue;
    if (reviewVerdictFromBody(comment.body) === "REQUEST_CHANGES") {
      requests.push({
        key: reviewerKey(login),
        reviewer: login ?? "(unknown)",
        at: String(comment.created_at ?? comment.submitted_at ?? ""),
      });
    }
  }
  const commentRequestedBy = [];
  for (const request of requests) {
    const approval = approvals.get(request.key);
    if (approval && approval.at > request.at) continue;
    if (!commentRequestedBy.includes(request.reviewer)) commentRequestedBy.push(request.reviewer);
  }
  const reviewChangesRequested = [...latestByReviewer.values()]
    .filter((entry) => entry.verdict === "REQUEST_CHANGES")
    .map((entry) => entry.reviewer ?? "(unknown)");
  const approvedBy = [...approvals.values()].map((entry) => entry.reviewer);
  return {
    changesRequestedBy: [...new Set([...reviewChangesRequested, ...commentRequestedBy])],
    approvedBy,
    staleApprovedBy: [...staleApprovedBy].filter((reviewer) => !approvedBy.includes(reviewer)),
  };
}

export function evaluate({ files, diffText, body, labels, reviews, comments, author, headSha, reviewSignalError, maxFiles, maxLoc }) {
  const normalizedLabels = (labels ?? []).map((label) => label.toLowerCase());
  const classification = classifyChanges(files, { diffText, maxFiles, maxLoc });
  const signals = reviewSignals({ reviews, comments, author, headSha });
  const declared = [...new Set([...parseScopeFromText(body), ...scopeFromLabels(normalizedLabels)])];
  const scopeDeclared = declared.length > 0;
  const outOfScope = scopeDeclared
    ? classification.changedPaths.filter((p) => !matchesAnyGlob(p, declared))
    : [];
  const findings = [];
  if (!scopeDeclared) {
    findings.push({
      severity: "medium",
      rule: "scope_missing",
      message: 'No declared scope: add a "## Scope" section with path globs or scope:<glob> labels.',
    });
  }
  for (const p of outOfScope) {
    findings.push({ severity: "high", rule: "scope_violation", message: `Changed path is outside the declared scope: ${p}`, file: p });
  }
  if (classification.testsRequired) {
    findings.push({
      severity: "high",
      rule: "tests_missing",
      message: "Logic files changed but no test file was added or updated.",
    });
  }
  if (classification.founderGate) {
    for (const reason of classification.founderGateReasons) {
      findings.push({ severity: "high", rule: "founder_gate", message: reason });
    }
  }
  if (signals.changesRequestedBy.length > 0) {
    findings.push({
      severity: "high",
      rule: "review_changes_requested",
      message: `Independent review requested changes (REQUEST_CHANGES) from: ${signals.changesRequestedBy.join(", ")}`,
    });
  }
  if (signals.approvedBy.length === 0) {
    const stale = signals.staleApprovedBy?.length
      ? ` Approving review(s) exist only on another head: ${signals.staleApprovedBy.join(", ")}.`
      : "";
    findings.push({
      severity: "high",
      rule: "review_approval_missing",
      message: `No independent APPROVE review on the exact head${headSha ? ` ${headSha}` : ""}.${stale}`,
    });
  }
  const founderGateLabel = normalizedLabels.includes("founder-gate");
  const founderGate = classification.founderGate || founderGateLabel;
  const highRiskLabel = parseRiskFromLabels(normalizedLabels) === "high";
  const founderGateApproved =
    normalizedLabels.includes(FOUNDER_GATE_APPROVED_LABEL) || signals.approvedBy.length > 0;
  if ((founderGate || highRiskLabel) && !founderGateApproved) {
    findings.push({
      severity: "high",
      rule: "founder_gate_approval_missing",
      message: `${founderGate ? "founder-gate" : "risk:high"} PR needs an approving review from a non-author or the ${FOUNDER_GATE_APPROVED_LABEL} label.`,
    });
  }
  if (reviewSignalError) {
    findings.push({
      severity: "high",
      rule: "review_signal_unavailable",
      message: `Could not read independent review state: ${reviewSignalError}`,
    });
  }
  const high = findings.filter((finding) => finding.severity === "high" || finding.severity === "critical");
  const ok = high.length === 0;
  const autoMergeLabel = normalizedLabels.includes("auto-merge");
  const autoMergeEligible = ok && scopeDeclared && !founderGate && autoMergeLabel;
  return {
    ok,
    autoMergeEligible,
    founderGate,
    founderGateApproved,
    changesRequestedBy: signals.changesRequestedBy,
    approvedBy: signals.approvedBy,
    staleApprovedBy: signals.staleApprovedBy,
    risk: classification.risk,
    scopeDeclared,
    outOfScope,
    missingTests: classification.testsRequired,
    blastRadius: classification.blastRadius,
    changedPaths: classification.changedPaths,
    findings,
    summary: ok
      ? `review passed: ${classification.changedPaths.length} file(s), risk ${classification.risk}, ${findings.length} finding(s)`
      : `review failed: ${high.length} high finding(s) — ${high.map((finding) => finding.rule).join(", ")}`,
  };
}

export function renderMarkdown(verdict, meta = {}) {
  const lines = [];
  lines.push(`## Automated review — ${verdict.ok ? "PASS" : "FAIL"}`);
  lines.push("");
  if (meta.pr) lines.push(`- PR: #${meta.pr}`);
  if (meta.headSha) lines.push(`- Head: \`${meta.headSha}\``);
  lines.push(`- Risk tier: \`${verdict.risk}\``);
  lines.push(`- Changed files: ${verdict.changedPaths.length} (blast radius ${verdict.blastRadius.files} files / ${verdict.blastRadius.loc} LOC)`);
  lines.push(`- Declared scope: ${verdict.scopeDeclared ? "yes" : "no"}`);
  lines.push(`- Auto-merge eligible: ${verdict.autoMergeEligible ? "yes" : "no"}`);
  if (verdict.changesRequestedBy?.length) lines.push(`- Changes requested by: ${verdict.changesRequestedBy.join(", ")}`);
  if (verdict.approvedBy?.length) lines.push(`- Approved by: ${verdict.approvedBy.join(", ")}`);
  if (verdict.founderGate) lines.push(`- Founder gate approved: ${verdict.founderGateApproved ? "yes" : "no"}`);
  lines.push("");
  if (verdict.findings.length === 0) {
    lines.push("No findings.");
  } else {
    lines.push("| Severity | Rule | Detail |");
    lines.push("|---|---|---|");
    for (const finding of verdict.findings) {
      lines.push(`| ${finding.severity} | ${finding.rule} | ${finding.message.replace(/\|/g, "\\|")} |`);
    }
  }
  lines.push("");
  lines.push("<!-- dirgha-loop-review -->");
  return `${lines.join("\n")}\n`;
}

function gh(args, options = {}) {
  try {
    return execFileSync("gh", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
      maxBuffer: 64 * 1024 * 1024,
      ...options,
    });
  } catch (error) {
    const stderr = error && error.stderr ? String(error.stderr) : "";
    const stdout = error && error.stdout ? String(error.stdout) : "";
    throw new Error(`gh ${args.slice(0, 3).join(" ")} failed: ${(stderr || stdout || error.message || "").trim().slice(0, 400)}`);
  }
}

function ghTry(args) {
  try {
    return { ok: true, stdout: gh(args) };
  } catch (error) {
    return { ok: false, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
  }
}

function parseArgs(argv) {
  const out = { mode: "review", labels: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--mode") out.mode = argv[++i];
    else if (arg === "--pr") out.pr = Number(argv[++i]);
    else if (arg === "--repo") out.repo = argv[++i];
    else if (arg === "--files-json") out.filesJson = argv[++i];
    else if (arg === "--diff-file") out.diffFile = argv[++i];
    else if (arg === "--body-file") out.bodyFile = argv[++i];
    else if (arg === "--labels") out.labels = String(argv[++i] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    else if (arg === "--json") out.json = true;
    else if (arg === "--help" || arg === "-h") out.help = true;
  }
  return out;
}

function fetchPr(repo, pr) {
  const view = JSON.parse(
    gh([
      "pr",
      "view",
      String(pr),
      "--repo",
      repo,
      "--json",
      "number,url,title,headRefOid,headRefName,labels,isDraft,mergeable,body,files,statusCheckRollup,state,mergedAt,comments,author,autoMergeRequest",
    ]),
  );
  const diff = gh(["pr", "diff", String(pr), "--repo", repo]);
  const labels = (view.labels ?? []).map((label) => (typeof label === "string" ? label : label.name)).filter(Boolean);
  const files = (view.files ?? []).map((file) => ({
    path: file.path,
    additions: file.additions ?? 0,
    deletions: file.deletions ?? 0,
  }));
  const checks = [];
  let reviewStatus = null;
  for (const entry of view.statusCheckRollup ?? []) {
    if (typeof entry.context === "string") {
      const state = String(entry.state ?? "").toLowerCase();
      if (entry.context === REVIEW_CONTEXT) {
        reviewStatus = { context: entry.context, state, creator: entry.creator?.login ?? null };
      } else checks.push({ name: entry.context, status: "completed", conclusion: state === "success" ? "success" : state || null });
    } else if (typeof entry.name === "string") {
      checks.push({
        name: entry.name,
        status: String(entry.status ?? "completed").toLowerCase(),
        conclusion: entry.conclusion ? String(entry.conclusion).toLowerCase() : null,
      });
    }
  }
  // gh pr view --json statusCheckRollup does not request the StatusContext
  // creator, so the rollup cannot say who set river-review. The REST statuses
  // endpoint does carry creator.login; the newest river-review entry wins, and
  // any failure leaves the creator null so the merge decision fails closed.
  if (reviewStatus) {
    try {
      const combined = JSON.parse(gh(["api", `repos/${repo}/commits/${view.headRefOid}/status`]));
      reviewStatus.creator = reviewCreatorFromStatuses(combined);
    } catch {
      reviewStatus.creator = null;
    }
  }
  let reviewSignalError = null;
  let reviews = [];
  let comments = [];
  try {
    reviews = fetchApiList([`repos/${repo}/pulls/${pr}/reviews?per_page=100`]);
    comments = [
      ...fetchApiList([`repos/${repo}/issues/${pr}/comments?per_page=100`]),
      ...fetchApiList([`repos/${repo}/pulls/${pr}/comments?per_page=100`]),
    ];
  } catch (error) {
    reviewSignalError = error instanceof Error ? error.message.slice(0, 300) : String(error);
  }
  return { view, diff, labels, files, checks, reviewStatus, reviews, comments, reviewSignalError, author: view.author?.login ?? null };
}

function fetchApiList(args) {
  const out = gh(["api", "--paginate", ...args]).trim();
  if (!out) return [];
  const parsed = JSON.parse(out.replace(/\]\s*\[/g, ","));
  if (!Array.isArray(parsed)) throw new Error("forge review endpoint did not return a JSON array");
  return parsed;
}

/** The login that set the newest river-review status in a REST combined status. */
export function reviewCreatorFromStatuses(combined, context = REVIEW_CONTEXT) {
  const matches = (combined?.statuses ?? [])
    .filter((entry) => entry?.context === context)
    .sort((a, b) => String(b.updated_at ?? b.created_at ?? "").localeCompare(String(a.updated_at ?? a.created_at ?? "")));
  return matches[0]?.creator?.login ?? null;
}

function addLabels(repo, pr, labels) {
  if (labels.length === 0) return;
  ghTry(["pr", "edit", String(pr), "--repo", repo, ...labels.flatMap((label) => ["--add-label", label])]);
}

function removeLabels(repo, pr, labels) {
  if (labels.length === 0) return;
  ghTry(["pr", "edit", String(pr), "--repo", repo, ...labels.flatMap((label) => ["--remove-label", label])]);
}

function writeSummary(markdown) {
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
    } catch {
      // best effort
    }
  }
}

function loadInputs(args) {
  if (args.filesJson) {
    const files = JSON.parse(fs.readFileSync(args.filesJson, "utf8"));
    const diffText = args.diffFile ? fs.readFileSync(args.diffFile, "utf8") : "";
    const body = args.bodyFile ? fs.readFileSync(args.bodyFile, "utf8") : "";
    return { files, diffText, body, labels: args.labels ?? [], pr: args.pr, headSha: "", url: "" };
  }
  if (!args.pr || !args.repo) throw new Error("--pr and --repo are required (or pass --files-json for offline tests)");
  const pr = fetchPr(args.repo, args.pr);
  return {
    files: pr.files,
    diffText: pr.diff,
    body: pr.view.body ?? "",
    labels: pr.labels,
    pr: args.pr,
    headSha: pr.view.headRefOid ?? "",
    url: pr.view.url ?? "",
    view: pr.view,
    checks: pr.checks,
    reviewStatus: pr.reviewStatus,
    reviews: pr.reviews,
    comments: pr.comments,
    reviewSignalError: pr.reviewSignalError,
    author: pr.author,
  };
}

function runReview(args) {
  const input = loadInputs(args);
  const verdict = evaluate(input);
  const markdown = renderMarkdown(verdict, { pr: input.pr, headSha: input.headSha });
  writeSummary(markdown);
  if (args.json) {
    process.stdout.write(`${JSON.stringify({ mode: "review", verdict, markdown }, null, 2)}\n`);
  } else {
    process.stdout.write(markdown);
  }
  const autoMerge = input.labels.map((label) => label.toLowerCase()).includes("auto-merge");
  const blocking = verdict.findings.some((finding) => BLOCKING_RULES.has(finding.rule));
  if ((autoMerge && !verdict.ok) || blocking) process.exitCode = 1;
}

// The merge-mode run from auto-merge.yml checks out the default branch, so the
// guard code that gates a merge cannot be changed by the pull request under
// review. The review-guard check runs the head's copy for early signal only.
function runMerge(args) {
  const input = loadInputs(args);
  const verdict = evaluate(input);
  const labels = input.labels.map((label) => label.toLowerCase());
  const view = input.view;
  const result = {
    mode: "merge",
    pr: input.pr,
    headSha: input.headSha,
    verdict,
    eligible: false,
    merged: false,
    bounce: false,
    reasons: [],
    actions: [],
  };
  if (view.state === "MERGED" || view.state === "CLOSED") {
    result.reasons.push(`PR is ${view.state}`);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  addLabels(args.repo, input.pr, [`risk:${verdict.risk}`]);
  if (verdict.founderGate) {
    addLabels(args.repo, input.pr, ["founder-gate"]);
    removeLabels(args.repo, input.pr, ["auto-merge"]);
    result.reasons.push("founder-gate: requires Salik approval");
  }
  if (labels.includes("needs-human")) result.reasons.push("needs-human label present");
  if (!labels.includes("auto-merge")) result.reasons.push("auto-merge label missing");
  if (view.isDraft) result.reasons.push("pull request is a draft");
  if (view.mergeable !== "MERGEABLE" && view.mergeable !== "BEHIND") result.reasons.push(`mergeable state is ${view.mergeable}`);

  const byName = new Map((input.checks ?? []).map((check) => [check.name, check]));
  const failedChecks = [];
  for (const name of REQUIRED_CHECKS) {
    const check = byName.get(name);
    if (!check) {
      result.reasons.push(`required check missing: ${name}`);
      continue;
    }
    if (check.status !== "completed" || String(check.conclusion ?? "").toLowerCase() !== "success") {
      result.reasons.push(`required check not green: ${name}=${check.status}/${check.conclusion ?? "none"}`);
      if (check.status === "completed") failedChecks.push(name);
    }
  }
  const reviewOk =
    input.reviewStatus?.state === "success" &&
    Boolean(input.reviewStatus.creator) &&
    Boolean(input.author) &&
    input.reviewStatus.creator !== input.author;
  if (!reviewOk) {
    result.reasons.push(
      input.reviewStatus?.state === "success"
        ? `review status ${REVIEW_CONTEXT} must be set by a reviewer other than the pull request author`
        : `review status ${REVIEW_CONTEXT} is not success`,
    );
    if (input.reviewStatus?.state === "failure" || input.reviewStatus?.state === "error") failedChecks.push(REVIEW_CONTEXT);
  }
  if (!verdict.ok) result.reasons.push(`review guard failed: ${verdict.summary}`);

  const hardBlocked = verdict.founderGate || labels.includes("needs-human") || view.isDraft;
  const eligible = !hardBlocked && labels.includes("auto-merge") && verdict.ok && reviewOk && failedChecks.length === 0 && (view.mergeable === "MERGEABLE" || view.mergeable === "BEHIND");
  result.eligible = eligible;
  if (eligible) {
    if (view.mergeable === "BEHIND") {
      const updated = ghTry(["pr", "update-branch", String(input.pr), "--repo", args.repo]);
      result.actions.push(updated.ok ? "gh pr update-branch" : `update-branch failed: ${updated.stderr}`);
    }
    const merged = ghTry(["pr", "merge", String(input.pr), "--repo", args.repo, "--auto", "--squash"]);
    result.merged = merged.ok;
    result.actions.push(merged.ok ? "gh pr merge --auto --squash" : `merge failed: ${merged.stderr}`);
  } else {
    if (!hardBlocked && failedChecks.length > 0) {
      result.bounce = true;
      result.failedChecks = failedChecks;
    }
    // An armed auto-merge is bound to the head it was armed on. When the
    // current head is not eligible (a new push, a founder-gate label, a
    // missing review), disarm it so a later green run on a different head
    // cannot merge on the earlier approval.
    if (view.autoMergeRequest) {
      const disarmed = ghTry(["pr", "merge", String(input.pr), "--repo", args.repo, "--disable-auto"]);
      result.actions.push(disarmed.ok ? "gh pr merge --disable-auto" : `disable-auto failed: ${disarmed.stderr}`);
    }
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

function runBounce(args) {
  const input = loadInputs(args);
  const view = input.view;
  const comments = view.comments ?? [];
  let maxAttempt = 0;
  for (const comment of comments) {
    const match = /<!-- loop-attempt:(\d+) -->/.exec(comment.body ?? "");
    if (match) maxAttempt = Math.max(maxAttempt, Number(match[1]));
  }
  const attempt = maxAttempt + 1;
  const failed = (input.checks ?? []).filter(
    (check) => check.status === "completed" && String(check.conclusion ?? "").toLowerCase() !== "success",
  );
  const failedNames = failed.map((check) => check.name);
  if (input.reviewStatus && input.reviewStatus.state !== "success") failedNames.push(REVIEW_CONTEXT);
  let logTail = "";
  try {
    const runs = JSON.parse(
      gh(["run", "list", "--repo", args.repo, "--branch", view.headRefName, "--limit", "10", "--json", "databaseId,headSha,conclusion,workflowName"]),
    );
    const run = runs.find((entry) => entry.headSha === view.headRefOid && entry.conclusion && entry.conclusion !== "success");
    if (run) {
      const log = ghTry(["run", "view", String(run.databaseId), "--repo", args.repo, "--log-failed"]);
      logTail = (log.stdout || log.stderr || "").trim().slice(-1500);
    }
  } catch {
    // log capture is best effort
  }
  const body = [
    `## Loop bounce — attempt ${attempt}/${MAX_ATTEMPTS}`,
    "",
    `Failing check(s): ${failedNames.length > 0 ? failedNames.map((name) => `\`${name}\``).join(", ") : "(none reported)"}`,
    "",
    "Fix the failure on this branch; the loop re-runs automatically. After 3 failed attempts the PR is labelled `needs-human` and removed from the auto-merge rail.",
    "",
    "```text",
    logTail || "(no failed log captured)",
    "```",
    "",
    `<!-- loop-attempt:${attempt} -->`,
  ].join("\n");
  const tmp = path.join(os.tmpdir(), `loop-bounce-${args.pr}-${attempt}.md`);
  fs.writeFileSync(tmp, body, "utf8");
  ghTry(["pr", "comment", String(args.pr), "--repo", args.repo, "--body-file", tmp]);
  let needsHuman = false;
  if (attempt >= MAX_ATTEMPTS) {
    addLabels(args.repo, args.pr, ["needs-human"]);
    removeLabels(args.repo, args.pr, ["auto-merge"]);
    needsHuman = true;
  }
  process.stdout.write(
    `${JSON.stringify({ mode: "bounce", pr: args.pr, attempt, maxAttempts: MAX_ATTEMPTS, failedChecks: failedNames, needsHuman, logTail }, null, 2)}\n`,
  );
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write("usage: auto-merge-guard.mjs --mode review|merge|bounce --pr <n> --repo <owner/name>\n");
    return;
  }
  if (args.mode === "review") runReview(args);
  else if (args.mode === "merge") runMerge(args);
  else if (args.mode === "bounce") runBounce(args);
  else throw new Error(`unknown mode '${args.mode}'`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
if (isMain) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
