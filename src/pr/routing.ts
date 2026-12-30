/**
 * Deterministic PR routing and non-executing merge-train plan (W1-06 slice).
 *
 * `routePullRequest` maps changed files to reviewers and required approvals
 * using path globs, an optional owner map and precedence rules. It never
 * calls a forge and never approves anything: the author is always excluded
 * from reviewers (a fake actor cannot self-approve), overlapping rules are
 * unioned in priority/id order, and files no rule or owner matches are
 * reported in `unmatchedFiles` instead of being silently dropped.
 *
 * `planMergeTrain` orders open PRs respecting `stackedOn` dependencies and
 * marks each one merge / skip / block from conflicts, checks and approval
 * state. It produces an ordered plan only — no merge is ever executed here.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export const PR_ROUTING_SCHEMA = "dirgha.pr-routing.v1" as const;
export const PR_MERGE_TRAIN_SCHEMA = "dirgha.pr-merge-train.v1" as const;

export interface RoutingRule {
  id: string;
  /** Path globs (`**`, `*`, `?`) matched against repo-relative POSIX paths. */
  paths: string[];
  reviewers: string[];
  /** Reviewers required for approval; must be non-empty for a merge to pass. */
  required?: string[];
  /** Force at least one human approval when this rule matches. */
  requireHuman?: boolean;
  /** Higher priority is evaluated first (order affects only the rationale). */
  priority?: number;
}

export interface RoutePullRequestInput {
  files: Array<{ path: string } | string>;
  rules: RoutingRule[];
  /** Optional path-owner map: `{ "src/pr/**": ["pr-owner"] }`. */
  owners?: Record<string, string[]>;
  fallbackReviewers?: string[];
  maxReviewers?: number;
  author?: string;
}

export interface RoutePullRequestResult {
  schema: typeof PR_ROUTING_SCHEMA;
  reviewers: string[];
  required: string[];
  requiredHuman: boolean;
  matchedRules: string[];
  unmatchedFiles: string[];
  rationale: string[];
  unresolved: boolean;
}

export interface MergeTrainPr {
  number: number;
  head?: string;
  base?: string;
  stackedOn?: number;
  files?: string[];
  checks: "green" | "pending" | "failed" | "missing";
  conflicts?: boolean;
  approved?: boolean;
  requiresApproval?: boolean;
}

export interface MergeTrainInput {
  prs: MergeTrainPr[];
  /** Maximum PRs in the plan (default 20). */
  maxPrs?: number;
}

export interface MergeTrainEntry {
  number: number;
  position: number | null;
  action: "merge" | "skip" | "block";
  reason: string;
  dependsOn: number[];
}

export interface MergeTrainPlan {
  schema: typeof PR_MERGE_TRAIN_SCHEMA;
  ordered: number[];
  blocked: number[];
  skipped: number[];
  plan: MergeTrainEntry[];
}

export const DEFAULT_ROUTING_RULES: readonly RoutingRule[] = [
  {
    id: "security-core",
    paths: ["src/safety/**", "src/receipts/**", "src/approvals/**", "src/identity/**", "src/pay/**", "src/spend/**"],
    reviewers: ["security-team"],
    required: ["security-owner"],
    requireHuman: true,
    priority: 100,
  },
  {
    id: "control-plane",
    paths: ["packages/control-plane/**"],
    reviewers: ["control-plane-team"],
    required: ["control-plane-owner"],
    priority: 80,
  },
  {
    id: "desktop",
    paths: ["desktop/**"],
    reviewers: ["desktop-team"],
    priority: 60,
  },
  {
    id: "docs",
    paths: ["docs/**", "**/*.md"],
    reviewers: ["docs-reviewer"],
    priority: 20,
  },
];

function globToRegExp(pattern: string): RegExp {
  let out = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`${out}$`);
}

export function matchPathGlob(pattern: string, filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  return globToRegExp(pattern.replace(/\\/g, "/")).test(normalized);
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

/**
 * Route changed files to reviewers and required approvers. Deterministic for
 * the same input; the author is never included in `reviewers` or `required`.
 */
export function routePullRequest(input: RoutePullRequestInput): RoutePullRequestResult {
  const files = input.files
    .map((f) => (typeof f === "string" ? f : f.path))
    .map((p) => p.replace(/\\/g, "/"))
    .filter((p) => p.length > 0);
  const author = input.author?.trim();
  const rules = [...input.rules].sort((a, b) => {
    const prio = (b.priority ?? 0) - (a.priority ?? 0);
    if (prio !== 0) return prio;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const reviewers = new Set<string>();
  const required = new Set<string>();
  const matchedRules: string[] = [];
  const rationale: string[] = [];
  let requiredHuman = false;
  const matched = new Set<string>();

  for (const rule of rules) {
    const hits = files.filter((file) => rule.paths.some((pattern) => matchPathGlob(pattern, file)));
    if (hits.length === 0) continue;
    matchedRules.push(rule.id);
    for (const file of hits) matched.add(file);
    for (const reviewer of rule.reviewers) reviewers.add(reviewer);
    for (const approver of rule.required ?? []) required.add(approver);
    if (rule.requireHuman === true) requiredHuman = true;
    rationale.push(`rule ${rule.id} matched ${hits.length} file(s): ${hits.join(", ")}`);
  }

  if (input.owners) {
    for (const [pattern, list] of Object.entries(input.owners)) {
      const hits = files.filter((file) => matchPathGlob(pattern, file));
      if (hits.length === 0) continue;
      for (const file of hits) matched.add(file);
      for (const owner of list) reviewers.add(owner);
      rationale.push(`owner ${pattern} matched ${hits.length} file(s)`);
    }
  }

  const unmatchedFiles = sortedUnique(files.filter((file) => !matched.has(file)));
  if (unmatchedFiles.length > 0 && input.fallbackReviewers) {
    for (const reviewer of input.fallbackReviewers) reviewers.add(reviewer);
    rationale.push(`fallback reviewers for ${unmatchedFiles.length} unmatched file(s)`);
  }

  if (author) {
    reviewers.delete(author);
    required.delete(author);
    rationale.push(`author ${author} excluded from reviewers and required approvers`);
  }

  const maxReviewers = Math.max(1, input.maxReviewers ?? 8);
  const requiredList = sortedUnique(required);
  const reviewerList = sortedUnique(reviewers);
  const capped = [
    ...requiredList,
    ...reviewerList.filter((r) => !requiredList.includes(r)),
  ].slice(0, Math.max(maxReviewers, requiredList.length));

  const unresolved =
    unmatchedFiles.length > 0 && capped.length === 0 ? true : requiredList.length > 0 && capped.length === 0;
  return {
    schema: PR_ROUTING_SCHEMA,
    reviewers: capped,
    required: requiredList,
    requiredHuman,
    matchedRules,
    unmatchedFiles,
    rationale,
    unresolved,
  };
}

/** Deduplicate repeated webhook deliveries by id, preserving order. */
export function dedupeDeliveries(
  existing: readonly string[],
  deliveryId: string,
): { duplicate: boolean; deliveries: string[] } {
  if (existing.includes(deliveryId)) return { duplicate: true, deliveries: [...existing] };
  return { duplicate: false, deliveries: [...existing, deliveryId] };
}

/**
 * Build an ordered, non-executing merge-train plan. PRs with a `stackedOn`
 * dependency appear after their parent; a dependency on a missing or blocked
 * PR blocks the child. `merge` entries satisfy every check; `skip` entries
 * are already merged/closed or superseded (none in this input shape); a PR
 * with failing/missing/pending checks, conflicts, missing approval or a
 * dependency cycle is `block`.
 */
export function planMergeTrain(input: MergeTrainInput): MergeTrainPlan {
  const maxPrs = Math.max(1, input.maxPrs ?? 20);
  const byNumber = new Map<number, MergeTrainPr>();
  for (const pr of input.prs) byNumber.set(pr.number, pr);
  const entries = new Map<number, MergeTrainEntry>();
  const visiting = new Set<number>();

  const evaluate = (pr: MergeTrainPr): MergeTrainEntry => {
    const existing = entries.get(pr.number);
    if (existing) return existing;
    const dependsOn = pr.stackedOn !== undefined ? [pr.stackedOn] : [];
    const blocked = (reason: string): MergeTrainEntry => ({
      number: pr.number,
      position: null,
      action: "block",
      reason,
      dependsOn,
    });
    if (visiting.has(pr.number)) return blocked("dependency cycle in stackedOn");
    visiting.add(pr.number);
    let entry: MergeTrainEntry;
    if (pr.conflicts === true) {
      entry = blocked("merge conflict");
    } else if (pr.checks === "failed") {
      entry = blocked("required checks failed");
    } else if (pr.checks === "missing") {
      entry = blocked("required checks missing");
    } else if (pr.checks === "pending") {
      entry = blocked("required checks pending");
    } else if ((pr.requiresApproval ?? true) && pr.approved !== true) {
      entry = blocked("approval required");
    } else if (pr.stackedOn !== undefined) {
      const parent = byNumber.get(pr.stackedOn);
      if (!parent) {
        entry = blocked(`stacked on missing PR #${pr.stackedOn}`);
      } else {
        const parentEntry = evaluate(parent);
        if (parentEntry.action !== "merge") {
          entry = blocked(`stacked on blocked PR #${pr.stackedOn}`);
        } else {
          entry = {
            number: pr.number,
            position: null,
            action: "merge",
            reason: `ready (after #${pr.stackedOn})`,
            dependsOn,
          };
        }
      }
    } else {
      entry = { number: pr.number, position: null, action: "merge", reason: "ready", dependsOn };
    }
    visiting.delete(pr.number);
    entries.set(pr.number, entry);
    return entry;
  };

  for (const pr of input.prs) evaluate(pr);

  // Topological order by number among ready PRs; blocked PRs keep number order.
  const ready = [...entries.values()].filter((e) => e.action === "merge");
  const orderedReady: number[] = [];
  const remaining = new Set(ready.map((e) => e.number));
  const readyMap = new Map(ready.map((e) => [e.number, e]));
  while (remaining.size > 0) {
    const next = [...remaining]
      .filter((n) => (readyMap.get(n)!.dependsOn).every((d) => !remaining.has(d)))
      .sort((a, b) => a - b)[0];
    if (next === undefined) break;
    orderedReady.push(next);
    remaining.delete(next);
  }
  for (const n of [...remaining].sort((a, b) => a - b)) orderedReady.push(n);

  const limited = orderedReady.slice(0, maxPrs);
  const blocked = [...entries.values()]
    .filter((e) => e.action === "block")
    .map((e) => e.number)
    .sort((a, b) => a - b);
  const plan: MergeTrainEntry[] = [];
  limited.forEach((number, index) => {
    const entry = readyMap.get(number)!;
    plan.push({ ...entry, position: index + 1 });
  });
  for (const number of blocked) plan.push(entries.get(number)!);
  return {
    schema: PR_MERGE_TRAIN_SCHEMA,
    ordered: limited,
    blocked,
    skipped: [],
    plan,
  };
}
