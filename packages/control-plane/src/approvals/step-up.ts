/**
 * Session step-up enforcement for high-risk approval decisions.
 *
 * Approving a record whose `riskLevel` or `kind` matches the configured
 * high-risk sets requires the deciding browser session to have re-authenticated
 * recently (`POST /api/v1/auth/step-up` persists `sessions.step_up_at`). Missing,
 * revoked or expired freshness is refused with 403 `step_up_required`; deny
 * decisions are never blocked. Configurations without the new knobs keep the
 * documented conservative defaults (high/critical, 300 s), and non-high-risk
 * approvals keep their previous behaviour.
 */

import {
  DEFAULT_APPROVAL_STEP_UP,
  type AppConfig,
  type ApprovalStepUpConfig,
} from "../config.ts";
import type { Repository } from "../db/repository.ts";
import { ApiError } from "../http/errors.ts";
import type { ApprovalRow, Identity } from "../types.ts";

export const STEP_UP_METHOD = "password";

export function approvalStepUpConfig(config: AppConfig): ApprovalStepUpConfig {
  return config.approvalStepUp ?? DEFAULT_APPROVAL_STEP_UP;
}

export interface StepUpRequirement {
  required: boolean;
  matchedOn: "risk_level" | "kind" | null;
}

export function stepUpRequirement(
  config: AppConfig,
  approval: Pick<ApprovalRow, "riskLevel" | "kind">,
): StepUpRequirement {
  const cfg = approvalStepUpConfig(config);
  if (!cfg.enabled) return { required: false, matchedOn: null };
  if (cfg.riskLevels.includes(approval.riskLevel)) return { required: true, matchedOn: "risk_level" };
  if (cfg.kinds.includes(approval.kind)) return { required: true, matchedOn: "kind" };
  return { required: false, matchedOn: null };
}

export interface StepUpStatus {
  active: boolean;
  verifiedAt: string | null;
  expiresAt: string | null;
  method: string | null;
}

/** Freshness of a session's step-up, for `/auth/me` and the step-up response. */
export function stepUpStatus(
  repo: Repository,
  sessionId: string,
  config: AppConfig,
  now: Date,
): StepUpStatus {
  const session = repo.sessionById(sessionId);
  const ttlMs = approvalStepUpConfig(config).ttlSeconds * 1000;
  const verifiedAt = session?.stepUpAt ?? null;
  if (!session || !verifiedAt || session.revokedAt) {
    return { active: false, verifiedAt, expiresAt: null, method: session?.stepUpMethod ?? null };
  }
  const expiresAtMs = Date.parse(verifiedAt) + ttlMs;
  return {
    active: expiresAtMs > now.getTime(),
    verifiedAt,
    expiresAt: new Date(expiresAtMs).toISOString(),
    method: session.stepUpMethod,
  };
}

function refuse(
  reason: "session_required" | "session_invalid" | "missing" | "expired",
  input: { approval: ApprovalRow; cfg: ApprovalStepUpConfig; matchedOn: string | null },
): ApiError {
  const messages: Record<typeof reason, string> = {
    session_required: "High-risk approval requires a recent password re-authentication in a browser session",
    session_invalid: "The session is no longer valid for step-up",
    missing: "High-risk approval requires step-up; re-authenticate first",
    expired: "Step-up has expired; re-authenticate before deciding this approval",
  };
  return new ApiError(403, "step_up_required", messages[reason], {
    reason,
    approvalId: input.approval.id,
    matchedOn: input.matchedOn,
    method: STEP_UP_METHOD,
    ttlSeconds: input.cfg.ttlSeconds,
  });
}

export interface AssertStepUpInput {
  config: AppConfig;
  repo: Repository;
  identity: Identity;
  approval: ApprovalRow;
  decision: "approve" | "deny";
  now: Date;
}

/** Throws 403 `step_up_required` unless the decision is allowed. Fail closed. */
export function assertFreshStepUp(input: AssertStepUpInput): void {
  if (input.decision !== "approve") return;
  const requirement = stepUpRequirement(input.config, input.approval);
  if (!requirement.required) return;
  const cfg = approvalStepUpConfig(input.config);
  const base = { approval: input.approval, cfg, matchedOn: requirement.matchedOn };

  if (input.identity.kind !== "session" || !input.identity.sessionId) {
    throw refuse("session_required", base);
  }
  const session = input.repo.sessionById(input.identity.sessionId);
  if (!session || session.revokedAt || Date.parse(session.expiresAt) <= input.now.getTime()) {
    throw refuse("session_invalid", base);
  }
  if (!session.stepUpAt) throw refuse("missing", base);
  const verifiedAt = Date.parse(session.stepUpAt);
  // A timestamp in the future is not freshness we can trust.
  if (!Number.isFinite(verifiedAt) || verifiedAt > input.now.getTime() + 60_000) {
    throw refuse("expired", base);
  }
  if (input.now.getTime() - verifiedAt > cfg.ttlSeconds * 1000) throw refuse("expired", base);
}
