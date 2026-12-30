/**
 * Work-item submit plan and idempotent status sync (W1-08 slice).
 *
 * `buildSubmitPlan` turns a work item plus repository/head evidence into an
 * explicit, deterministic plan: commit / push / open-or-update PR operations,
 * a PR body with `Fixes <externalId>`, `externalUrls`, a mapped status-sync
 * decision and a digest-bound `response` activity. It performs no git,
 * network or provider mutation itself — the CLI prints the plan by default
 * and only applies the provider status/link step with `--apply`.
 *
 * `planStatusSync` preserves human decisions: a terminal status (done /
 * canceled) is never moved back, and a status edited by a human after the
 * last agent sync is left alone. `mapPrStatusToWorkStatus` maps PR state and
 * review state onto the work-item status vocabulary.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { sha256Hex } from "../safety/lokahi-crypto.js";
import type { WorkItem, WorkItemSource, WorkItemStatus } from "./types.js";
import { branchNameForWorkItem } from "./types.js";

export const WORK_SUBMIT_SCHEMA = "dirgha.work-submit.v1" as const;
export const WORK_ACTIVITY_SCHEMA = "dirgha.work-activity.v1" as const;

export type SubmitOperationKind =
  | "commit"
  | "push"
  | "open-pr"
  | "update-pr"
  | "status-sync"
  | "comment";

export interface SubmitOperation {
  kind: SubmitOperationKind;
  description: string;
  args?: string[];
}

export interface SubmitExternalUrl {
  label: string;
  url: string;
}

export interface StatusSyncDecision {
  apply: boolean;
  reason: string;
  next?: WorkItemStatus;
}

export interface ResponseActivity {
  schema: typeof WORK_ACTIVITY_SCHEMA;
  type: "response";
  itemId: string;
  sessionId?: string;
  prUrl?: string;
  headSha: string;
  body: string;
  digest: string;
  at: string;
}

export interface SubmitPrEvidence {
  number: number;
  url: string;
  headSha?: string;
}

export interface BuildSubmitPlanInput {
  item: WorkItem;
  repo: { owner: string; name: string };
  branch?: string;
  baseBranch?: string;
  headSha: string;
  existingPr?: SubmitPrEvidence;
  sessionId?: string;
  provider?: WorkItemSource;
  hasToken?: boolean;
  humanEditedAt?: string;
  lastAgentSyncAt?: string;
  now?: string;
}

export interface SubmitPlan {
  schema: typeof WORK_SUBMIT_SCHEMA;
  dryRun: true;
  itemId: string;
  externalId: string;
  source: WorkItemSource;
  repo: { owner: string; name: string };
  branch: string;
  baseBranch: string;
  headSha: string;
  prTitle: string;
  prBody: string;
  fixesLine: string;
  externalUrls: SubmitExternalUrl[];
  operations: SubmitOperation[];
  idempotency: "existing-pr" | "new-pr";
  statusSync: StatusSyncDecision;
  responseActivity: ResponseActivity;
  preconditions: string[];
}

export class WorkSubmitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkSubmitError";
  }
}

const TERMINAL_STATUSES: ReadonlySet<WorkItemStatus> = new Set(["done", "canceled"]);
const SHA_RE = /^[0-9a-f]{7,40}$/i;
const BRANCH_RE = /^(?!-)[A-Za-z0-9._\/-]{1,120}$/;

/**
 * Decide whether an agent may move a work item to `desired`. Terminal states
 * and human edits newer than the last agent sync are preserved.
 */
export function planStatusSync(input: {
  current: WorkItemStatus;
  desired: WorkItemStatus;
  humanEditedAt?: string;
  lastAgentSyncAt?: string;
}): StatusSyncDecision {
  if (TERMINAL_STATUSES.has(input.current)) {
    return { apply: false, reason: `terminal state preserved: ${input.current}` };
  }
  if (input.current === input.desired) {
    return { apply: false, reason: `already ${input.desired}` };
  }
  if (
    input.humanEditedAt !== undefined &&
    (input.lastAgentSyncAt === undefined || input.humanEditedAt > input.lastAgentSyncAt)
  ) {
    return {
      apply: false,
      reason: `human edit at ${input.humanEditedAt} preserved (last agent sync ${input.lastAgentSyncAt ?? "never"})`,
    };
  }
  return { apply: true, reason: `agent sync ${input.current} -> ${input.desired}`, next: input.desired };
}

/** Map GitHub PR state + review state onto the work-item status vocabulary. */
export function mapPrStatusToWorkStatus(
  prState: "open" | "merged" | "closed",
  review: "approved" | "changes_requested" | "pending" = "pending",
): WorkItemStatus {
  if (prState === "merged") return "done";
  if (prState === "closed") return "canceled";
  return review === "changes_requested" ? "in_progress" : "in_review";
}

function preconditionErrors(input: BuildSubmitPlanInput): string[] {
  const errors: string[] = [];
  const source = input.provider ?? input.item.source;
  if (source === "linear" && input.hasToken === false) {
    errors.push("missing LINEAR_API_KEY for linear provider");
  }
  if (source === "github" && input.hasToken === false) {
    errors.push("missing GitHub authentication for github provider");
  }
  if (input.repo.owner.trim() === "" || input.repo.name.trim() === "") {
    errors.push("repository owner/name is required");
  }
  if (!BRANCH_RE.test(input.branch ?? "")) {
    errors.push("branch name is missing or unsafe");
  }
  return errors;
}

export function buildSubmitPlan(input: BuildSubmitPlanInput): SubmitPlan {
  if (!input || !input.item) throw new WorkSubmitError("work item is required");
  const headSha = input.headSha?.trim() ?? "";
  if (!SHA_RE.test(headSha)) {
    throw new WorkSubmitError("headSha must be a 7-40 character hex commit sha");
  }
  const branch = input.branch ?? branchNameForWorkItem(input.item);
  const baseBranch = input.baseBranch ?? "main";
  if (!BRANCH_RE.test(baseBranch)) throw new WorkSubmitError("baseBranch is missing or unsafe");
  const at = input.now ?? new Date().toISOString();
  const source = input.provider ?? input.item.source;
  const externalId = input.item.externalId || input.item.id;
  const fixesLine = `Fixes ${externalId}`;
  const acceptance = input.item.acceptance ?? [];
  const prBody = [
    input.item.title,
    "",
    fixesLine,
    "",
    input.item.description?.trim() || "(no description)",
    ...(acceptance.length > 0
      ? ["", "Acceptance criteria:", ...acceptance.map((criterion) => `- [ ] ${criterion}`)]
      : []),
    "",
    `Agent head: ${headSha}`,
    ...(input.sessionId ? [`Session: ${input.sessionId}`] : []),
  ].join("\n");
  const prTitle = input.item.title.trim() || `Work item ${externalId}`;
  const existingPr = input.existingPr;
  const externalUrls: SubmitExternalUrl[] = existingPr
    ? [{ label: "pull-request", url: existingPr.url }]
    : [];
  const operations: SubmitOperation[] = [
    {
      kind: "commit",
      description: `commit the change on ${branch} at ${headSha.slice(0, 12)}`,
      args: ["git", "add", "-A"],
    },
    {
      kind: "push",
      description: `push ${branch} to ${input.repo.owner}/${input.repo.name}`,
      args: ["git", "push", "-u", "origin", branch],
    },
    existingPr
      ? {
          kind: "update-pr",
          description:
            existingPr.headSha !== undefined && existingPr.headSha !== headSha
              ? `PR #${existingPr.number} head moved ${existingPr.headSha.slice(0, 12)} -> ${headSha.slice(0, 12)}; update PR body`
              : `PR #${existingPr.number} already exists; reuse it idempotently`,
          args: ["gh", "pr", "edit", String(existingPr.number), "--body", "<prBody>"],
        }
      : {
          kind: "open-pr",
          description: `open a PR from ${branch} into ${baseBranch}`,
          args: ["gh", "pr", "create", "--base", baseBranch, "--head", branch, "--title", prTitle, "--body", "<prBody>"],
        },
  ];
  const statusSync = planStatusSync({
    current: input.item.status,
    desired: "in_review",
    ...(input.humanEditedAt !== undefined ? { humanEditedAt: input.humanEditedAt } : {}),
    ...(input.lastAgentSyncAt !== undefined ? { lastAgentSyncAt: input.lastAgentSyncAt } : {}),
  });
  if (statusSync.apply && statusSync.next) {
    operations.push({
      kind: "status-sync",
      description: `move work item ${externalId} to ${statusSync.next}`,
    });
  }
  const body = `Submitted ${headSha.slice(0, 12)} on ${branch}${existingPr ? ` (PR #${existingPr.number})` : ""}`;
  const activityBase = {
    schema: WORK_ACTIVITY_SCHEMA,
    type: "response" as const,
    itemId: input.item.id,
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    ...(existingPr ? { prUrl: existingPr.url } : {}),
    headSha,
    body,
    at,
  };
  const digest = sha256Hex(JSON.stringify({ ...activityBase, digest: undefined }));
  const responseActivity: ResponseActivity = { ...activityBase, digest };
  operations.push({
    kind: "comment",
    description: `record response activity on ${externalId} (digest ${digest.slice(0, 12)})`,
  });
  return {
    schema: WORK_SUBMIT_SCHEMA,
    dryRun: true,
    itemId: input.item.id,
    externalId,
    source,
    repo: { owner: input.repo.owner, name: input.repo.name },
    branch,
    baseBranch,
    headSha,
    prTitle,
    prBody,
    fixesLine,
    externalUrls,
    operations,
    idempotency: existingPr ? "existing-pr" : "new-pr",
    statusSync,
    responseActivity,
    preconditions: preconditionErrors({ ...input, branch, provider: source }),
  };
}
