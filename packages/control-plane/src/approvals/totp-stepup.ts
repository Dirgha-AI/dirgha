/**
 * Built-in TOTP verification for control-plane approval step-up proofs.
 *
 * The historical default proof hook only checked that the claimed method was
 * listed on the record and that the proof string was at least 8 characters, so
 * any 8-character string satisfied a `totp` step-up. This module is the real
 * check: it verifies the deciding user's enrolled TOTP secret (sealed under
 * `DIRGHA_MASTER_KEY`), at the request's own clock, with the same +/-1 step
 * window the login and session step-up paths use, and advances the shared
 * per-user replay high-water mark (`user_mfa.last_used_step`).
 *
 * Every refusal is `403 step_up_required` with a named `reason`, and nothing is
 * written to the approval, vote or audit tables: the caller verifies before it
 * mutates. The raw code is never logged or persisted; the decision stores only
 * the SHA-256 `proofDigest` the service already computed.
 *
 * Replay enforcement, stated exactly: a code is accepted only when its matched
 * RFC 6238 step is strictly greater than `user_mfa.last_used_step`, and that
 * mark is advanced on acceptance. The mark is per user and shared with login
 * MFA and `POST /api/v1/auth/step-up`, so a code spent at login cannot be
 * reused for an approval decision (and vice versa). The mark is monotonic for
 * the lifetime of the secret; re-enrolling resets it with the new secret.
 */

import { userMfa, decryptMfaSecret, touchUserMfaStep, verifyTotp } from "../auth/mfa.ts";
import type { AppConfig } from "../config.ts";
import type { Repository } from "../db/repository.ts";
import { ApiError } from "../http/errors.ts";

/** The one method name this module verifies. */
export const TOTP_STEP_UP_METHOD = "totp";

export type TotpStepUpReason =
  | "totp_method_not_allowed"
  | "totp_code_shape_invalid"
  | "totp_master_key_missing"
  | "totp_not_enrolled"
  | "totp_not_active"
  | "totp_secret_unreadable"
  | "totp_code_invalid"
  | "totp_code_replayed";

const MESSAGES: Record<TotpStepUpReason, string> = {
  totp_method_not_allowed: "This approval does not accept a TOTP step-up proof",
  totp_code_shape_invalid: "A TOTP step-up proof must be exactly the 6-digit code from the authenticator app",
  totp_master_key_missing: "TOTP step-up is unavailable: DIRGHA_MASTER_KEY is not configured",
  totp_not_enrolled: "TOTP step-up requires an enrolled authenticator; none is enrolled for this account",
  totp_not_active: "TOTP step-up requires an activated authenticator; this account has not activated TOTP",
  totp_secret_unreadable: "The stored TOTP secret cannot be decrypted with the configured master key",
  totp_code_invalid: "The TOTP code is wrong or outside the accepted time window",
  totp_code_replayed: "This TOTP code was already used; wait for the next code",
};

/** Refuse a TOTP step-up. Shape matches the other step-up refusals (403). */
export function totpStepUpRefused(
  reason: TotpStepUpReason,
  extra: Record<string, unknown> = {},
): ApiError {
  return new ApiError(403, "step_up_required", MESSAGES[reason], {
    reason,
    method: TOTP_STEP_UP_METHOD,
    ...extra,
  });
}

export interface AssertTotpStepUpInput {
  repo: Repository;
  config: AppConfig;
  /** The user casting the decision; their secret is the only one checked. */
  userId: string;
  /** The claimed code from the decide body. Validated, never logged. */
  code: unknown;
  now: Date;
}

/**
 * Verify `code` as a TOTP step-up proof for `userId`. Returns the matched
 * RFC 6238 step on success and throws `403 step_up_required` with a named
 * reason on every failure. Fail closed: no secret, no master key, an
 * unreadable secret, a malformed/wrong/expired code or a replayed step are all
 * refusals, never a pass.
 */
export function assertTotpStepUp(input: AssertTotpStepUpInput): number {
  // Shape first: the proof must be exactly the six digits an app shows. Padding
  // or whitespace is not "the code", and there is nothing to check until the
  // shape is exact.
  if (typeof input.code !== "string" || !/^\d{6}$/.test(input.code)) {
    throw totpStepUpRefused("totp_code_shape_invalid");
  }
  if (!input.config.masterKey) throw totpStepUpRefused("totp_master_key_missing");

  const row = userMfa(input.repo, input.userId);
  if (!row) throw totpStepUpRefused("totp_not_enrolled");
  // An enrolled but never activated secret has not been proven by an
  // authenticator, so it cannot authenticate anything.
  if (!row.enabled) throw totpStepUpRefused("totp_not_active");

  let secret: string;
  try {
    secret = decryptMfaSecret(row, input.config);
  } catch {
    throw totpStepUpRefused("totp_secret_unreadable");
  }

  const step = verifyTotp(secret, input.code, input.now.getTime(), 1);
  if (step === null) throw totpStepUpRefused("totp_code_invalid");
  if (row.lastUsedStep !== null && step <= row.lastUsedStep) {
    throw totpStepUpRefused("totp_code_replayed");
  }
  // Consume the step before the caller mutates anything. A later failure in the
  // same request therefore spends the code: that is the fail-closed direction,
  // and it never lets one code verify two decisions.
  touchUserMfaStep(input.repo, input.userId, step, input.now.toISOString());
  return step;
}
