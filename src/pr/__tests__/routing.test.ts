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

describe("merge-train plan", () => {
  it("orders stacked PRs and blocks failing, conflicting, pending or unapproved PRs", () => {
    const plan = planMergeTrain({
      prs: [
        { number: 1, checks: "green", approved: true },
        { number: 2, checks: "green", approved: true, stackedOn: 1 },
        { number: 3, checks: "failed", approved: true },
        { number: 4, checks: "green", approved: true, conflicts: true },
        { number: 5, checks: "pending", approved: true },
        { number: 6, checks: "green", approved: false },
        { number: 7, checks: "green", approved: true, stackedOn: 3 },
        { number: 8, checks: "green", approved: true, stackedOn: 99 },
        { number: 9, checks: "green", approved: true, requiresApproval: false },
      ],
    });
    expect(plan.schema).toBe(PR_MERGE_TRAIN_SCHEMA);
    expect(plan.ordered).toEqual([1, 2, 9]);
    expect(plan.blocked).toEqual([3, 4, 5, 6, 7, 8]);
    const byNumber = new Map(plan.plan.map((entry) => [entry.number, entry]));
    expect(byNumber.get(1)).toMatchObject({ action: "merge", position: 1 });
    expect(byNumber.get(2)).toMatchObject({ action: "merge", position: 2, dependsOn: [1] });
    expect(byNumber.get(3)!.reason).toContain("checks failed");
    expect(byNumber.get(4)!.reason).toContain("conflict");
    expect(byNumber.get(5)!.reason).toContain("pending");
    expect(byNumber.get(6)!.reason).toContain("approval required");
    expect(byNumber.get(7)!.reason).toContain("stacked on blocked PR #3");
    expect(byNumber.get(8)!.reason).toContain("missing PR #99");
    expect(byNumber.get(9)).toMatchObject({ action: "merge", position: 3 });
  });

  it("blocks dependency cycles and honors maxPrs", () => {
    const cyclic = planMergeTrain({
      prs: [
        { number: 10, checks: "green", approved: true, stackedOn: 11 },
        { number: 11, checks: "green", approved: true, stackedOn: 10 },
      ],
    });
    expect(cyclic.ordered).toEqual([]);
    expect(cyclic.blocked).toEqual([10, 11]);
    expect(cyclic.plan.every((entry) => entry.reason.includes("cycle") || entry.action === "block")).toBe(
      true,
    );

    const limited = planMergeTrain({
      prs: [
        { number: 1, checks: "green", approved: true },
        { number: 2, checks: "green", approved: true },
        { number: 3, checks: "green", approved: true },
      ],
      maxPrs: 2,
    });
    expect(limited.ordered).toEqual([1, 2]);
    expect(limited.plan.filter((entry) => entry.action === "merge")).toHaveLength(2);
  });
});
