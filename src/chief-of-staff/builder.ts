/**
 * Deterministic digest builder.
 *
 * All counts and lists come from structured source data. Ordering is stable:
 * pull requests by updatedAt desc then id, runs by updatedAt desc then id,
 * pending approvals by expiry then request time then id, decided approvals by
 * decision time desc then id, usage by avatarId, questions by priority then
 * updatedAt desc then id, blockers by source then id, and decisions by dueAt
 * then source then id.
 */

import {
  DIGEST_KIND,
  DIGEST_SCHEMA_VERSION,
  SOURCE_NAMES,
  type AgentRunDigestItem,
  type AgentRunInput,
  type AgentRunSection,
  type AgentRunStatus,
  type ApprovalDigestItem,
  type ApprovalInput,
  type ApprovalSection,
  type ApprovalsInput,
  type BlockerEntry,
  type DecisionEntry,
  type DigestBaseline,
  type DigestBuildOptions,
  type DigestDocument,
  type DigestFixtureBundle,
  type DigestSourceAdapters,
  type DigestSummary,
  type PullRequestDigestItem,
  type PullRequestInput,
  type PullRequestSection,
  type QuestionDigestItem,
  type QuestionInput,
  type QuestionSection,
  type SourceName,
  type SourceResult,
  type SourceStatusView,
  type UsageDigestItem,
  type UsageInput,
  type UsageSection,
} from "./types.js";

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareTimestampDesc(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) return tb - ta;
  return compareText(b, a);
}

function compareTimestampAscNullLast(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) return ta - tb;
  return compareText(a, b);
}

function atOrAfter(value: string | null | undefined, since: string | null | undefined): boolean {
  if (!since) return true;
  if (!value) return false;
  const a = Date.parse(value);
  const b = Date.parse(since);
  if (!Number.isNaN(a) && !Number.isNaN(b)) return a >= b;
  return value >= since;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function readSource<T>(
  adapter: DigestSourceAdapters[SourceName] | undefined,
  missingReason: string,
): Promise<SourceResult<T>> {
  if (!adapter) return { status: "unavailable", reason: missingReason };
  try {
    const result = (await adapter()) as SourceResult<T> | undefined;
    if (!result || (result.status !== "ok" && result.status !== "unavailable")) {
      return { status: "unavailable", reason: "adapter returned an invalid result" };
    }
    if (result.status === "unavailable") {
      const reason = typeof result.reason === "string" && result.reason.trim()
        ? result.reason.trim()
        : "source reported unavailable";
      return { status: "unavailable", reason };
    }
    return result;
  } catch (err) {
    return { status: "unavailable", reason: `adapter error: ${errorMessage(err)}` };
  }
}

function statusOf(result: SourceResult<unknown>): SourceStatusView {
  return result.status === "ok"
    ? { status: "ok", reason: null }
    : { status: "unavailable", reason: result.reason };
}

function normalizePullRequest(item: PullRequestInput): PullRequestDigestItem {
  return {
    id: item.id,
    number: typeof item.number === "number" ? item.number : null,
    title: item.title,
    url: item.url,
    state: item.state,
    draft: item.draft === true,
    author: typeof item.author === "string" ? item.author : "",
    updatedAt: item.updatedAt,
    reviewDecision: item.reviewDecision ?? "none",
    checks: item.checks ?? "none",
    blocker: typeof item.blocker === "string" && item.blocker.trim() ? item.blocker : null,
    relatedRunIds: Array.isArray(item.relatedRunIds) ? [...item.relatedRunIds] : [],
  };
}

function buildPullRequestSection(
  result: SourceResult<PullRequestInput[]>,
  since: string | null,
): { section: PullRequestSection; items: PullRequestDigestItem[] } {
  if (result.status === "unavailable") {
    return {
      items: [],
      section: { status: "unavailable", reason: result.reason, counts: null, items: null },
    };
  }
  const items = result.data
    .map(normalizePullRequest)
    .filter((item) => item.state === "open" && atOrAfter(item.updatedAt, since))
    .sort((a, b) => compareTimestampDesc(a.updatedAt, b.updatedAt) || compareText(a.id, b.id));
  const blocked = items.filter(
    (item) =>
      item.blocker !== null ||
      item.checks === "failing" ||
      item.reviewDecision === "changes_requested",
  ).length;
  return {
    items,
    section: {
      status: "ok",
      reason: null,
      counts: {
        open: items.length,
        draft: items.filter((item) => item.draft).length,
        failingChecks: items.filter((item) => item.checks === "failing").length,
        changesRequested: items.filter((item) => item.reviewDecision === "changes_requested").length,
        blocked,
      },
      items,
    },
  };
}

function normalizeAgentRun(item: AgentRunInput): AgentRunDigestItem {
  return {
    id: item.id,
    avatarId: item.avatarId,
    avatarName: typeof item.avatarName === "string" ? item.avatarName : null,
    status: item.status,
    summary: typeof item.summary === "string" ? item.summary : "",
    startedAt: typeof item.startedAt === "string" ? item.startedAt : null,
    finishedAt: typeof item.finishedAt === "string" ? item.finishedAt : null,
    updatedAt: item.updatedAt,
    url: typeof item.url === "string" ? item.url : null,
    blocker: typeof item.blocker === "string" && item.blocker.trim() ? item.blocker : null,
  };
}

function buildAgentRunSection(
  result: SourceResult<AgentRunInput[]>,
  since: string | null,
): { section: AgentRunSection; items: AgentRunDigestItem[] } {
  if (result.status === "unavailable") {
    return {
      items: [],
      section: { status: "unavailable", reason: result.reason, counts: null, items: null },
    };
  }
  const items = result.data
    .map(normalizeAgentRun)
    .filter((item) => atOrAfter(item.updatedAt, since))
    .sort((a, b) => compareTimestampDesc(a.updatedAt, b.updatedAt) || compareText(a.id, b.id));
  const byStatus = (status: AgentRunStatus): number =>
    items.filter((item) => item.status === status).length;
  const running = byStatus("running");
  const queued = byStatus("queued");
  const waitingApproval = byStatus("waiting_approval");
  return {
    items,
    section: {
      status: "ok",
      reason: null,
      counts: {
        total: items.length,
        running,
        queued,
        succeeded: byStatus("succeeded"),
        failed: byStatus("failed"),
        blocked: byStatus("blocked"),
        waitingApproval,
        cancelled: byStatus("cancelled"),
        active: running + queued + waitingApproval,
      },
      items,
    },
  };
}

function normalizeApproval(item: ApprovalInput): ApprovalDigestItem {
  return {
    id: item.id,
    tool: item.tool,
    action: item.action,
    target: item.target,
    status: item.status,
    requestedAt: item.requestedAt,
    expiresAt: typeof item.expiresAt === "string" ? item.expiresAt : null,
    decidedAt: typeof item.decidedAt === "string" ? item.decidedAt : null,
    decidedBy: typeof item.decidedBy === "string" ? item.decidedBy : null,
    url: typeof item.url === "string" ? item.url : null,
    note: typeof item.note === "string" && item.note.trim() ? item.note : null,
  };
}

function buildApprovalSection(
  result: SourceResult<ApprovalsInput>,
  since: string | null,
): {
  section: ApprovalSection;
  pending: ApprovalDigestItem[];
  decided: ApprovalDigestItem[];
} {
  if (result.status === "unavailable") {
    return {
      pending: [],
      decided: [],
      section: {
        status: "unavailable",
        reason: result.reason,
        counts: null,
        pending: null,
        decided: null,
      },
    };
  }
  const pending = (result.data.pending ?? [])
    .map(normalizeApproval)
    .filter((item) => atOrAfter(item.requestedAt, since))
    .sort(
      (a, b) =>
        compareTimestampAscNullLast(a.expiresAt, b.expiresAt) ||
        compareTimestampAscNullLast(a.requestedAt, b.requestedAt) ||
        compareText(a.id, b.id),
    );
  const decided = (result.data.decided ?? [])
    .map(normalizeApproval)
    .filter((item) => atOrAfter(item.decidedAt, since))
    .sort(
      (a, b) =>
        compareTimestampDesc(a.decidedAt, b.decidedAt) ||
        compareText(a.id, b.id),
    );
  return {
    pending,
    decided,
    section: {
      status: "ok",
      reason: null,
      counts: {
        pending: pending.length,
        approved: decided.filter((item) => item.status === "approved").length,
        denied: decided.filter((item) => item.status === "denied").length,
        expired: decided.filter((item) => item.status === "expired").length,
        decided: decided.length,
      },
      pending,
      decided,
    },
  };
}

function normalizeUsageItem(item: UsageInput["items"][number]): UsageDigestItem {
  const budgetCents = item.budgetCents;
  const spentCents = item.spentCents;
  const capped = budgetCents > 0;
  return {
    avatarId: item.avatarId,
    avatarName: typeof item.avatarName === "string" ? item.avatarName : null,
    budgetCents,
    spentCents,
    remainingCents: capped ? Math.max(budgetCents - spentCents, 0) : null,
    overBudget: capped && spentCents > budgetCents,
    currency: typeof item.currency === "string" && item.currency ? item.currency : "USD",
    url: typeof item.url === "string" ? item.url : null,
  };
}

function buildUsageSection(
  result: SourceResult<UsageInput>,
): { section: UsageSection; items: UsageDigestItem[] } {
  if (result.status === "unavailable") {
    return {
      items: [],
      section: {
        status: "unavailable",
        reason: result.reason,
        period: null,
        totals: null,
        items: null,
      },
    };
  }
  const items = result.data.items
    .map(normalizeUsageItem)
    .sort((a, b) => compareText(a.avatarId, b.avatarId));
  const budgeted = items.filter((item) => item.budgetCents > 0);
  return {
    items,
    section: {
      status: "ok",
      reason: null,
      period: {
        start: typeof result.data.periodStart === "string" ? result.data.periodStart : null,
        end: typeof result.data.periodEnd === "string" ? result.data.periodEnd : null,
      },
      totals: {
        budgetedAvatars: budgeted.length,
        totalBudgetCents: items.reduce((sum, item) => sum + item.budgetCents, 0),
        totalSpentCents: items.reduce((sum, item) => sum + item.spentCents, 0),
        remainingCents: budgeted.reduce((sum, item) => sum + (item.remainingCents ?? 0), 0),
        overBudgetAvatars: items.filter((item) => item.overBudget).length,
      },
      items,
    },
  };
}

function normalizeQuestion(item: QuestionInput): QuestionDigestItem {
  return {
    id: item.id,
    title: item.title,
    url: item.url,
    status: item.status,
    askedBy: typeof item.askedBy === "string" ? item.askedBy : null,
    createdAt: typeof item.createdAt === "string" ? item.createdAt : null,
    updatedAt: item.updatedAt,
    blocking: item.blocking === true,
    needsDecision: item.needsDecision === true,
    owner: typeof item.owner === "string" ? item.owner : null,
  };
}

function buildQuestionSection(
  result: SourceResult<QuestionInput[]>,
  since: string | null,
): { section: QuestionSection; openItems: QuestionDigestItem[] } {
  if (result.status === "unavailable") {
    return {
      openItems: [],
      section: { status: "unavailable", reason: result.reason, counts: null, items: null },
    };
  }
  const all = result.data
    .map(normalizeQuestion)
    .filter((item) => atOrAfter(item.updatedAt, since));
  const openItems = all
    .filter((item) => item.status === "open")
    .sort(
      (a, b) =>
        Number(b.blocking) - Number(a.blocking) ||
        Number(b.needsDecision) - Number(a.needsDecision) ||
        compareTimestampDesc(a.updatedAt, b.updatedAt) ||
        compareText(a.id, b.id),
    );
  return {
    openItems,
    section: {
      status: "ok",
      reason: null,
      counts: {
        open: openItems.length,
        answered: all.filter((item) => item.status === "answered").length,
        closed: all.filter((item) => item.status === "closed").length,
        blocking: openItems.filter((item) => item.blocking).length,
        needsDecision: openItems.filter((item) => item.needsDecision).length,
      },
      items: openItems,
    },
  };
}

const BLOCKER_SOURCE_RANK: Record<BlockerEntry["source"], number> = {
  pull_requests: 0,
  agent_runs: 1,
  usage: 2,
  questions: 3,
};

function buildBlockers(
  pullRequests: PullRequestDigestItem[],
  runs: AgentRunDigestItem[],
  usageItems: UsageDigestItem[],
  openQuestions: QuestionDigestItem[],
): BlockerEntry[] {
  const blockers: BlockerEntry[] = [];
  for (const pr of pullRequests) {
    const reasons: string[] = [];
    if (pr.blocker) reasons.push(pr.blocker);
    if (pr.checks === "failing") reasons.push("checks failing");
    if (pr.reviewDecision === "changes_requested") reasons.push("changes requested");
    if (reasons.length === 0) continue;
    blockers.push({
      source: "pull_requests",
      id: pr.id,
      title: pr.title,
      detail: reasons.join("; "),
      url: pr.url,
    });
  }
  for (const run of runs) {
    if (run.status !== "failed" && run.status !== "blocked") continue;
    blockers.push({
      source: "agent_runs",
      id: run.id,
      title: run.summary || run.id,
      detail: run.blocker ?? `run ${run.status}`,
      url: run.url,
    });
  }
  for (const item of usageItems) {
    if (!item.overBudget) continue;
    blockers.push({
      source: "usage",
      id: item.avatarId,
      title: `${item.avatarName ?? item.avatarId} over budget`,
      detail: `spent ${item.spentCents} cents against a ${item.budgetCents} cent budget`,
      url: item.url,
    });
  }
  for (const question of openQuestions) {
    if (!question.blocking) continue;
    blockers.push({
      source: "questions",
      id: question.id,
      title: question.title,
      detail: "blocking open question",
      url: question.url,
    });
  }
  return blockers.sort(
    (a, b) =>
      BLOCKER_SOURCE_RANK[a.source] - BLOCKER_SOURCE_RANK[b.source] ||
      compareText(a.id, b.id),
  );
}

const DECISION_SOURCE_RANK: Record<DecisionEntry["source"], number> = {
  approvals: 0,
  agent_runs: 1,
  questions: 2,
};

function buildDecisions(
  pendingApprovals: ApprovalDigestItem[],
  runs: AgentRunDigestItem[],
  openQuestions: QuestionDigestItem[],
): DecisionEntry[] {
  const decisions: DecisionEntry[] = [];
  for (const approval of pendingApprovals) {
    decisions.push({
      source: "approvals",
      id: approval.id,
      title: `${approval.tool} ${approval.action}: ${approval.target}`,
      detail: approval.note ?? "pending approval",
      url: approval.url,
      dueAt: approval.expiresAt,
    });
  }
  for (const run of runs) {
    if (run.status !== "waiting_approval") continue;
    decisions.push({
      source: "agent_runs",
      id: run.id,
      title: run.summary || run.id,
      detail: run.blocker ?? "run is waiting for approval",
      url: run.url,
      dueAt: null,
    });
  }
  for (const question of openQuestions) {
    if (!question.needsDecision) continue;
    decisions.push({
      source: "questions",
      id: question.id,
      title: question.title,
      detail: question.owner ? `owner: ${question.owner}` : "open question needs a decision",
      url: question.url,
      dueAt: null,
    });
  }
  return decisions.sort(
    (a, b) =>
      compareTimestampAscNullLast(a.dueAt, b.dueAt) ||
      DECISION_SOURCE_RANK[a.source] - DECISION_SOURCE_RANK[b.source] ||
      compareText(a.id, b.id),
  );
}

function delta(current: number | null, previous: number | null | undefined): number | null {
  if (current === null || previous === null || previous === undefined) return null;
  return current - previous;
}

export async function buildDigest(
  adapters: DigestSourceAdapters,
  options: DigestBuildOptions = {},
): Promise<DigestDocument> {
  const generatedAt = options.generatedAt ?? new Date().toISOString();
  const since = options.since ?? null;
  const baseline: DigestBaseline | null = options.baseline ?? null;

  const [pullResult, runResult, approvalResult, usageResult, questionResult] = await Promise.all([
    readSource<PullRequestInput[]>(adapters.pullRequests, "adapter not configured"),
    readSource<AgentRunInput[]>(adapters.agentRuns, "adapter not configured"),
    readSource<ApprovalsInput>(adapters.approvals, "adapter not configured"),
    readSource<UsageInput>(adapters.usage, "adapter not configured"),
    readSource<QuestionInput[]>(adapters.questions, "adapter not configured"),
  ]);

  const { section: pullRequests, items: prItems } = buildPullRequestSection(pullResult, since);
  const { section: agentRuns, items: runItems } = buildAgentRunSection(runResult, since);
  const { section: approvals, pending: pendingApprovals, decided: decidedApprovals } =
    buildApprovalSection(approvalResult, since);
  const { section: usage, items: usageItems } = buildUsageSection(usageResult);
  const { section: questions, openItems: openQuestions } = buildQuestionSection(questionResult, since);

  const blockers = buildBlockers(prItems, runItems, usageItems, openQuestions);
  const decisionsNeeded = buildDecisions(pendingApprovals, runItems, openQuestions);

  const sources: Record<SourceName, SourceStatusView> = {
    pullRequests: statusOf(pullResult),
    agentRuns: statusOf(runResult),
    approvals: statusOf(approvalResult),
    usage: statusOf(usageResult),
    questions: statusOf(questionResult),
  };
  const unavailableSources = SOURCE_NAMES.filter((name) => sources[name].status === "unavailable");

  const blockersComplete =
    pullResult.status === "ok" &&
    runResult.status === "ok" &&
    usageResult.status === "ok" &&
    questionResult.status === "ok";
  const decisionsComplete =
    approvalResult.status === "ok" &&
    runResult.status === "ok" &&
    questionResult.status === "ok";

  const summary: DigestSummary = {
    openPullRequests: pullRequests.counts ? pullRequests.counts.open : null,
    activeRuns: agentRuns.counts ? agentRuns.counts.active : null,
    pendingApprovals: approvals.counts ? approvals.counts.pending : null,
    budgetSpentCents: usage.totals ? usage.totals.totalSpentCents : null,
    budgetTotalCents: usage.totals ? usage.totals.totalBudgetCents : null,
    budgetRemainingCents: usage.totals ? usage.totals.remainingCents : null,
    openQuestions: questions.counts ? questions.counts.open : null,
    blockers: blockersComplete ? blockers.length : null,
    decisionsNeeded: decisionsComplete ? decisionsNeeded.length : null,
    unavailableSources,
  };

  const deltas = baseline
    ? {
        status: "ok" as const,
        baselineAt: baseline.generatedAt,
        openPullRequests: delta(summary.openPullRequests, baseline.counts.openPullRequests),
        activeRuns: delta(summary.activeRuns, baseline.counts.activeRuns),
        pendingApprovals: delta(summary.pendingApprovals, baseline.counts.pendingApprovals),
        budgetSpentCents: delta(summary.budgetSpentCents, baseline.counts.budgetSpentCents),
        openQuestions: delta(summary.openQuestions, baseline.counts.openQuestions),
      }
    : {
        status: "no_baseline" as const,
        baselineAt: null,
        openPullRequests: null,
        activeRuns: null,
        pendingApprovals: null,
        budgetSpentCents: null,
        openQuestions: null,
      };

  return {
    schemaVersion: DIGEST_SCHEMA_VERSION,
    kind: DIGEST_KIND,
    generatedAt,
    window: { since, until: generatedAt },
    sources,
    summary,
    deltas,
    pullRequests,
    agentRuns,
    approvals,
    usage,
    questions,
    blockers,
    decisionsNeeded,
  };
}

export async function buildDigestFromBundle(
  bundle: DigestFixtureBundle,
  options: DigestBuildOptions = {},
): Promise<DigestDocument> {
  const sources = bundle.sources ?? {};
  const missing = (): SourceResult<never> => ({
    status: "unavailable",
    reason: "source not provided in input",
  });
  const adapters: DigestSourceAdapters = {
    pullRequests: sources.pullRequests ? () => sources.pullRequests! : missing,
    agentRuns: sources.agentRuns ? () => sources.agentRuns! : missing,
    approvals: sources.approvals ? () => sources.approvals! : missing,
    usage: sources.usage ? () => sources.usage! : missing,
    questions: sources.questions ? () => sources.questions! : missing,
  };
  return buildDigest(adapters, {
    generatedAt: options.generatedAt ?? bundle.generatedAt,
    since: options.since ?? null,
    baseline: options.baseline !== undefined ? options.baseline : (bundle.baseline ?? null),
  });
}
