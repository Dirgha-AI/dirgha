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
 * `planMergeTrain` has moved to `merge-train.ts`; its re-export preserves the
 * original import path while using the real merge gate from `merge check`.
 * It produces a plan only and never executes a merge; CLI queue entries use
 * full merge-gate evidence instead of the old coarse check/approval summary.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export const PR_ROUTING_SCHEMA = "dirgha.pr-routing.v1" as const;
export { PR_MERGE_TRAIN_SCHEMA, planMergeTrain } from './merge-train.js';
export type { MergeTrainPr, MergeTrainInput, MergeTrainEntry, MergeTrainPlan } from './merge-train.js';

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
