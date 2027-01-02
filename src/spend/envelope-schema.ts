/**
 * Spend envelope policy contract — validator for dirgha.spend-envelope/v1.
 *
 * The JSON schema in spend-envelope.schema.json is the canonical contract for
 * the spend-envelope fields shared with the Abundance money rail. This module
 * is the dependency-free validator the tests (and callers that already hold a
 * plain object) use; keep it in lock-step with the schema.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { SPEND_CURRENCIES } from "./types.ts";

export const SPEND_ENVELOPE_SCHEMA_ID = "dirgha.spend-envelope/v1" as const;
export const SPEND_ENVELOPE_SCHEMA_FILE = "src/spend/spend-envelope.schema.json" as const;

const REQUIRED_FIELDS = [
  "workspaceId",
  "scope",
  "currency",
  "perTxCap",
  "dayCap",
  "lifetimeCap",
  "cumulativeCap",
  "payeeAllowlist",
  "expiresAt",
] as const;

const CAP_FIELDS = ["perTxCap", "dayCap", "lifetimeCap", "cumulativeCap"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositiveSafeInt(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

const RFC3339_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-](\d{2}):(\d{2}))$/;

/** Strict RFC 3339 date-time (4-digit year, real calendar date, explicit offset). */
export function isRfc3339DateTime(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = RFC3339_DATE_TIME.exec(value);
  if (!match) return false;
  const [, year, month, day, hour, minute, second, , offHour, offMinute] = match;
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  if (m < 1 || m > 12) return false;
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  if (d < 1 || d > daysInMonth) return false;
  if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) return false;
  if (offHour !== undefined && (Number(offHour) > 23 || Number(offMinute) > 59)) return false;
  return Number.isFinite(Date.parse(value));
}

function isEvmToken(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !("chainId" in value) || !("token" in value)) return false;
  const chainId = value.chainId;
  const token = value.token;
  return (
    typeof chainId === "number" &&
    Number.isSafeInteger(chainId) &&
    chainId >= 1 &&
    typeof token === "string" &&
    /^0x[0-9a-fA-F]{40}$/.test(token)
  );
}

/** Violations of dirgha.spend-envelope/v1; an empty array means valid. */
export function spendEnvelopeViolations(value: unknown): string[] {
  if (!isRecord(value)) return ["envelope must be an object"];
  const violations: string[] = [];
  for (const field of REQUIRED_FIELDS) {
    if (!(field in value)) violations.push(`${field} is required`);
  }
  if ("workspaceId" in value && (typeof value.workspaceId !== "string" || value.workspaceId.length === 0)) {
    violations.push("workspaceId must be a non-empty string");
  }
  if ("scope" in value) {
    const scope = value.scope;
    if (!isRecord(scope) || typeof scope.kind !== "string" || scope.kind.length === 0 || typeof scope.id !== "string" || scope.id.length === 0) {
      violations.push("scope must be {kind, id} with non-empty strings");
    }
  }
  if ("currency" in value) {
    const currency = value.currency;
    const ledgerCurrency = typeof currency === "string" && (SPEND_CURRENCIES as readonly string[]).includes(currency);
    if (!ledgerCurrency && !isEvmToken(currency)) {
      violations.push("currency must be one of usd_cents|micro_usdc|sats or {chainId, token}");
    }
  }
  for (const field of CAP_FIELDS) {
    if (field in value && !isPositiveSafeInt(value[field])) {
      violations.push(`${field} must be a positive safe integer`);
    }
  }
  if ("payeeAllowlist" in value) {
    const allowlist = value.payeeAllowlist;
    const ok =
      allowlist === null ||
      (Array.isArray(allowlist) && allowlist.every((entry) => typeof entry === "string" && entry.length > 0));
    if (!ok) violations.push("payeeAllowlist must be null or an array of non-empty strings");
  }
  if ("expiresAt" in value && value.expiresAt !== null && !isRfc3339DateTime(value.expiresAt)) {
    violations.push("expiresAt must be null or an ISO date-time string");
  }
  if ("policyVersionHash" in value && value.policyVersionHash !== undefined) {
    if (typeof value.policyVersionHash !== "string" || !/^sha256:[a-f0-9]{64}$/.test(value.policyVersionHash)) {
      violations.push("policyVersionHash must be sha256:<64 hex>");
    }
  }
  return violations;
}
