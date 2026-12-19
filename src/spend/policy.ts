/**
 * Shared Spend Authority — policy helpers and cap validation.
 *
 * Fail-closed rule: every cap must be an explicitly supplied positive safe
 * integer. A zero, negative, missing, fractional, or non-finite cap is not
 * "unlimited"; it is invalid policy and no spend is allowed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { canonicalizeJcs, sha256Hex } from "../evidence/canonical.ts";
import {
  SPEND_CURRENCIES,
  SPEND_SCOPE_KINDS,
  SpendValidationError,
  type SpendCurrency,
  type SpendEnvelope,
  type SpendScopeKind,
} from "./types.ts";

export const MAX_SAFE_AMOUNT = Number.MAX_SAFE_INTEGER;
export const SHA256_DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
export const DAY_BUCKET_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isSpendCurrency(value: unknown): value is SpendCurrency {
  return typeof value === "string" && (SPEND_CURRENCIES as readonly string[]).includes(value);
}

export function isScopeKind(value: unknown): value is SpendScopeKind {
  return typeof value === "string" && (SPEND_SCOPE_KINDS as readonly string[]).includes(value);
}

/** Safe integer addition; returns null when the sum would leave safe range. */
export function safeAdd(a: number, b: number): number | null {
  if (!isNonNegativeSafeInt(a) || !isNonNegativeSafeInt(b)) return null;
  if (a > MAX_SAFE_AMOUNT - b) return null;
  return a + b;
}

export function utcDayBucket(at: Date | string): string {
  const date = typeof at === "string" ? new Date(at) : at;
  if (!Number.isFinite(date.getTime())) {
    throw new SpendValidationError("INVALID_TIME", "timestamp is not a valid date");
  }
  return date.toISOString().slice(0, 10);
}

export function normalizeAllowlist(value: unknown): string[] | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) {
    throw new SpendValidationError("INVALID_PAYEE_ALLOWLIST", "payeeAllowlist must be an array of strings");
  }
  const normalized: string[] = [];
  for (const entry of value) {
    if (!isNonEmptyString(entry)) {
      throw new SpendValidationError("INVALID_PAYEE_ALLOWLIST", "payeeAllowlist entries must be non-empty strings");
    }
    const trimmed = entry.trim();
    if (!normalized.includes(trimmed)) normalized.push(trimmed);
  }
  return normalized.sort();
}

export function normalizeExpiresAt(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (!isNonEmptyString(value)) {
    throw new SpendValidationError("INVALID_EXPIRES_AT", "expiresAt must be an ISO timestamp");
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new SpendValidationError("INVALID_EXPIRES_AT", "expiresAt must be an ISO timestamp");
  }
  return new Date(ms).toISOString();
}

export function validateCap(name: string, value: unknown): number {
  if (!isPositiveSafeInt(value)) {
    throw new SpendValidationError(
      "INVALID_CAP",
      `${name} must be an explicitly supplied positive safe integer (zero/missing caps fail closed)`,
    );
  }
  return value;
}

export interface PolicyFields {
  workspaceId: string;
  scope: { kind: SpendScopeKind; id: string };
  currency: SpendCurrency;
  perTxCap: number;
  dayCap: number;
  lifetimeCap: number;
  cumulativeCap: number;
  payeeAllowlist: string[] | null;
  expiresAt: string | null;
}

export function computePolicyVersionHash(fields: PolicyFields): string {
  const canonical = canonicalizeJcs({
    v: 1,
    workspaceId: fields.workspaceId,
    scopeKind: fields.scope.kind,
    scopeId: fields.scope.id,
    currency: fields.currency,
    perTxCap: fields.perTxCap,
    dayCap: fields.dayCap,
    lifetimeCap: fields.lifetimeCap,
    cumulativeCap: fields.cumulativeCap,
    payeeAllowlist: fields.payeeAllowlist,
    expiresAt: fields.expiresAt,
  });
  return `sha256:${sha256Hex(canonical)}`;
}

export function envelopePolicyFields(envelope: SpendEnvelope): PolicyFields {
  return {
    workspaceId: envelope.workspaceId,
    scope: envelope.scope,
    currency: envelope.currency,
    perTxCap: envelope.perTxCap,
    dayCap: envelope.dayCap,
    lifetimeCap: envelope.lifetimeCap,
    cumulativeCap: envelope.cumulativeCap,
    payeeAllowlist: envelope.payeeAllowlist,
    expiresAt: envelope.expiresAt,
  };
}

/**
 * Stored-policy sanity check used at authorization time. Returns a reason
 * string when the stored envelope is invalid or tampered, else null.
 */
export function storedPolicyError(envelope: SpendEnvelope): string | null {
  if (!isNonEmptyString(envelope.workspaceId)) return "workspaceId missing";
  if (!isScopeKind(envelope.scope?.kind) || !isNonEmptyString(envelope.scope?.id)) return "scope invalid";
  if (!isSpendCurrency(envelope.currency)) return "currency invalid";
  for (const [name, cap] of [
    ["perTxCap", envelope.perTxCap],
    ["dayCap", envelope.dayCap],
    ["lifetimeCap", envelope.lifetimeCap],
    ["cumulativeCap", envelope.cumulativeCap],
  ] as const) {
    if (!isPositiveSafeInt(cap)) return `${name} missing or non-positive`;
  }
  if (!isNonEmptyString(envelope.policyVersionHash)) return "policyVersionHash missing";
  let expected: string;
  try {
    expected = computePolicyVersionHash(envelopePolicyFields(envelope));
  } catch {
    return "policy cannot be canonicalized";
  }
  if (expected !== envelope.policyVersionHash) return "policyVersionHash mismatch";
  return null;
}

/** Reserve key = sha256(actionDigest || idempotencyKey), prefixed for clarity. */
export function computeReserveKey(actionDigest: string, idempotencyKey: string): string {
  return `sha256:${sha256Hex(`${actionDigest}${idempotencyKey}`)}`;
}

export function validateActionDigest(value: unknown): value is string {
  return typeof value === "string" && SHA256_DIGEST_RE.test(value);
}
