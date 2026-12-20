/**
 * Offline fixtures and strict input parsing for the Chief of Staff digest.
 *
 * The engineering fixture is a complete, deterministic snapshot used by tests
 * and by `dirgha digest --fixture`. Parsing a JSON file validates every field
 * and rejects unknown source keys so a typo cannot silently turn a source into
 * an "unavailable" section.
 */

import {
  AGENT_RUN_STATUSES,
  APPROVAL_STATUSES,
  DIGEST_KIND,
  QUESTION_STATUSES,
  SOURCE_NAMES,
  type AgentRunInput,
  type AgentRunStatus,
  type ApprovalInput,
  type ApprovalStatus,
  type ApprovalsInput,
  type DigestBaseline,
  type DigestBaselineCounts,
  type DigestFixtureBundle,
  type DigestFixtureSources,
  type PullRequestChecks,
  type PullRequestInput,
  type PullRequestReviewDecision,
  type PullRequestState,
  type QuestionInput,
  type QuestionStatus,
  type SourceResult,
  type UsageInput,
} from "./types.js";

function ok<T>(data: T): SourceResult<T> {
  return { status: "ok", data };
}

export const ENGINEERING_FIXTURE: DigestFixtureBundle = {
  generatedAt: "2026-12-19T12:00:00.000Z",
  baseline: {
    generatedAt: "2026-12-18T12:00:00.000Z",
    counts: {
      openPullRequests: 2,
      activeRuns: 2,
      pendingApprovals: 1,
      budgetSpentCents: 4000,
      openQuestions: 2,
    },
  },
  sources: {
    pullRequests: ok([
      {
        id: "PR-142",
        number: 142,
        title: "Fix CI flake in control-plane approvals",
        url: "https://example.test/dirgha/pull/142",
        state: "open",
        draft: false,
        author: "release-captain",
        updatedAt: "2026-12-19T10:15:00.000Z",
        reviewDecision: "changes_requested",
        checks: "failing",
        blocker: "Waiting on migration review",
        relatedRunIds: ["run_20261219_a"],
      },
      {
        id: "PR-143",
        number: 143,
        title: "Draft: tighten digest source validation",
        url: "https://example.test/dirgha/pull/143",
        state: "open",
        draft: true,
        author: "shadow-engineer",
        updatedAt: "2026-12-19T09:40:00.000Z",
        reviewDecision: "review_required",
        checks: "passing",
        blocker: null,
        relatedRunIds: [],
      },
      {
        id: "PR-141",
        number: 141,
        title: "Document opt-in digest schedule",
        url: "https://example.test/dirgha/pull/141",
        state: "open",
        draft: false,
        author: "engineer",
        updatedAt: "2026-12-18T20:00:00.000Z",
        reviewDecision: "approved",
        checks: "passing",
        blocker: null,
        relatedRunIds: [],
      },
      {
        id: "PR-139",
        number: 139,
        title: "Release 2.2.3 notes",
        url: "https://example.test/dirgha/pull/139",
        state: "merged",
        draft: false,
        author: "release-captain",
        updatedAt: "2026-12-17T15:00:00.000Z",
        reviewDecision: "approved",
        checks: "passing",
        blocker: null,
        relatedRunIds: [],
      },
    ]),
    agentRuns: ok([
      {
        id: "run_20261219_a",
        avatarId: "av_release",
        avatarName: "Release Captain",
        status: "failed",
        summary: "Verify release gates",
        startedAt: "2026-12-19T10:00:00.000Z",
        finishedAt: "2026-12-19T10:05:00.000Z",
        updatedAt: "2026-12-19T10:05:00.000Z",
        url: "https://example.test/runs/run_20261219_a",
        blocker: "typecheck failed in packages/control-plane",
      },
      {
        id: "run_20261219_b",
        avatarId: "av_shadow",
        avatarName: "Shadow Engineer",
        status: "running",
        summary: "Triage failing CI",
        startedAt: "2026-12-19T10:10:00.000Z",
        finishedAt: null,
        updatedAt: "2026-12-19T10:20:00.000Z",
        url: "https://example.test/runs/run_20261219_b",
        blocker: null,
      },
      {
        id: "run_20261219_c",
        avatarId: "av_engineer",
        avatarName: "Dirgha Engineer",
        status: "waiting_approval",
        summary: "Apply schema migration",
        startedAt: "2026-12-19T09:50:00.000Z",
        finishedAt: null,
        updatedAt: "2026-12-19T10:18:00.000Z",
        url: "https://example.test/runs/run_20261219_c",
        blocker: "needs approval for migration",
      },
      {
        id: "run_20261219_d",
        avatarId: "av_engineer",
        avatarName: "Dirgha Engineer",
        status: "queued",
        summary: "Draft release notes",
        startedAt: null,
        finishedAt: null,
        updatedAt: "2026-12-19T10:12:00.000Z",
        url: "https://example.test/runs/run_20261219_d",
        blocker: null,
      },
      {
        id: "run_20261218_e",
        avatarId: "av_release",
        avatarName: "Release Captain",
        status: "succeeded",
        summary: "Run smoke suite",
        startedAt: "2026-12-18T08:00:00.000Z",
        finishedAt: "2026-12-18T08:20:00.000Z",
        updatedAt: "2026-12-18T08:20:00.000Z",
        url: "https://example.test/runs/run_20261218_e",
        blocker: null,
      },
      {
        id: "run_20261218_f",
        avatarId: "av_shadow",
        avatarName: "Shadow Engineer",
        status: "cancelled",
        summary: "Old branch watch",
        startedAt: "2026-12-17T17:00:00.000Z",
        finishedAt: "2026-12-17T18:00:00.000Z",
        updatedAt: "2026-12-17T18:00:00.000Z",
        url: "https://example.test/runs/run_20261218_f",
        blocker: null,
      },
    ]),
    approvals: ok({
      pending: [
        {
          id: "ap_20261219_02",
          tool: "shell",
          action: "push",
          target: "refs/heads/fix-ci",
          status: "pending",
          requestedAt: "2026-12-19T10:15:00.000Z",
          expiresAt: "2026-12-19T10:45:00.000Z",
          decidedAt: null,
          decidedBy: null,
          url: "https://example.test/approvals/ap_20261219_02",
          note: "Push fixup commit to branch",
        },
        {
          id: "ap_20261219_01",
          tool: "avatar.relay",
          action: "raise_budget",
          target: "relay_20261219_01",
          status: "pending",
          requestedAt: "2026-12-19T10:05:00.000Z",
          expiresAt: "2026-12-19T11:05:00.000Z",
          decidedAt: null,
          decidedBy: null,
          url: "https://example.test/approvals/ap_20261219_01",
          note: "Raise relay budget by $5",
        },
      ],
      decided: [
        {
          id: "ap_20261218_01",
          tool: "shell",
          action: "apply_patch",
          target: "workspace/main",
          status: "approved",
          requestedAt: "2026-12-18T08:50:00.000Z",
          expiresAt: "2026-12-18T09:20:00.000Z",
          decidedAt: "2026-12-18T09:00:00.000Z",
          decidedBy: "user_owner",
          url: "https://example.test/approvals/ap_20261218_01",
          note: null,
        },
        {
          id: "ap_20261218_02",
          tool: "deploy",
          action: "staging",
          target: "service/api",
          status: "denied",
          requestedAt: "2026-12-18T09:10:00.000Z",
          expiresAt: "2026-12-18T09:40:00.000Z",
          decidedAt: "2026-12-18T09:30:00.000Z",
          decidedBy: "user_owner",
          url: "https://example.test/approvals/ap_20261218_02",
          note: "Hold until migration review",
        },
        {
          id: "ap_20261218_03",
          tool: "shell",
          action: "tag",
          target: "v2.2.3",
          status: "expired",
          requestedAt: "2026-12-18T07:30:00.000Z",
          expiresAt: "2026-12-18T08:00:00.000Z",
          decidedAt: "2026-12-18T08:00:00.000Z",
          decidedBy: null,
          url: "https://example.test/approvals/ap_20261218_03",
          note: "Expired before decision",
        },
      ],
    }),
    usage: ok({
      periodStart: "2026-12-18T12:00:00.000Z",
      periodEnd: "2026-12-19T12:00:00.000Z",
      items: [
        {
          avatarId: "av_engineer",
          avatarName: "Dirgha Engineer",
          budgetCents: 2000,
          spentCents: 1250,
          currency: "USD",
          url: "https://example.test/avatars/av_engineer",
        },
        {
          avatarId: "av_shadow",
          avatarName: "Shadow Engineer",
          budgetCents: 3000,
          spentCents: 3100,
          currency: "USD",
          url: "https://example.test/avatars/av_shadow",
        },
        {
          avatarId: "av_release",
          avatarName: "Release Captain",
          budgetCents: 0,
          spentCents: 450,
          currency: "USD",
          url: "https://example.test/avatars/av_release",
        },
      ],
    }),
    questions: ok([
      {
        id: "q_101",
        title: "Which migration window should we use?",
        url: "https://example.test/questions/q_101",
        status: "open",
        askedBy: "release-captain",
        createdAt: "2026-12-19T10:00:00.000Z",
        updatedAt: "2026-12-19T10:20:00.000Z",
        blocking: true,
        needsDecision: true,
        owner: "user_owner",
      },
      {
        id: "q_102",
        title: "Should the shadow engineer watch the release branch?",
        url: "https://example.test/questions/q_102",
        status: "open",
        askedBy: "shadow-engineer",
        createdAt: "2026-12-19T09:55:00.000Z",
        updatedAt: "2026-12-19T10:05:00.000Z",
        blocking: false,
        needsDecision: false,
        owner: null,
      },
      {
        id: "q_103",
        title: "Approve the staged rollout percentage?",
        url: "https://example.test/questions/q_103",
        status: "open",
        askedBy: "engineer",
        createdAt: "2026-12-19T09:30:00.000Z",
        updatedAt: "2026-12-19T09:55:00.000Z",
        blocking: false,
        needsDecision: true,
        owner: "user_owner",
      },
      {
        id: "q_104",
        title: "Do we need a database index for the report query?",
        url: "https://example.test/questions/q_104",
        status: "answered",
        askedBy: "engineer",
        createdAt: "2026-12-19T08:00:00.000Z",
        updatedAt: "2026-12-19T08:30:00.000Z",
        blocking: false,
        needsDecision: false,
        owner: "engineer",
      },
    ]),
  },
};

export const EMPTY_FIXTURE: DigestFixtureBundle = {
  generatedAt: "2026-12-19T00:00:00.000Z",
  baseline: null,
  sources: {
    pullRequests: ok([]),
    agentRuns: ok([]),
    approvals: ok({ pending: [], decided: [] }),
    usage: ok({ periodStart: null, periodEnd: null, items: [] }),
    questions: ok([]),
  },
};

// ── parsing ────────────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(path: string, message: string): never {
  throw new Error(`${path}: ${message}`);
}

function expectRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) fail(path, "expected an object");
  return value;
}

function expectArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) fail(path, "expected an array");
  return value;
}

function expectString(value: unknown, path: string, allowEmpty = false): string {
  if (typeof value !== "string") fail(path, "expected a string");
  if (!allowEmpty && value.trim().length === 0) fail(path, "must be a non-empty string");
  return value;
}

function expectOptionalString(value: unknown, path: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") fail(path, "expected a string or null");
  return value;
}

function expectTimestamp(value: unknown, path: string): string {
  const text = expectString(value, path);
  if (Number.isNaN(Date.parse(text))) fail(path, "expected an ISO-8601 timestamp");
  return text;
}

function expectOptionalTimestamp(value: unknown, path: string): string | null {
  if (value === undefined || value === null) return null;
  return expectTimestamp(value, path);
}

function expectOptionalBoolean(value: unknown, path: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") fail(path, "expected a boolean");
  return value;
}

function expectNonNegativeInt(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    fail(path, "expected a non-negative integer");
  }
  return value;
}

function expectEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    fail(path, `expected one of ${allowed.join(", ")}`);
  }
  return value as T;
}

function rejectUnknownKeys(record: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) fail(path, `unknown field "${key}"`);
  }
}

const PR_STATES: readonly PullRequestState[] = ["open", "merged", "closed"];
const REVIEW_DECISIONS: readonly PullRequestReviewDecision[] = [
  "approved",
  "changes_requested",
  "review_required",
  "none",
];
const PR_CHECKS: readonly PullRequestChecks[] = ["passing", "failing", "pending", "none"];

function parsePullRequest(value: unknown, path: string): PullRequestInput {
  const r = expectRecord(value, path);
  rejectUnknownKeys(
    r,
    [
      "id",
      "number",
      "title",
      "url",
      "state",
      "draft",
      "author",
      "updatedAt",
      "reviewDecision",
      "checks",
      "blocker",
      "relatedRunIds",
    ],
    path,
  );
  let number: number | null = null;
  if (r.number !== undefined && r.number !== null) {
    number = expectNonNegativeInt(r.number, `${path}.number`);
  }
  let relatedRunIds: string[] = [];
  if (r.relatedRunIds !== undefined) {
    relatedRunIds = expectArray(r.relatedRunIds, `${path}.relatedRunIds`).map((entry, i) =>
      expectString(entry, `${path}.relatedRunIds[${i}]`),
    );
  }
  const draft = expectOptionalBoolean(r.draft, `${path}.draft`) ?? false;
  return {
    id: expectString(r.id, `${path}.id`),
    number,
    title: expectString(r.title, `${path}.title`),
    url: expectString(r.url, `${path}.url`),
    state: expectEnum(r.state, PR_STATES, `${path}.state`),
    draft,
    author: expectOptionalString(r.author, `${path}.author`) ?? "",
    updatedAt: expectTimestamp(r.updatedAt, `${path}.updatedAt`),
    reviewDecision:
      r.reviewDecision === undefined
        ? "none"
        : expectEnum(r.reviewDecision, REVIEW_DECISIONS, `${path}.reviewDecision`),
    checks:
      r.checks === undefined
        ? "none"
        : expectEnum(r.checks, PR_CHECKS, `${path}.checks`),
    blocker: expectOptionalString(r.blocker, `${path}.blocker`),
    relatedRunIds,
  };
}

function parseAgentRun(value: unknown, path: string): AgentRunInput {
  const r = expectRecord(value, path);
  rejectUnknownKeys(
    r,
    [
      "id",
      "avatarId",
      "avatarName",
      "status",
      "summary",
      "startedAt",
      "finishedAt",
      "updatedAt",
      "url",
      "blocker",
    ],
    path,
  );
  return {
    id: expectString(r.id, `${path}.id`),
    avatarId: expectString(r.avatarId, `${path}.avatarId`),
    avatarName: expectOptionalString(r.avatarName, `${path}.avatarName`),
    status: expectEnum(r.status, AGENT_RUN_STATUSES, `${path}.status`) as AgentRunStatus,
    summary: expectOptionalString(r.summary, `${path}.summary`) ?? "",
    startedAt: expectOptionalTimestamp(r.startedAt, `${path}.startedAt`),
    finishedAt: expectOptionalTimestamp(r.finishedAt, `${path}.finishedAt`),
    updatedAt: expectTimestamp(r.updatedAt, `${path}.updatedAt`),
    url: expectOptionalString(r.url, `${path}.url`),
    blocker: expectOptionalString(r.blocker, `${path}.blocker`),
  };
}

function parseApproval(value: unknown, path: string): ApprovalInput {
  const r = expectRecord(value, path);
  rejectUnknownKeys(
    r,
    [
      "id",
      "tool",
      "action",
      "target",
      "status",
      "requestedAt",
      "expiresAt",
      "decidedAt",
      "decidedBy",
      "url",
      "note",
    ],
    path,
  );
  return {
    id: expectString(r.id, `${path}.id`),
    tool: expectString(r.tool, `${path}.tool`),
    action: expectString(r.action, `${path}.action`),
    target: expectString(r.target, `${path}.target`),
    status: expectEnum(r.status, APPROVAL_STATUSES, `${path}.status`) as ApprovalStatus,
    requestedAt: expectTimestamp(r.requestedAt, `${path}.requestedAt`),
    expiresAt: expectOptionalTimestamp(r.expiresAt, `${path}.expiresAt`),
    decidedAt: expectOptionalTimestamp(r.decidedAt, `${path}.decidedAt`),
    decidedBy: expectOptionalString(r.decidedBy, `${path}.decidedBy`),
    url: expectOptionalString(r.url, `${path}.url`),
    note: expectOptionalString(r.note, `${path}.note`),
  };
}

function parseApprovals(value: unknown, path: string): ApprovalsInput {
  const r = expectRecord(value, path);
  rejectUnknownKeys(r, ["pending", "decided"], path);
  const pending = (r.pending === undefined ? [] : expectArray(r.pending, `${path}.pending`)).map(
    (entry, i) => {
      const parsed = parseApproval(entry, `${path}.pending[${i}]`);
      if (parsed.status !== "pending") {
        fail(`${path}.pending[${i}].status`, 'pending list entries must have status "pending"');
      }
      return parsed;
    },
  );
  const decided = (r.decided === undefined ? [] : expectArray(r.decided, `${path}.decided`)).map(
    (entry, i) => {
      const parsed = parseApproval(entry, `${path}.decided[${i}]`);
      if (parsed.status === "pending") {
        fail(`${path}.decided[${i}].status`, 'decided list entries must not have status "pending"');
      }
      return parsed;
    },
  );
  return { pending, decided };
}

function parseUsage(value: unknown, path: string): UsageInput {
  const r = expectRecord(value, path);
  rejectUnknownKeys(r, ["periodStart", "periodEnd", "items"], path);
  if (r.items === undefined) fail(`${path}.items`, "is required");
  const items = expectArray(r.items, `${path}.items`).map((entry, i) => {
    const itemPath = `${path}.items[${i}]`;
    const item = expectRecord(entry, itemPath);
    rejectUnknownKeys(
      item,
      ["avatarId", "avatarName", "budgetCents", "spentCents", "currency", "url"],
      itemPath,
    );
    return {
      avatarId: expectString(item.avatarId, `${itemPath}.avatarId`),
      avatarName: expectOptionalString(item.avatarName, `${itemPath}.avatarName`),
      budgetCents: expectNonNegativeInt(item.budgetCents, `${itemPath}.budgetCents`),
      spentCents: expectNonNegativeInt(item.spentCents, `${itemPath}.spentCents`),
      currency:
        item.currency === undefined
          ? "USD"
          : expectString(item.currency, `${itemPath}.currency`),
      url: expectOptionalString(item.url, `${itemPath}.url`),
    };
  });
  return {
    periodStart: expectOptionalTimestamp(r.periodStart, `${path}.periodStart`),
    periodEnd: expectOptionalTimestamp(r.periodEnd, `${path}.periodEnd`),
    items,
  };
}

function parseQuestion(value: unknown, path: string): QuestionInput {
  const r = expectRecord(value, path);
  rejectUnknownKeys(
    r,
    [
      "id",
      "title",
      "url",
      "status",
      "askedBy",
      "createdAt",
      "updatedAt",
      "blocking",
      "needsDecision",
      "owner",
    ],
    path,
  );
  return {
    id: expectString(r.id, `${path}.id`),
    title: expectString(r.title, `${path}.title`),
    url: expectString(r.url, `${path}.url`),
    status: expectEnum(r.status, QUESTION_STATUSES, `${path}.status`) as QuestionStatus,
    askedBy: expectOptionalString(r.askedBy, `${path}.askedBy`),
    createdAt: expectOptionalTimestamp(r.createdAt, `${path}.createdAt`),
    updatedAt: expectTimestamp(r.updatedAt, `${path}.updatedAt`),
    blocking: expectOptionalBoolean(r.blocking, `${path}.blocking`) ?? false,
    needsDecision: expectOptionalBoolean(r.needsDecision, `${path}.needsDecision`) ?? false,
    owner: expectOptionalString(r.owner, `${path}.owner`),
  };
}

function parseBaselineCounts(value: unknown, path: string): DigestBaselineCounts {
  const r = expectRecord(value, path);
  const fields = [
    "openPullRequests",
    "activeRuns",
    "pendingApprovals",
    "budgetSpentCents",
    "openQuestions",
  ] as const;
  rejectUnknownKeys(r, fields, path);
  const count = (key: (typeof fields)[number]): number | null => {
    const raw = r[key];
    if (raw === null || raw === undefined) return null;
    return expectNonNegativeInt(raw, `${path}.${key}`);
  };
  return {
    openPullRequests: count("openPullRequests"),
    activeRuns: count("activeRuns"),
    pendingApprovals: count("pendingApprovals"),
    budgetSpentCents: count("budgetSpentCents"),
    openQuestions: count("openQuestions"),
  };
}

function parseBaseline(value: unknown, path: string): DigestBaseline {
  const r = expectRecord(value, path);
  rejectUnknownKeys(r, ["generatedAt", "counts"], path);
  return {
    generatedAt: expectTimestamp(r.generatedAt, `${path}.generatedAt`),
    counts: parseBaselineCounts(r.counts, `${path}.counts`),
  };
}

function parseSource<T>(
  value: unknown,
  path: string,
  parseData: (data: unknown, dataPath: string) => T,
): SourceResult<T> {
  const r = expectRecord(value, path);
  if (r.status === "ok") {
    if (!("data" in r)) fail(`${path}.data`, "is required for status \"ok\"");
    return { status: "ok", data: parseData(r.data, `${path}.data`) };
  }
  if (r.status === "unavailable") {
    rejectUnknownKeys(r, ["status", "reason"], path);
    const reason = r.reason === undefined
      ? "source reported unavailable"
      : expectString(r.reason, `${path}.reason`, true);
    return { status: "unavailable", reason };
  }
  fail(`${path}.status`, 'expected "ok" or "unavailable"');
}

export function parseDigestBundle(value: unknown): DigestFixtureBundle {
  const r = expectRecord(value, "bundle");
  rejectUnknownKeys(r, ["generatedAt", "baseline", "sources"], "bundle");
  const sourcesRecord = r.sources === undefined ? {} : expectRecord(r.sources, "bundle.sources");
  for (const key of Object.keys(sourcesRecord)) {
    if (!(SOURCE_NAMES as readonly string[]).includes(key)) {
      fail("bundle.sources", `unknown source "${key}" (expected ${SOURCE_NAMES.join(", ")})`);
    }
  }
  const sources: DigestFixtureSources = {};
  if (sourcesRecord.pullRequests !== undefined) {
    sources.pullRequests = parseSource(
      sourcesRecord.pullRequests,
      "bundle.sources.pullRequests",
      (data, path) => expectArray(data, path).map((entry, i) => parsePullRequest(entry, `${path}[${i}]`)),
    );
  }
  if (sourcesRecord.agentRuns !== undefined) {
    sources.agentRuns = parseSource(
      sourcesRecord.agentRuns,
      "bundle.sources.agentRuns",
      (data, path) => expectArray(data, path).map((entry, i) => parseAgentRun(entry, `${path}[${i}]`)),
    );
  }
  if (sourcesRecord.approvals !== undefined) {
    sources.approvals = parseSource(
      sourcesRecord.approvals,
      "bundle.sources.approvals",
      parseApprovals,
    );
  }
  if (sourcesRecord.usage !== undefined) {
    sources.usage = parseSource(sourcesRecord.usage, "bundle.sources.usage", parseUsage);
  }
  if (sourcesRecord.questions !== undefined) {
    sources.questions = parseSource(
      sourcesRecord.questions,
      "bundle.sources.questions",
      (data, path) => expectArray(data, path).map((entry, i) => parseQuestion(entry, `${path}[${i}]`)),
    );
  }
  const bundle: DigestFixtureBundle = { sources };
  if (r.generatedAt !== undefined) {
    bundle.generatedAt = expectTimestamp(r.generatedAt, "bundle.generatedAt");
  }
  if (r.baseline !== undefined && r.baseline !== null) {
    bundle.baseline = parseBaseline(r.baseline, "bundle.baseline");
  } else {
    bundle.baseline = null;
  }
  return bundle;
}

export function baselineFromDigest(value: unknown): DigestBaseline {
  const r = expectRecord(value, "previous digest");
  if (r.kind !== undefined && r.kind !== DIGEST_KIND) {
    fail("previous digest.kind", `expected "${DIGEST_KIND}"`);
  }
  const generatedAt = expectTimestamp(r.generatedAt, "previous digest.generatedAt");
  const summary = expectRecord(r.summary, "previous digest.summary");
  const count = (key: string): number | null => {
    const raw = summary[key];
    if (raw === null || raw === undefined) return null;
    return expectNonNegativeInt(raw, `previous digest.summary.${key}`);
  };
  return {
    generatedAt,
    counts: {
      openPullRequests: count("openPullRequests"),
      activeRuns: count("activeRuns"),
      pendingApprovals: count("pendingApprovals"),
      budgetSpentCents: count("budgetSpentCents"),
      openQuestions: count("openQuestions"),
    },
  };
}

export function unavailableBundle(reason: string): DigestFixtureBundle {
  const unavailable = <T>(): SourceResult<T> => ({ status: "unavailable", reason });
  return {
    sources: {
      pullRequests: unavailable(),
      agentRuns: unavailable(),
      approvals: unavailable(),
      usage: unavailable(),
      questions: unavailable(),
    },
  };
}
