import { describe, expect, it } from "vitest";
import {
  WORK_ACTIVITY_SCHEMA,
  WORK_SUBMIT_SCHEMA,
  WorkSubmitError,
  buildSubmitPlan,
  mapPrStatusToWorkStatus,
  planStatusSync,
} from "../submit.js";
import type { WorkItem } from "../types.js";

function item(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    source: "local",
    id: "local:local-1",
    externalId: "local-1",
    title: "Fix the parser",
    description: "Handle empty input.",
    status: "in_progress",
    labels: [],
    acceptance: ["empty input returns an error"],
    ...overrides,
  };
}

const fixed = { now: "2026-12-30T00:00:00.000Z" };

describe("work submit plan", () => {
  it("builds a deterministic plan with Fixes line, operations and response activity", () => {
    const plan = buildSubmitPlan({
      item: item(),
      repo: { owner: "Dirgha-AI", name: "dirgha" },
      headSha: "abcdef1234567",
      sessionId: "ses_1",
      ...fixed,
    });
    expect(plan.schema).toBe(WORK_SUBMIT_SCHEMA);
    expect(plan.dryRun).toBe(true);
    expect(plan.fixesLine).toBe("Fixes local-1");
    expect(plan.prBody).toContain("Fixes local-1");
    expect(plan.prBody).toContain("- [ ] empty input returns an error");
    expect(plan.idempotency).toBe("new-pr");
    expect(plan.externalUrls).toEqual([]);
    expect(plan.operations.map((o) => o.kind)).toEqual([
      "commit",
      "push",
      "open-pr",
      "status-sync",
      "comment",
    ]);
    expect(plan.statusSync).toMatchObject({ apply: true, next: "in_review" });
    expect(plan.responseActivity).toMatchObject({
      schema: WORK_ACTIVITY_SCHEMA,
      type: "response",
      itemId: "local:local-1",
      sessionId: "ses_1",
      headSha: "abcdef1234567",
      at: "2026-12-30T00:00:00.000Z",
    });
    expect(plan.responseActivity.digest).toMatch(/^[0-9a-f]{64}$/);
    // Deterministic across a retry with the same inputs.
    const again = buildSubmitPlan({
      item: item(),
      repo: { owner: "Dirgha-AI", name: "dirgha" },
      headSha: "abcdef1234567",
      sessionId: "ses_1",
      ...fixed,
    });
    expect(again.responseActivity.digest).toBe(plan.responseActivity.digest);
  });

  it("reuses an existing PR idempotently and records the moved-head note", () => {
    const plan = buildSubmitPlan({
      item: item(),
      repo: { owner: "Dirgha-AI", name: "dirgha" },
      headSha: "bbbbbbb",
      existingPr: { number: 585, url: "https://github.com/Dirgha-AI/dirgha/pull/585", headSha: "aaaaaaa" },
      ...fixed,
    });
    expect(plan.idempotency).toBe("existing-pr");
    expect(plan.externalUrls).toEqual([
      { label: "pull-request", url: "https://github.com/Dirgha-AI/dirgha/pull/585" },
    ]);
    expect(plan.operations.map((o) => o.kind)).toContain("update-pr");
    expect(plan.operations.map((o) => o.kind)).not.toContain("open-pr");
    expect(plan.operations.find((o) => o.kind === "update-pr")!.description).toContain("head moved");
  });

  it("reports preconditions for missing tokens and invalid evidence", () => {
    const linear = buildSubmitPlan({
      item: item({ source: "linear", id: "linear:ENG-1", externalId: "ENG-1" }),
      repo: { owner: "Dirgha-AI", name: "dirgha" },
      headSha: "abcdef1",
      provider: "linear",
      hasToken: false,
      ...fixed,
    });
    expect(linear.preconditions).toContain("missing LINEAR_API_KEY for linear provider");
    expect(() =>
      buildSubmitPlan({
        item: item(),
        repo: { owner: "Dirgha-AI", name: "dirgha" },
        headSha: "not-a-sha",
      }),
    ).toThrow(WorkSubmitError);
    const emptyRepo = buildSubmitPlan({
      item: item(),
      repo: { owner: "", name: "" },
      headSha: "abcdef1",
      ...fixed,
    });
    expect(emptyRepo.preconditions).toContain("repository owner/name is required");
  });
});

describe("status sync", () => {
  it("preserves terminal states, human edits and already-synced states", () => {
    expect(planStatusSync({ current: "done", desired: "in_review" })).toEqual({
      apply: false,
      reason: "terminal state preserved: done",
    });
    expect(planStatusSync({ current: "canceled", desired: "in_review" }).apply).toBe(false);
    expect(planStatusSync({ current: "in_review", desired: "in_review" }).apply).toBe(false);
    expect(
      planStatusSync({
        current: "in_progress",
        desired: "in_review",
        humanEditedAt: "2026-12-30T02:00:00Z",
        lastAgentSyncAt: "2026-12-30T01:00:00Z",
      }).apply,
    ).toBe(false);
    expect(
      planStatusSync({
        current: "in_progress",
        desired: "in_review",
        humanEditedAt: "2026-12-30T01:00:00Z",
        lastAgentSyncAt: "2026-12-30T02:00:00Z",
      }),
    ).toMatchObject({ apply: true, next: "in_review" });
  });

  it("maps PR state and review state onto work statuses", () => {
    expect(mapPrStatusToWorkStatus("open", "pending")).toBe("in_review");
    expect(mapPrStatusToWorkStatus("open", "approved")).toBe("in_review");
    expect(mapPrStatusToWorkStatus("open", "changes_requested")).toBe("in_progress");
    expect(mapPrStatusToWorkStatus("merged")).toBe("done");
    expect(mapPrStatusToWorkStatus("closed")).toBe("canceled");
  });
});
