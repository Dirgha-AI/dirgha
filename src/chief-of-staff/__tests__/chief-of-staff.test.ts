/**
 * Offline tests for the Engineering Chief of Staff digest: fixture snapshot,
 * exact counts/links/ids, unavailable-source honesty, empty state, deltas,
 * deterministic ordering, strict fixture parsing and the opt-in schedule.
 */

import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_DIGEST_SCHEDULE,
  EMPTY_FIXTURE,
  ENGINEERING_FIXTURE,
  buildDigest,
  buildDigestFromBundle,
  createDigestScheduleHook,
  formatDigestText,
  nextDigestRunAt,
  parseDigestBundle,
  parseDigestScheduleConfig,
  resolveDigestSchedule,
  validateDigestIntervalMinutes,
  type DigestDocument,
} from "../index.js";

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

describe("Chief of Staff digest builder", () => {
  it("matches the engineering fixture snapshot with exact counts and links", async () => {
    const digest = await buildDigestFromBundle(ENGINEERING_FIXTURE);
    const text = formatDigestText(digest);

    expect(digest).toMatchSnapshot("engineering fixture digest");
    expect(text).toMatchSnapshot("engineering fixture text");

    expect(digest.kind).toBe("dirgha.chief-of-staff.digest");
    expect(digest.schemaVersion).toBe("dirgha.chief-of-staff.digest.v1");
    expect(digest.generatedAt).toBe("2026-12-19T12:00:00.000Z");
    expect(digest.window).toEqual({
      since: null,
      until: "2026-12-19T12:00:00.000Z",
    });
    expect(digest.summary).toEqual({
      openPullRequests: 3,
      activeRuns: 3,
      pendingApprovals: 2,
      budgetSpentCents: 4800,
      budgetTotalCents: 5000,
      budgetRemainingCents: 750,
      openQuestions: 3,
      blockers: 4,
      decisionsNeeded: 5,
      unavailableSources: [],
    });
    expect(digest.pullRequests.counts).toEqual({
      open: 3,
      draft: 1,
      failingChecks: 1,
      changesRequested: 1,
      blocked: 1,
    });
    expect(digest.pullRequests.items?.map((item) => item.id)).toEqual([
      "PR-142",
      "PR-143",
      "PR-141",
    ]);
    expect(digest.agentRuns.counts).toEqual({
      total: 6,
      running: 1,
      queued: 1,
      succeeded: 1,
      failed: 1,
      blocked: 0,
      waitingApproval: 1,
      cancelled: 1,
      active: 3,
    });
    expect(digest.approvals.counts).toEqual({
      pending: 2,
      approved: 1,
      denied: 1,
      expired: 1,
      decided: 3,
    });
    expect(digest.approvals.pending?.map((item) => item.id)).toEqual([
      "ap_20261219_02",
      "ap_20261219_01",
    ]);
    expect(digest.usage.totals).toEqual({
      budgetedAvatars: 2,
      totalBudgetCents: 5000,
      totalSpentCents: 4800,
      remainingCents: 750,
      overBudgetAvatars: 1,
    });
    expect(digest.questions.counts).toEqual({
      open: 3,
      answered: 1,
      closed: 0,
      blocking: 1,
      needsDecision: 2,
    });
    expect(digest.questions.items?.map((item) => item.id)).toEqual([
      "q_101",
      "q_103",
      "q_102",
    ]);
    expect(digest.blockers.map((entry) => `${entry.source}:${entry.id}`)).toEqual([
      "pull_requests:PR-142",
      "agent_runs:run_20261219_a",
      "usage:av_shadow",
      "questions:q_101",
    ]);
    expect(digest.decisionsNeeded.map((entry) => `${entry.source}:${entry.id}`)).toEqual([
      "approvals:ap_20261219_02",
      "approvals:ap_20261219_01",
      "agent_runs:run_20261219_c",
      "questions:q_101",
      "questions:q_103",
    ]);
    expect(digest.deltas).toEqual({
      status: "ok",
      baselineAt: "2026-12-18T12:00:00.000Z",
      openPullRequests: 1,
      activeRuns: 1,
      pendingApprovals: 1,
      budgetSpentCents: 800,
      openQuestions: 1,
    });

    const links = [
      "https://example.test/dirgha/pull/142",
      "https://example.test/runs/run_20261219_a",
      "https://example.test/approvals/ap_20261219_01",
      "https://example.test/avatars/av_shadow",
      "https://example.test/questions/q_101",
    ];
    for (const link of links) {
      expect(text).toContain(link);
    }
    expect(text).toContain("PR-142");
    expect(text).toContain("run_20261219_a");
    expect(text).toContain("ap_20261219_02");
    expect(text).toContain("q_103");
  });

  it("is deterministic regardless of source array order", async () => {
    const original = await buildDigestFromBundle(ENGINEERING_FIXTURE);
    const shuffled = clone(ENGINEERING_FIXTURE);
    const prs = shuffled.sources!.pullRequests!;
    if (prs.status === "ok") prs.data.reverse();
    const runs = shuffled.sources!.agentRuns!;
    if (runs.status === "ok") runs.data.reverse();
    const approvals = shuffled.sources!.approvals!;
    if (approvals.status === "ok") {
      approvals.data.pending?.reverse();
      approvals.data.decided?.reverse();
    }
    const usage = shuffled.sources!.usage!;
    if (usage.status === "ok") usage.data.items.reverse();
    const questions = shuffled.sources!.questions!;
    if (questions.status === "ok") questions.data.reverse();

    const again = await buildDigestFromBundle(shuffled);
    expect(again).toEqual(original);
    expect(formatDigestText(again)).toBe(formatDigestText(original));
  });

  it("reports an explicit empty state with zero counts and no baseline", async () => {
    const digest = await buildDigestFromBundle(EMPTY_FIXTURE);
    const text = formatDigestText(digest);

    expect(digest.summary).toEqual({
      openPullRequests: 0,
      activeRuns: 0,
      pendingApprovals: 0,
      budgetSpentCents: 0,
      budgetTotalCents: 0,
      budgetRemainingCents: 0,
      openQuestions: 0,
      blockers: 0,
      decisionsNeeded: 0,
      unavailableSources: [],
    });
    expect(digest.deltas).toEqual({
      status: "no_baseline",
      baselineAt: null,
      openPullRequests: null,
      activeRuns: null,
      pendingApprovals: null,
      budgetSpentCents: null,
      openQuestions: null,
    });
    expect(digest.blockers).toEqual([]);
    expect(digest.decisionsNeeded).toEqual([]);
    expect(text).toContain("No open pull requests.");
    expect(text).toContain("No agent runs in this window.");
    expect(text).toContain("No pending approvals.");
    expect(text).toContain("No usage records.");
    expect(text).toContain("No open questions.");
    expect(text).toContain("No blockers.");
    expect(text).toContain("No decisions needed.");
    expect(text).toContain("Deltas: no baseline");
  });

  it("never invents counts for missing or unavailable sources", async () => {
    const digest = await buildDigestFromBundle({
      generatedAt: "2026-12-19T12:00:00.000Z",
      sources: {
        pullRequests: {
          status: "ok",
          data: [
            {
              id: "PR-900",
              title: "Clean open PR",
              url: "https://example.test/dirgha/pull/900",
              state: "open",
              updatedAt: "2026-12-19T11:00:00.000Z",
            },
          ],
        },
        usage: { status: "unavailable", reason: "control-plane unreachable" },
      },
    });
    const text = formatDigestText(digest);

    expect(digest.sources.pullRequests).toEqual({ status: "ok", reason: null });
    expect(digest.sources.agentRuns).toEqual({
      status: "unavailable",
      reason: "source not provided in input",
    });
    expect(digest.sources.approvals.status).toBe("unavailable");
    expect(digest.sources.usage).toEqual({
      status: "unavailable",
      reason: "control-plane unreachable",
    });
    expect(digest.sources.questions.status).toBe("unavailable");
    expect(digest.summary.unavailableSources).toEqual([
      "agentRuns",
      "approvals",
      "usage",
      "questions",
    ]);
    expect(digest.summary.openPullRequests).toBe(1);
    expect(digestNullFields(digest)).toEqual([
      "activeRuns",
      "pendingApprovals",
      "budgetSpentCents",
      "budgetTotalCents",
      "budgetRemainingCents",
      "openQuestions",
      "blockers",
      "decisionsNeeded",
    ]);
    expect(digest.agentRuns.counts).toBeNull();
    expect(digest.agentRuns.items).toBeNull();
    expect(digest.approvals.pending).toBeNull();
    expect(digest.usage.items).toBeNull();
    expect(digest.questions.counts).toBeNull();
    expect(text).toContain("Active runs: unavailable");
    expect(text).toContain("Pending approvals: unavailable");
    expect(text).toContain("Budget: unavailable");
    expect(text).toContain("Blockers: unavailable");
    expect(text).toContain("Decisions needed: unavailable");
    expect(text).toContain("unavailable — control-plane unreachable");
    expect(text).toContain("unavailable — source not provided in input");
    expect(text).toContain("Unavailable sources: agentRuns, approvals, usage, questions");
  });

  it("turns adapter exceptions into unavailable sections", async () => {
    const digest = await buildDigest({
      pullRequests: () => {
        throw new Error("boom");
      },
    });
    expect(digest.sources.pullRequests).toEqual({
      status: "unavailable",
      reason: "adapter error: boom",
    });
    expect(digest.summary.openPullRequests).toBeNull();
    expect(digest.summary.blockers).toBeNull();
  });

  it("filters activity lists by --since while keeping budget snapshot current", async () => {
    const digest = await buildDigestFromBundle(ENGINEERING_FIXTURE, {
      since: "2026-12-19T10:00:00.000Z",
    });
    expect(digest.window.since).toBe("2026-12-19T10:00:00.000Z");
    expect(digest.pullRequests.items?.map((item) => item.id)).toEqual(["PR-142"]);
    expect(digest.agentRuns.counts).toMatchObject({ total: 4, active: 3, succeeded: 0, cancelled: 0 });
    expect(digest.approvals.counts).toEqual({
      pending: 2,
      approved: 0,
      denied: 0,
      expired: 0,
      decided: 0,
    });
    expect(digest.questions.counts).toEqual({
      open: 2,
      answered: 0,
      closed: 0,
      blocking: 1,
      needsDecision: 1,
    });
    expect(digest.usage.totals?.totalSpentCents).toBe(4800);
    expect(digest.summary).toMatchObject({
      openPullRequests: 1,
      activeRuns: 3,
      pendingApprovals: 2,
      openQuestions: 2,
    });
    expect(digest.deltas.openPullRequests).toBe(-1);
  });

  it("exposes no_baseline deltas when the fixture baseline is disabled", async () => {
    const digest = await buildDigestFromBundle(ENGINEERING_FIXTURE, { baseline: null });
    expect(digest.deltas.status).toBe("no_baseline");
    expect(digest.deltas.openPullRequests).toBeNull();
    expect(digest.summary.openPullRequests).toBe(3);
  });

  it("parses fixture bundles strictly", () => {
    const parsed = parseDigestBundle(clone(ENGINEERING_FIXTURE));
    expect(parsed.generatedAt).toBe("2026-12-19T12:00:00.000Z");
    expect(parsed.baseline?.counts.openPullRequests).toBe(2);

    expect(() =>
      parseDigestBundle({ sources: { prs: { status: "ok", data: [] } } }),
    ).toThrow(/unknown source "prs"/);

    expect(() =>
      parseDigestBundle({
        sources: {
          approvals: {
            status: "ok",
            data: {
              pending: [
                {
                  id: "ap_1",
                  tool: "shell",
                  action: "push",
                  target: "main",
                  status: "approved",
                  requestedAt: "2026-12-19T10:00:00.000Z",
                },
              ],
            },
          },
        },
      }),
    ).toThrow(/pending list entries must have status "pending"/);
  });
});

function digestNullFields(digest: DigestDocument): string[] {
  const fields = [
    "openPullRequests",
    "activeRuns",
    "pendingApprovals",
    "budgetSpentCents",
    "budgetTotalCents",
    "budgetRemainingCents",
    "openQuestions",
    "blockers",
    "decisionsNeeded",
  ] as const;
  return fields.filter((field) => digest.summary[field] === null);
}

describe("Chief of Staff opt-in schedule", () => {
  it("is off by default and stays off without an explicit opt-in", () => {
    expect(DEFAULT_DIGEST_SCHEDULE.enabled).toBe(false);
    expect(DEFAULT_DIGEST_SCHEDULE.intervalMinutes).toBe(1440);
    const resolved = resolveDigestSchedule({}, null);
    expect(resolved.enabled).toBe(false);
    expect(resolved.intervalMinutes).toBe(1440);
    expect(nextDigestRunAt(resolved, new Date("2026-12-19T12:00:00.000Z"))).toBeNull();
  });

  it("opts in via env flag or stored config and validates the interval", () => {
    const fromEnv = resolveDigestSchedule(
      { DIRGHA_DIGEST_SCHEDULE_ENABLED: "1", DIRGHA_DIGEST_INTERVAL_MINUTES: "60" },
      null,
    );
    expect(fromEnv.enabled).toBe(true);
    expect(fromEnv.intervalMinutes).toBe(60);

    const fromStore = resolveDigestSchedule({}, {
      version: 1,
      enabled: true,
      intervalMinutes: 30,
      lastRunAt: null,
    });
    expect(fromStore.enabled).toBe(true);
    expect(fromStore.intervalMinutes).toBe(30);

    expect(() => validateDigestIntervalMinutes(4)).toThrow(/between 5 and 10080/);
    expect(() => resolveDigestSchedule({ DIRGHA_DIGEST_INTERVAL_MINUTES: "abc" }, null)).toThrow(
      /whole number of minutes/,
    );
    expect(() => parseDigestScheduleConfig({ enabled: "yes" })).toThrow(/must be a boolean/);
  });

  it("never runs the digest while disabled or before the interval elapses", async () => {
    const run = vi.fn(async () => {
      throw new Error("must not run");
    });
    const disabled = createDigestScheduleHook({
      schedule: DEFAULT_DIGEST_SCHEDULE,
      run,
    });
    expect(disabled.isEnabled()).toBe(false);
    expect(disabled.nextRunAt()).toBeNull();
    const tick = await disabled.tick();
    expect(tick).toEqual({ ran: false, reason: "disabled", digest: null, nextRunAt: null });
    expect(run).not.toHaveBeenCalled();

    const digest = await buildDigestFromBundle(EMPTY_FIXTURE);
    let clock = new Date("2026-12-19T12:00:00.000Z");
    const runEnabled = vi.fn(async () => digest);
    const onDigest = vi.fn();
    const enabled = createDigestScheduleHook({
      schedule: { version: 1, enabled: true, intervalMinutes: 60, lastRunAt: null },
      now: () => clock,
      run: runEnabled,
      onDigest,
    });
    expect(enabled.isEnabled()).toBe(true);
    const first = await enabled.tick();
    expect(first.ran).toBe(true);
    expect(first.reason).toBe("ran");
    expect(first.nextRunAt).toBe("2026-12-19T13:00:00.000Z");
    expect(first.digest).toEqual(digest);
    expect(runEnabled).toHaveBeenCalledTimes(1);
    expect(onDigest).toHaveBeenCalledWith(digest);

    clock = new Date("2026-12-19T12:30:00.000Z");
    const second = await enabled.tick();
    expect(second).toEqual({
      ran: false,
      reason: "not_due",
      digest: null,
      nextRunAt: "2026-12-19T13:00:00.000Z",
    });
    expect(runEnabled).toHaveBeenCalledTimes(1);

    clock = new Date("2026-12-19T13:00:00.000Z");
    const third = await enabled.tick();
    expect(third.ran).toBe(true);
    expect(runEnabled).toHaveBeenCalledTimes(2);
  });
});
