import { describe, expect, it } from "vitest";
import {
  DEFAULT_ROUTING_RULES,
  PR_MERGE_TRAIN_SCHEMA,
  PR_ROUTING_SCHEMA,
  dedupeDeliveries,
  matchPathGlob,
  planMergeTrain,
  routePullRequest,
} from "../routing.js";

describe("PR path routing", () => {
  it("routes security paths with a required human approver", () => {
    const result = routePullRequest({
      files: ["src/safety/classifier.ts", "docs/guide.md"],
      rules: [...DEFAULT_ROUTING_RULES],
      author: "alice",
    });
    expect(result.schema).toBe(PR_ROUTING_SCHEMA);
    expect(result.matchedRules).toEqual(["security-core", "docs"]);
    expect(result.reviewers).toEqual(["security-owner", "docs-reviewer", "security-team"]);
    expect(result.required).toEqual(["security-owner"]);
    expect(result.requiredHuman).toBe(true);
    expect(result.unmatchedFiles).toEqual([]);
    expect(result.unresolved).toBe(false);
  });

  it("never lets the author review or approve their own change", () => {
    const result = routePullRequest({
      files: ["src/safety/classifier.ts"],
      rules: [...DEFAULT_ROUTING_RULES],
      author: "security-owner",
    });
    expect(result.reviewers).not.toContain("security-owner");
    expect(result.required).toEqual([]);
    expect(result.rationale.join(" ")).toContain("excluded");
  });

  it("unions overlapping rules in priority order and applies owners and caps", () => {
    const rules = [
      { id: "low", paths: ["src/**"], reviewers: ["low-a", "low-b"], priority: 1 },
      { id: "high", paths: ["src/pr/**"], reviewers: ["high-a"], priority: 10 },
    ];
    const result = routePullRequest({
      files: ["src/pr/routing.ts"],
      rules,
      owners: { "src/pr/**": ["pr-owner"] },
    });
    expect(result.matchedRules).toEqual(["high", "low"]);
    expect(result.reviewers).toEqual(["high-a", "low-a", "low-b", "pr-owner"]);
    expect(result.unmatchedFiles).toEqual([]);
    const capped = routePullRequest({
      files: ["src/pr/routing.ts"],
      rules,
      owners: { "src/pr/**": ["pr-owner"] },
      maxReviewers: 2,
    });
    expect(capped.reviewers).toEqual(["high-a", "low-a"]);
  });

  it("reports unmatched files instead of dropping them", () => {
    const result = routePullRequest({
      files: ["tools/odd.bin"],
      rules: [...DEFAULT_ROUTING_RULES],
    });
    expect(result.unmatchedFiles).toEqual(["tools/odd.bin"]);
    expect(result.reviewers).toEqual([]);
    expect(result.unresolved).toBe(true);
    const fallback = routePullRequest({
      files: ["tools/odd.bin"],
      rules: [...DEFAULT_ROUTING_RULES],
      fallbackReviewers: ["maintainers"],
    });
    expect(fallback.reviewers).toEqual(["maintainers"]);
    expect(fallback.unresolved).toBe(false);
  });

  it("matches globs deterministically", () => {
    expect(matchPathGlob("src/safety/**", "src/safety/guard/engine.ts")).toBe(true);
    expect(matchPathGlob("**/*.md", "README.md")).toBe(true);
    expect(matchPathGlob("src/*.ts", "src/a/b.ts")).toBe(false);
    expect(matchPathGlob("src/?.ts", "src/a.ts")).toBe(true);
  });

  it("deduplicates repeated webhook deliveries", () => {
    const first = dedupeDeliveries([], "delivery-1");
    expect(first.duplicate).toBe(false);
    expect(first.deliveries).toEqual(["delivery-1"]);
    const second = dedupeDeliveries(first.deliveries, "delivery-1");
    expect(second.duplicate).toBe(true);
    expect(second.deliveries).toEqual(["delivery-1"]);
  });
});

import { trainPr } from './train-fixture.js';

describe("merge-train plan", () => {
  it("uses the real merge gate, blocks conflicts and orders a parent before its child", () => {
    const plan = planMergeTrain({
      prs: [
        trainPr(2, { stackedOn: 1 }),
        trainPr(1),
        trainPr(3, { gate: { mergeable: 'CONFLICTING' } }),
        trainPr(4, { stackedOn: 3 }),
        trainPr(5, { stackedOn: 999 }),
      ],
    });
    expect(plan.schema).toBe(PR_MERGE_TRAIN_SCHEMA);
    expect(plan.mode).toBe('plan');
    expect(plan.ordered).toEqual([1, 2]);
    expect(plan.blocked).toEqual([3, 4, 5]);
    expect(plan.plan.map((entry) => entry.number)).toEqual([1, 2, 3, 4, 5]);
    expect(plan.plan.map((entry) => entry.gate.verdict)).toEqual(['allow', 'allow', 'refuse', 'allow', 'allow']);
    expect(plan.plan[2]!.reason).toContain('mergeable: mergeable state is CONFLICTING');
    expect(plan.plan[3]!.reason).toContain('parent PR #3 is blocked');
    expect(plan.plan[4]!.reason).toContain('missing from the queue');
    expect(plan.plan.every((entry) => entry.executed === false)).toBe(true);
    expect(plan.plan[0]!.gate.gates.filter((gate) => gate.status === 'pass')).toHaveLength(10);
    expect(plan.plan[1]!.gate.headSha).toBe(trainPr(2).gate.headSha);
  });

  it("fails closed on cycles and returns skipped ready PRs separately from blocked PRs", () => {
    const cyclic = planMergeTrain({ prs: [trainPr(2, { stackedOn: 1 }), trainPr(1, { stackedOn: 2 })] });
    expect(cyclic.ordered).toEqual([]);
    expect(cyclic.blocked).toEqual([1, 2]);
    expect(cyclic.plan).toHaveLength(2);
    expect(cyclic.plan.every((entry) => entry.action === 'block' && entry.reason.includes('cycle'))).toBe(true);

    const limited = planMergeTrain({
      prs: [trainPr(3), trainPr(1), trainPr(2)],
      maxPrs: 2,
    });
    expect(limited.ordered).toEqual([1, 2]);
    expect(limited.blocked).toEqual([]);
    expect(limited.skipped).toEqual([3]);
    expect(limited.plan.filter((entry) => entry.action === 'merge')).toHaveLength(2);
    expect(limited.plan.find((entry) => entry.number === 3)).toMatchObject({ action: 'skip', position: null });
  });
});
