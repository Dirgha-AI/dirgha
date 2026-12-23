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
import type { StepUpProof, StepUpVerifier } from "./service.ts";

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
  if (cfg.riskLevels.includes(approval.riskLevel ?? "")) return { required: true, matchedOn: "risk_level" };
  if (cfg.kinds.includes(approval.kind ?? "")) return { required: true, matchedOn: "kind" };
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

/**
 * Reasons a pluggable proof verifier can refuse. They are separate from the
 * session reasons above so an operator can tell "no session step-up" from
 * "the second factor said no".
 */
export type StepUpProofReason =
  | "proof_required"
  | "proof_method_not_allowed"
  | "verifier_rejected"
  | "verifier_error";

function refuseProof(
  reason: StepUpProofReason,
  input: {
    approval: ApprovalRow;
    cfg: ApprovalStepUpConfig;
    matchedOn: string | null;
    method: string | null;
  },
): ApiError {
  const messages: Record<StepUpProofReason, string> = {
    proof_required: "This approval requires a step-up proof; supply { method, proof }",
    proof_method_not_allowed: "This approval does not accept the supplied step-up method",
    verifier_rejected: "Step-up proof was rejected",
    verifier_error: "Step-up verifier failed; refusing the decision",
  };
  return new ApiError(403, "step_up_required", messages[reason], {
    reason,
    approvalId: input.approval.id,
    matchedOn: input.matchedOn,
    method: input.method,
    ttlSeconds: input.cfg.ttlSeconds,
    verifier: true,
  });
}

export interface AssertStepUpProofInput {
  config: AppConfig;
  repo: Repository;
  identity: Identity;
  approval: ApprovalRow;
  decision: "approve" | "deny";
  /** The per-request `{ method, proof }` from the decide body, if any. */
  proof: StepUpProof | null;
  /** Injected verifier; when absent the historical default hook applies. */
  verifier?: StepUpVerifier | null;
  now: Date;
}

/**
 * Full step-up gate for a decision: the session freshness from #336 plus, when
 * a verifier is injected, a real verdict on the supplied proof.
 *
 * Order matters. The session check runs first and is never skipped by a
 * verifier, so injecting a verifier can only add a requirement. Once a verifier
 * is configured it must return literal `true`; a missing proof, a throw, a
 * rejected promise or any other return value refuses the decision. A deployment
 * that configures no verifier keeps the previous behaviour exactly.
 *
 * Returns whether the proof was verified here, so the service can persist the
 * decision without calling the verifier a second time.
 */
export async function assertApprovalStepUp(
  input: AssertStepUpProofInput,
): Promise<{ proofVerified: boolean }> {
  assertFreshStepUp(input);
  if (input.decision !== "approve") return { proofVerified: false };

  const requirement = stepUpRequirement(input.config, input.approval);
  const required = requirement.required || input.approval.stepUpRequired === true;
  if (!required || !input.verifier) return { proofVerified: false };

  const cfg = approvalStepUpConfig(input.config);
  const base = {
    approval: input.approval,
    cfg,
    matchedOn: requirement.matchedOn,
    method: input.proof?.method ?? null,
  };
  if (!input.proof) throw refuseProof("proof_required", base);
  const methods = input.approval.stepUpMethods ?? [];
  if (methods.length > 0 && !methods.includes(input.proof.method)) {
    throw refuseProof("proof_method_not_allowed", base);
  }

  let verified: unknown = false;
  try {
    verified = await input.verifier({
      approval: input.approval,
      proof: input.proof,
      deciderId: input.identity.userId,
      now: input.now,
    });
  } catch (error) {
    // The built-in TOTP and WebAuthn verifiers refuse with their own named
    // `403 step_up_required`; keep that reason so an operator can tell a bad
    // code from a bad assertion. Anything else is an error, never a verdict.
    if (error instanceof ApiError && error.status === 403 && error.code === "step_up_required") {
      throw error;
    }
    throw refuseProof("verifier_error", base);
  }
  // `!== true` on purpose: a truthy object is not a verification.
  if (verified !== true) throw refuseProof("verifier_rejected", base);
  return { proofVerified: true };
}
