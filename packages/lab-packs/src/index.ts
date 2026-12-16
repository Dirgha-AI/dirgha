/**
 * Offline Dirgha Lab protocol-pack manifests, review, and local submissions.
 *
 * A passing review establishes structural validity and optional workcell
 * compilability only. It is not scientific validation, a licence grant, a
 * safety approval, or permission to execute physical actions.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { compileProtocol } from "../../lab-compiler/src/index.js";
import {
  validateProtocol,
  type LabProtocol,
  type LabWorkcell,
} from "../../lab-contracts/src/index.js";

export const PROTOCOL_PACK_SCHEMA = "dirgha.lab.protocol-pack/1" as const;
export const PROTOCOL_PACK_REVIEW_SCHEMA = "dirgha.lab.protocol-pack-review/1" as const;
export const PROTOCOL_PACK_SUBMISSION_SCHEMA = "dirgha.lab.protocol-pack-submission/1" as const;

export interface ProtocolPackManifest {
  readonly schema: typeof PROTOCOL_PACK_SCHEMA;
  readonly pack_id: string;
  readonly version: string;
  readonly name: string;
  readonly description: string;
  readonly license: string;
  readonly authors: readonly string[];
  readonly protocols: readonly LabProtocol[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ProtocolPackReviewOptions {
  /** When supplied, every protocol is compiled against every workcell. */
  readonly workcells?: readonly LabWorkcell[];
}

export interface ProtocolPackReviewCheck {
  readonly id: string;
  readonly status: "passed" | "failed" | "skipped";
  readonly details: readonly string[];
}

export interface ProtocolPackReview {
  readonly schema: typeof PROTOCOL_PACK_REVIEW_SCHEMA;
  readonly pack: {
    readonly pack_id: string;
    readonly version: string;
  };
  readonly manifest_sha256: string;
  readonly passed: boolean;
  readonly summary: {
    readonly total: number;
    readonly passed: number;
    readonly failed: number;
    readonly skipped: number;
  };
  readonly checks: readonly ProtocolPackReviewCheck[];
}

export interface ProtocolPackSubmissionOptions extends ProtocolPackReviewOptions {}

export interface ProtocolPackSubmission {
  readonly schema: typeof PROTOCOL_PACK_SUBMISSION_SCHEMA;
  readonly manifest: ProtocolPackManifest;
  readonly manifest_sha256: string;
  readonly review: ProtocolPackReview;
  readonly status: "ready-for-review" | "rejected";
}

export type ProtocolPackLoadErrorCode = "FILE_NOT_FOUND" | "READ_FAILED" | "MALFORMED_JSON" | "INVALID_MANIFEST";

/** Typed loader failure; diagnostics never include file contents. */
export class ProtocolPackLoadError extends Error {
  readonly code: ProtocolPackLoadErrorCode;
  readonly path: string;
  readonly errors: readonly string[];

  constructor(code: ProtocolPackLoadErrorCode, path: string, errors: readonly string[] = []) {
    super(`${code}: ${path}${errors.length > 0 ? ` (${errors.join("; ")})` : ""}`);
    this.name = "ProtocolPackLoadError";
    this.code = code;
    this.path = path;
    this.errors = [...errors];
  }
}

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

/** Canonical JSON with sorted object keys, preserving array order. */
function canonicalize(value: unknown, path = "manifest", ancestors = new Set<object>()): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`${path} must contain only finite numbers`);
    return value;
  }
  if (typeof value !== "object") throw new Error(`${path} contains a non-JSON value`);
  if (ancestors.has(value)) throw new Error(`${path} must not contain cycles`);
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((entry, index) => canonicalize(entry, `${path}[${index}]`, ancestors));
    }
    const result: Record<string, JsonValue> = {};
    for (const key of Object.keys(value).sort()) {
      result[key] = canonicalize((value as Record<string, unknown>)[key], `${path}.${key}`, ancestors);
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}

function manifestHash(manifest: unknown): string {
  return createHash("sha256").update(JSON.stringify(canonicalize(manifest)), "utf8").digest("hex");
}

function safeManifestHash(manifest: unknown): string | null {
  try {
    return manifestHash(manifest);
  } catch {
    return null;
  }
}

/** Structural validation; protocol semantics are delegated to validateProtocol. */
export function validateProtocolPackManifest(raw: unknown): string[] {
  if (!isRecord(raw)) return ["manifest must be an object"];
  const errors: string[] = [];
  if (raw.schema !== PROTOCOL_PACK_SCHEMA) errors.push(`schema must be ${PROTOCOL_PACK_SCHEMA}`);
  for (const field of ["pack_id", "version", "name", "description", "license"] as const) {
    if (!isNonEmptyString(raw[field])) errors.push(`${field} must be a non-empty string`);
  }
  if (!Array.isArray(raw.authors) || raw.authors.length === 0 || !raw.authors.every(isNonEmptyString)) {
    errors.push("authors must be a non-empty array of non-empty strings");
  }
  if (!Array.isArray(raw.protocols) || raw.protocols.length === 0) {
    errors.push("protocols must be a non-empty array");
  } else {
    const identities = new Set<string>();
    raw.protocols.forEach((protocol, index) => {
      validateProtocol(protocol).forEach((error) => errors.push(`protocols[${index}]: ${error}`));
      if (isRecord(protocol) && isNonEmptyString(protocol.protocol_id) && isNonEmptyString(protocol.version)) {
        const identity = JSON.stringify([protocol.protocol_id, protocol.version]);
        if (identities.has(identity)) errors.push(`protocols[${index}]: duplicate protocol_id + version ${protocol.protocol_id}@${protocol.version}`);
        else identities.add(identity);
      }
    });
  }
  if (raw.metadata !== undefined && !isRecord(raw.metadata)) errors.push("metadata must be an object");
  return errors;
}

/** Load and validate a UTF-8 JSON protocol pack from the local filesystem. */
export function loadProtocolPack(path: string): ProtocolPackManifest {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const code = isRecord(error) && error.code === "ENOENT" ? "FILE_NOT_FOUND" : "READ_FAILED";
    throw new ProtocolPackLoadError(code, path);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ProtocolPackLoadError("MALFORMED_JSON", path, [error instanceof Error ? error.message : String(error)]);
  }
  const errors = validateProtocolPackManifest(raw);
  if (errors.length > 0) throw new ProtocolPackLoadError("INVALID_MANIFEST", path, errors);
  return raw as ProtocolPackManifest;
}

function finalizeReview(
  manifest: unknown,
  checks: ProtocolPackReviewCheck[],
): ProtocolPackReview {
  const summary = {
    total: checks.length,
    passed: checks.filter((check) => check.status === "passed").length,
    failed: checks.filter((check) => check.status === "failed").length,
    skipped: checks.filter((check) => check.status === "skipped").length,
  };
  const identity = isRecord(manifest) ? manifest : {};
  return {
    schema: PROTOCOL_PACK_REVIEW_SCHEMA,
    pack: {
      pack_id: isNonEmptyString(identity.pack_id) ? identity.pack_id : "",
      version: isNonEmptyString(identity.version) ? identity.version : "",
    },
    manifest_sha256: safeManifestHash(manifest) ?? createHash("sha256").update('{"error":"non-canonical-manifest"}', "utf8").digest("hex"),
    passed: summary.failed === 0,
    summary,
    checks,
  };
}

/**
 * Deterministically review a manifest and optionally compile every protocol
 * against every supplied workcell. This function performs no I/O or execution.
 */
export function reviewProtocolPack(
  manifest: ProtocolPackManifest,
  options: ProtocolPackReviewOptions = {},
): ProtocolPackReview {
  const checks: ProtocolPackReviewCheck[] = [];
  const errors = validateProtocolPackManifest(manifest);
  const contentError = safeManifestHash(manifest) === null ? "manifest must contain only canonical JSON values" : null;
  checks.push({
    id: "manifest.structure",
    status: errors.length === 0 && contentError === null ? "passed" : "failed",
    details: [...errors, ...(contentError === null ? [] : [contentError])],
  });

  const protocols = isRecord(manifest) && Array.isArray(manifest.protocols) ? manifest.protocols : [];
  if (protocols.length === 0) {
    checks.push({ id: "manifest.protocols", status: "failed", details: ["protocols must be a non-empty array"] });
  }
  protocols.forEach((protocol, protocolIndex) => {
    const protocolErrors = validateProtocol(protocol);
    checks.push({
      id: `protocol.${protocolIndex}.contract`,
      status: protocolErrors.length === 0 ? "passed" : "failed",
      details: protocolErrors.map((error) => `protocols[${protocolIndex}]: ${error}`),
    });
  });

  if (options.workcells === undefined) {
    checks.push({ id: "workcells.compile", status: "skipped", details: ["no workcells supplied; compilation was not attempted"] });
  } else {
    const workcells = options.workcells;
    if (workcells.length === 0) {
      checks.push({ id: "workcells.compile", status: "skipped", details: ["workcells array is empty; compilation was not attempted"] });
    } else {
      protocols.forEach((protocol, protocolIndex) => {
        workcells.forEach((workcell, workcellIndex) => {
          const result = compileProtocol(protocol as LabProtocol, workcell);
          checks.push({
            id: `compile.${protocolIndex}.${workcellIndex}`,
            status: result.ok ? "passed" : "failed",
            details: result.ok
              ? [`${result.protocol?.actions.length ?? 0} action(s) compiled`]
              : [...result.errors],
          });
        });
      });
    }
  }
  return finalizeReview(manifest, checks);
}

/** Create a deterministic local bundle. This never submits or contacts a service. */
export function createProtocolPackSubmission(
  manifest: ProtocolPackManifest,
  options: ProtocolPackSubmissionOptions = {},
): ProtocolPackSubmission {
  const review = reviewProtocolPack(manifest, options);
  return {
    schema: PROTOCOL_PACK_SUBMISSION_SCHEMA,
    manifest,
    manifest_sha256: review.manifest_sha256,
    review,
    status: review.passed ? "ready-for-review" : "rejected",
  };
}

function validateSummary(raw: unknown, checks: readonly unknown[]): string[] {
  if (!isRecord(raw)) return ["summary must be an object"];
  const errors: string[] = [];
  for (const field of ["total", "passed", "failed", "skipped"] as const) {
    if (typeof raw[field] !== "number" || !Number.isInteger(raw[field]) || raw[field] < 0) {
      errors.push(`summary.${field} must be a non-negative integer`);
    }
  }
  if (errors.length > 0) return errors;
  const count = (status: string): number => checks.filter((check) => isRecord(check) && check.status === status).length;
  if (raw.total !== checks.length) errors.push("summary.total must match checks length");
  if (raw.passed !== count("passed")) errors.push("summary.passed must match check statuses");
  if (raw.failed !== count("failed")) errors.push("summary.failed must match check statuses");
  if (raw.skipped !== count("skipped")) errors.push("summary.skipped must match check statuses");
  return errors;
}

/** Validate report shape, stable check identity, and internal count consistency. */
export function validateProtocolPackReview(raw: unknown): string[] {
  if (!isRecord(raw)) return ["review must be an object"];
  const errors: string[] = [];
  if (raw.schema !== PROTOCOL_PACK_REVIEW_SCHEMA) errors.push(`schema must be ${PROTOCOL_PACK_REVIEW_SCHEMA}`);
  if (!isRecord(raw.pack)) errors.push("pack must be an object");
  else {
    if (!isNonEmptyString(raw.pack.pack_id)) errors.push("pack.pack_id must be a non-empty string");
    if (!isNonEmptyString(raw.pack.version)) errors.push("pack.version must be a non-empty string");
  }
  if (!isSha256(raw.manifest_sha256)) errors.push("manifest_sha256 must be lowercase sha256 hex");
  if (typeof raw.passed !== "boolean") errors.push("passed must be a boolean");
  if (!Array.isArray(raw.checks)) {
    errors.push("checks must be an array");
  } else {
    const ids = new Set<string>();
    raw.checks.forEach((check, index) => {
      if (!isRecord(check)) {
        errors.push(`checks[${index}] must be an object`);
        return;
      }
      if (!isNonEmptyString(check.id)) errors.push(`checks[${index}].id must be a non-empty string`);
      else if (ids.has(check.id)) errors.push(`checks[${index}].id must be unique`);
      else ids.add(check.id);
      if (!["passed", "failed", "skipped"].includes(String(check.status))) errors.push(`checks[${index}].status is unknown`);
      if (!Array.isArray(check.details) || !check.details.every(isNonEmptyString)) errors.push(`checks[${index}].details must be an array of non-empty strings`);
    });
    errors.push(...validateSummary(raw.summary, raw.checks));
    if (typeof raw.passed === "boolean" && raw.passed !== raw.checks.every((check) => isRecord(check) && check.status !== "failed")) {
      errors.push("passed must match check statuses");
    }
  }
  return errors;
}

/** Validate a local submission bundle and its manifest/hash/review consistency. */
export function validateProtocolPackSubmission(raw: unknown): string[] {
  if (!isRecord(raw)) return ["submission must be an object"];
  const errors: string[] = [];
  if (raw.schema !== PROTOCOL_PACK_SUBMISSION_SCHEMA) errors.push(`schema must be ${PROTOCOL_PACK_SUBMISSION_SCHEMA}`);
  if (!isRecord(raw.manifest)) errors.push("manifest must be an object");
  if (!isSha256(raw.manifest_sha256)) errors.push("manifest_sha256 must be lowercase sha256 hex");
  if (!["ready-for-review", "rejected"].includes(String(raw.status))) errors.push("status is unknown");
  errors.push(...validateProtocolPackReview(raw.review).map((error) => `review.${error}`));
  if (!isRecord(raw.review)) return errors;

  const review = raw.review;
  if (raw.manifest_sha256 !== review.manifest_sha256) errors.push("manifest_sha256 must match review.manifest_sha256");
  if (isRecord(raw.manifest) && safeManifestHash(raw.manifest) !== review.manifest_sha256) {
    errors.push("manifest_sha256 must match canonical manifest JSON");
  }
  if (isRecord(raw.manifest) && isRecord(review.pack)) {
    if (raw.manifest.pack_id !== review.pack.pack_id) errors.push("manifest.pack_id must match review.pack.pack_id");
    if (raw.manifest.version !== review.pack.version) errors.push("manifest.version must match review.pack.version");
  }
  if (raw.status === "ready-for-review") {
    if (validateProtocolPackManifest(raw.manifest).length > 0) errors.push("ready-for-review submissions require a valid manifest");
    if (review.passed !== true) errors.push("ready-for-review submissions require a passing review");
  } else if (raw.status === "rejected" && review.passed !== false) {
    errors.push("rejected submissions require a failing review");
  }
  return errors;
}
