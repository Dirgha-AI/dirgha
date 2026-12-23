/**
 * Durable failed approval step-up proof lockout.
 *
 * Approval decision step-up proofs are brute-forceable if invalid codes are
 * only answered with a 403: six digits is a small space. This wrapper reuses
 * the existing durable login lockout (`LoginLockout` + `login_lockouts`) under
 * its own bucket namespace, `approval-stepup:<userId>`, so:
 *
 * - approval proof failures cannot lock a user out of normal login, and login
 *   failures do not silently consume the approval budget;
 * - the bucket is per user, not per IP: deciding an approval already requires
 *   an authenticated identity, and a shared NAT address must not let one
 *   account's failures lock another account out;
 * - the lockout config, window, lockout duration and fail-closed store
 *   behaviour are the same `config.loginLockout` settings login uses.
 *
 * Only genuine proof verification failures count. Configuration/state
 * refusals (missing TOTP enrollment, disallowed method, missing master key,
 * unreadable secret, session step-up reasons) never consume the budget.
 */

import {
  DEFAULT_LOGIN_LOCKOUT,
  type AppConfig,
  type LoginLockoutConfig,
} from "../config.ts";
import {
  LoginLockout,
  repositoryLoginLockoutStore,
  type LockoutLogger,
  type LoginLockoutStore,
  type LockoutVerdict,
} from "../auth/lockout.ts";
import type { Repository } from "../db/repository.ts";
import { ApiError } from "../http/errors.ts";

/** Bucket prefix; the rest of the key is the deciding user's id. */
export const APPROVAL_STEP_UP_LOCKOUT_PREFIX = "approval-stepup:";

export function approvalStepUpLockoutKey(userId: string): string {
  return `${APPROVAL_STEP_UP_LOCKOUT_PREFIX}${userId}`;
}

export function approvalStepUpLockoutConfig(config: AppConfig): LoginLockoutConfig {
  return config.loginLockout ?? DEFAULT_LOGIN_LOCKOUT;
}

/**
 * Step-up refusal reasons that represent an actually rejected/malformed proof.
 * `totp_code_invalid`, `totp_code_replayed` and `totp_code_shape_invalid` come
 * from the built-in TOTP verifier; `proof_rejected` is the default hook and
 * service-level verifier refusal; `verifier_rejected`/`verifier_error` come
 * from the injected verifier in `assertApprovalStepUp`.
 *
 * Deliberately NOT counted: `totp_method_not_allowed`, `totp_not_enrolled`,
 * `totp_not_active`, `totp_master_key_missing`, `totp_secret_unreadable`
 * (configuration/state refusals), `proof_required`, `proof_method_not_allowed`
 * (nothing was verified) and the session step-up reasons.
 */
const FAILED_PROOF_REASONS: ReadonlySet<string> = new Set([
  "totp_code_invalid",
  "totp_code_replayed",
  "totp_code_shape_invalid",
  "proof_rejected",
  "verifier_rejected",
  "verifier_error",
  // WebAuthn: only a refusal that says the authenticator's answer was wrong
  // spends budget. A mismatched origin/rpId, an unknown or expired challenge
  // and a malformed envelope are deployment or client state, not a sign that
  // someone is guessing, so they are refused without locking the account.
  "webauthn_signature_invalid",
  "webauthn_credential_unknown",
  "webauthn_counter_regressed",
  "webauthn_user_presence_missing",
]);

export function isApprovalStepUpProofFailure(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.code !== "step_up_required") return false;
  const details = error.details;
  if (typeof details !== "object" || details === null) return false;
  const reason = (details as { reason?: unknown }).reason;
  return typeof reason === "string" && FAILED_PROOF_REASONS.has(reason);
}

/** Same 429 shape as the auth lockout helper, with an approval-specific message. */
export function approvalStepUpLockoutError(verdict: LockoutVerdict): ApiError {
  const unavailable = verdict.reason === "store_unavailable";
  return new ApiError(
    429,
    unavailable ? "lockout_unavailable" : "account_locked",
    unavailable
      ? "Approval step-up lockout state is unavailable; refusing the attempt"
      : "Too many failed approval step-up attempts; try again later",
    { retryAfterSeconds: verdict.retryAfterSeconds },
  );
}

/**
 * Per-user approval step-up budget over the shared durable lockout table.
 * The configured `emailLimit` is the per-principal failure limit; `ipLimit`
 * is not used because approvals have no IP bucket.
 */
export class ApprovalStepUpLockout {
  private readonly config: LoginLockoutConfig;
  private readonly lockout: LoginLockout;

  constructor(config: LoginLockoutConfig, lockout: LoginLockout) {
    this.config = config;
    this.lockout = lockout;
  }

  get enabled(): boolean {
    return this.config.enabled;
  }

  check(userId: string, nowMs: number): LockoutVerdict {
    if (!this.config.enabled) return { locked: false, retryAfterSeconds: 0, reason: null };
    return this.lockout.check(approvalStepUpLockoutKey(userId), nowMs);
  }

  recordFailure(userId: string, nowMs: number): LockoutVerdict {
    if (!this.config.enabled) return { locked: false, retryAfterSeconds: 0, reason: null };
    return this.lockout.recordFailure(approvalStepUpLockoutKey(userId), this.config.emailLimit, nowMs);
  }

  clear(userId: string): void {
    if (!this.config.enabled) return;
    this.lockout.clear(approvalStepUpLockoutKey(userId));
  }

  /**
   * Administrative unlock: clear this user's approval step-up bucket in memory
   * and in the durable store even when the lockout is disabled, reporting
   * whether the store accepted the delete.
   */
  clearDurable(userId: string): boolean {
    return this.lockout.clearDurable(approvalStepUpLockoutKey(userId));
  }
}

/** Build the approval lockout backed by the same SQLite `login_lockouts` table. */
export function createApprovalStepUpLockout(
  config: AppConfig,
  repo: Repository,
): ApprovalStepUpLockout {
  const lockoutConfig = approvalStepUpLockoutConfig(config);
  const store = repositoryLoginLockoutStore(repo);
  return new ApprovalStepUpLockout(lockoutConfig, new LoginLockout(lockoutConfig, { store }));
}

/** Test/embedding seam: wrap a caller-supplied store or logger. */
export function createApprovalStepUpLockoutWithStore(
  config: AppConfig | LoginLockoutConfig,
  store: LoginLockoutStore | null,
  logger?: LockoutLogger,
): ApprovalStepUpLockout {
  const lockoutConfig =
    "loginLockout" in config
      ? (config as AppConfig).loginLockout ?? DEFAULT_LOGIN_LOCKOUT
      : (config as LoginLockoutConfig);
  return new ApprovalStepUpLockout(
    lockoutConfig,
    new LoginLockout(lockoutConfig, { store, logger }),
  );
}
