/**
 * CLI input normalization for scan → Guard rule proposals.
 *
 * `dirgha scan propose` accepts the finding sources the proposal library
 * already understands, without asking the caller to reshape them:
 *
 * - an Arniko local-scan report (`dirgha scan --json`, `results[].findings[]`)
 *   including `dirgha-builtin-secrets` findings;
 * - a `{ findings: [...] }` envelope or a bare array of scanner findings;
 * - one or more AppSec receipts (`dirgha.appsec.receipt/1`);
 * - an already-normalized `dirgha.scan.finding.v1` record.
 *
 * Parsing is pure: it never reads the filesystem and never touches a
 * permissions file. Every unreadable item becomes a named error instead of
 * being dropped silently, so a partially-understood input cannot look clean.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { APPSEC_RECEIPT_SCHEMA, type AppSecReceipt } from "../appsec/report.js";
import {
  NORMALIZED_FINDING_SCHEMA,
  fromAppSecReceipt,
  fromBuiltinSecretFinding,
  fromArnikoFinding,
  type NormalizedFindingSeverity,
  type NormalizedFindingState,
  type NormalizedScanFinding,
} from "./findings-to-rule.js";
import type { BuiltinSecretFinding } from "./builtin-secret-scanner.js";
import type { ArnikoFinding } from "../modules/arniko/local-scan.js";

export interface ScanInputError {
  index: number;
  reason: string;
}

export interface CollectedScanFindings {
  findings: NormalizedScanFinding[];
  errors: ScanInputError[];
}

const SEVERITIES: readonly NormalizedFindingSeverity[] = [
  "note",
  "warning",
  "error",
  "critical",
];

const STATES: readonly NormalizedFindingState[] = [
  "exploitable",
  "reachable",
  "present",
  "unreachable",
  "not_applicable",
  "unknown",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAppSecReceipt(value: unknown): value is AppSecReceipt {
  return (
    isRecord(value) &&
    (value.schema === APPSEC_RECEIPT_SCHEMA ||
      (typeof value.probe === "string" &&
        typeof value.target === "string" &&
        value.verdict === "finding" &&
        typeof value.findingId === "string"))
  );
}

function isNormalizedFinding(value: unknown): value is NormalizedScanFinding {
  return (
    isRecord(value) &&
    (value.schema === NORMALIZED_FINDING_SCHEMA ||
      (typeof value.scanner === "string" &&
        typeof value.ruleId === "string" &&
        typeof value.severity === "string" &&
        SEVERITIES.includes(value.severity as NormalizedFindingSeverity)))
  );
}

function adaptScannerFinding(raw: Record<string, unknown>): NormalizedScanFinding {
  const scanner = String(raw.scanner);
  const ruleId = String(raw.ruleId);
  const message =
    typeof raw.message === "string" && raw.message.trim().length > 0
      ? raw.message
      : `${scanner}/${ruleId} finding`;

  if (scanner === "dirgha-builtin-secrets") {
    const adapted = fromBuiltinSecretFinding({
      scanner,
      ruleId,
      message,
      severity: raw.severity === "error" ? "error" : "warning",
      ...(typeof raw.file === "string" ? { file: raw.file } : {}),
      line: typeof raw.line === "number" ? raw.line : 0,
      redactedMatch: typeof raw.redactedMatch === "string" ? raw.redactedMatch : "",
    } as BuiltinSecretFinding);
    return adapted;
  }

  const severity = SEVERITIES.includes(raw.severity as NormalizedFindingSeverity)
    ? (raw.severity as NormalizedFindingSeverity)
    : null;
  if (!severity) {
    throw new Error(
      `finding.severity must be one of ${SEVERITIES.join("|")}`,
    );
  }
  const adapted = fromArnikoFinding({
    scanner,
    ruleId,
    message,
    severity,
    ...(typeof raw.file === "string" ? { file: raw.file } : {}),
    ...(typeof raw.line === "number" ? { line: raw.line } : {}),
  } as ArnikoFinding);
  // `fromArnikoFinding` reports `present`; keep an explicit scanner state and
  // a non-file target (origin/URL) when the caller supplied one.
  const state = STATES.includes(raw.state as NormalizedFindingState)
    ? (raw.state as NormalizedFindingState)
    : adapted.state;
  return {
    ...adapted,
    ...(typeof raw.target === "string" ? { target: raw.target } : {}),
    ...(typeof raw.fingerprint === "string" ? { fingerprint: raw.fingerprint } : {}),
    state,
  };
}

function adaptOne(value: unknown): NormalizedScanFinding {
  if (isAppSecReceipt(value)) return fromAppSecReceipt(value);
  if (isRecord(value) && value.schema === NORMALIZED_FINDING_SCHEMA) {
    return value as unknown as NormalizedScanFinding;
  }
  if (isNormalizedFinding(value)) {
    const record = value as unknown as Record<string, unknown>;
    if (
      record.schema === NORMALIZED_FINDING_SCHEMA ||
      (typeof record.message === "string" &&
        (typeof record.file === "string" || typeof record.target === "string"))
    ) {
      return value as NormalizedScanFinding;
    }
    // A normalized-shaped record may still omit `message`; adapt it through
    // the scanner path so the result is complete and deterministic.
    return adaptScannerFinding(record);
  }
  if (isRecord(value) && typeof value.scanner === "string") {
    if (typeof value.ruleId !== "string" || value.ruleId.trim().length === 0) {
      throw new Error("finding.ruleId must be a non-empty string");
    }
    return adaptScannerFinding(value);
  }
  throw new Error(
    "unrecognized item: expected an AppSec receipt, a scanner finding or a normalized finding",
  );
}

/**
 * Expand a parsed JSON value into normalized findings.
 *
 * Recognized envelopes: `{ results: [{ findings: [...] }] }` (Arniko report),
 * `{ findings: [...] }`, a bare array, a single receipt/finding, and a
 * `dirgha.scan.finding.v1` record.
 */
export function collectScanFindings(value: unknown): CollectedScanFindings {
  const findings: NormalizedScanFinding[] = [];
  const errors: ScanInputError[] = [];

  const push = (item: unknown, index: number): void => {
    try {
      findings.push(adaptOne(item));
    } catch (err) {
      errors.push({
        index,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  };

  if (Array.isArray(value)) {
    value.forEach((item, index) => push(item, index));
    return { findings, errors };
  }

  if (!isRecord(value)) {
    errors.push({
      index: 0,
      reason: "input must be a JSON object or array",
    });
    return { findings, errors };
  }

  if (isAppSecReceipt(value) || isNormalizedFinding(value) || typeof value.scanner === "string") {
    push(value, 0);
    return { findings, errors };
  }

  if (Array.isArray(value.results)) {
    let index = 0;
    for (const result of value.results) {
      if (!isRecord(result)) {
        errors.push({ index: index++, reason: "scan result must be an object" });
        continue;
      }
      const list = Array.isArray(result.findings) ? result.findings : [];
      for (const finding of list) {
        push(finding, index++);
      }
    }
    return { findings, errors };
  }

  if (Array.isArray(value.findings)) {
    value.findings.forEach((finding, index) => push(finding, index));
    return { findings, errors };
  }

  errors.push({
    index: 0,
    reason:
      "unrecognized JSON: expected a scan report (results[].findings), a findings array, AppSec receipts or a normalized finding",
  });
  return { findings, errors };
}
