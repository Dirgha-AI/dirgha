/**
 * Trace-Safety G3 — deployed-instance receipt, rollback/kill (safe-stop)
 * receipt and signed externally anchored chain head.
 *
 * - `evidence.deployment/1` binds the exact release digest to the customer
 *   environment, configuration digest, instance id and endpoint identifiers,
 *   plus the observed deployment result (SUCCEEDED, FAILED or PENDING).
 * - `evidence.rollback/1` records an observed rollback or safe-stop result
 *   linked to the same release (and optionally to the deployment receipt it
 *   responds to). The predicate `observed && succeeded` is true only for an
 *   observed SUCCEEDED result.
 * - `evidence.anchor/1` is a separately supplied, signed statement of the
 *   chain checkpoint head (count, head/chain digests, checkpoint digest) and
 *   release digest, detached from the mutable dossier package. It lets a
 *   verifier detect a ledger and checkpoint that were truncated and re-signed
 *   together, and it carries an explicit time source whose `trusted` flag is
 *   never promoted to trusted time by this offline verifier.
 *
 * Every envelope is Ed25519-signed over the RFC 8785 canonical JSON of every
 * member except `signature`, and verified offline against an out-of-band
 * `evidence.trust-store/1` trust store with key validity at the caller's
 * verification time. `legal_conformance` is always `NOT_ASSESSED` and
 * `trustedTime` is always `false`: a valid signature proves integrity and key
 * possession, not legal conformance, factual truth, authorized authority or
 * independently trusted time.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { KeyObject } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { parseTimestampMicros } from "../receipts/trust-store.js";
import { canonicalizeJcs, sha256Hex } from "./canonical.js";
import {
  checkpointChainDigest,
  checkpointHeadDigest,
  verifyEvidenceCheckpoint,
  type EvidenceCheckpoint,
} from "./checkpoint.js";
import {
  LEGAL_CONFORMANCE,
  ReleaseInputError,
  checkDigest,
  checkEnum,
  checkFields,
  checkObject,
  checkOptionalString,
  checkString,
  checkStringArray,
  checkTimestamp,
  isRecord,
  parseReleaseTrustStore,
  releaseKeyValidityError,
  type ReleaseSignature,
  type ReleaseTrustKey,
  type ReleaseTrustStore,
} from "./release-dossier.js";
import {
  CheckCollector,
  decodeBase64UrlSignature,
  resolveVerificationNow,
  signEd25519Payload,
  timestampMs,
  verifyEd25519Payload,
  type EvidenceCheck,
} from "./verify-common.js";

export const DEPLOYMENT_RECEIPT_SCHEMA = "evidence.deployment/1" as const;
export const ROLLBACK_RECEIPT_SCHEMA = "evidence.rollback/1" as const;
export const EVIDENCE_ANCHOR_SCHEMA = "evidence.anchor/1" as const;
export const DEPLOYMENT_VERIFICATION_SCHEMA = "evidence.deployment-verification/1" as const;
export const ROLLBACK_VERIFICATION_SCHEMA = "evidence.rollback-verification/1" as const;
export const ANCHOR_VERIFICATION_SCHEMA = "evidence.anchor-verification/1" as const;

export const DEPLOYMENT_RESULT_STATUSES = ["SUCCEEDED", "FAILED", "PENDING"] as const;
export type DeploymentResultStatus = (typeof DEPLOYMENT_RESULT_STATUSES)[number];

export const ROLLBACK_ACTIONS = ["rollback", "safe-stop"] as const;
export type RollbackAction = (typeof ROLLBACK_ACTIONS)[number];

export const ROLLBACK_RESULT_STATUSES = ["SUCCEEDED", "FAILED", "PENDING"] as const;
export type RollbackResultStatus = (typeof ROLLBACK_RESULT_STATUSES)[number];

export const ANCHOR_TIME_SOURCE_KINDS = [
  "local-clock",
  "external-log",
  "rfc3161",
  "eidas-qualified",
] as const;
export type AnchorTimeSourceKind = (typeof ANCHOR_TIME_SOURCE_KINDS)[number];

export interface ReleaseBinding {
  releaseId: string;
  /** `sha256:<64 lowercase hex>` of the release dossier without its signature. */
  releaseDigest: string;
}

export interface ReceiptActor {
  identity: string;
  keyId?: string;
}

export interface DeploymentInstance {
  instanceId: string;
  environment: string;
  /** `sha256:<64 lowercase hex>` of the deployed configuration. */
  configDigest: string;
  /** Non-empty endpoint identifiers (hostnames, URLs or service ids). */
  endpoints: string[];
  region?: string;
}

export interface ObservedResult {
  status: DeploymentResultStatus;
  /** RFC 3339 observation time; null only while status is PENDING. */
  observedAt: string | null;
  /** `sha256:<64 lowercase hex>` of the observed result payload. */
  digest: string;
  observer: ReceiptActor;
  detail?: string;
}

export interface DeploymentReceipt {
  schema: typeof DEPLOYMENT_RECEIPT_SCHEMA;
  receiptId: string;
  release: ReleaseBinding;
  instance: DeploymentInstance;
  deployer: ReceiptActor;
  startedAt: string;
  result: ObservedResult;
  signature: ReleaseSignature | null;
}

export interface DeploymentReceiptInput {
  receiptId: string;
  release: ReleaseBinding;
  instance: DeploymentInstance;
  deployer: ReceiptActor;
  startedAt: string;
  result: ObservedResult;
}

export interface RollbackInstance {
  instanceId: string;
  environment: string;
  endpoints?: string[];
}

export interface RollbackRestoredTo {
  releaseId?: string;
  releaseDigest?: string;
  version?: string;
}

export interface RollbackReceipt {
  schema: typeof ROLLBACK_RECEIPT_SCHEMA;
  receiptId: string;
  action: RollbackAction;
  release: ReleaseBinding;
  instance: RollbackInstance;
  /** Optional digest of the deployment receipt this action responds to. */
  deploymentReceiptDigest?: string;
  requestedBy: ReceiptActor;
  requestedAt: string;
  result: ObservedResult;
  /** Required for `action: "rollback"`; names what the instance was restored to. */
  restoredTo?: RollbackRestoredTo;
  signature: ReleaseSignature | null;
}

export interface RollbackReceiptInput {
  receiptId: string;
  action: RollbackAction;
  release: ReleaseBinding;
  instance: RollbackInstance;
  deploymentReceiptDigest?: string;
  requestedBy: ReceiptActor;
  requestedAt: string;
  result: ObservedResult;
  restoredTo?: RollbackRestoredTo;
}

export interface AnchorCheckpointBinding {
  count: number;
  headDigest: string;
  chainDigest: string;
  createdAt: string;
  /** `sha256:<64 hex>` over the RFC 8785 canonical JSON of the checkpoint object. */
  checkpointDigest: string;
}

export interface AnchorTimeSource {
  id: string;
  kind: AnchorTimeSourceKind;
  /**
   * True only for a real, verified trusted time source. This offline verifier
   * never promotes a claimed trusted source to trusted time; a true value or
   * a qualified kind fails closed and `trustedTime` stays false.
   */
  trusted: boolean;
}

export interface EvidenceAnchor {
  schema: typeof EVIDENCE_ANCHOR_SCHEMA;
  anchorId: string;
  /** External location or mechanism holding this anchor (e.g. customer-controlled store or external log). */
  location: string;
  release: ReleaseBinding;
  checkpoint: AnchorCheckpointBinding;
  issuedAt: string;
  timeSource: AnchorTimeSource;
  signer: ReceiptActor;
  signature: ReleaseSignature | null;
}

export interface EvidenceAnchorInput {
  anchorId: string;
  location: string;
  release: ReleaseBinding;
  checkpoint: EvidenceCheckpoint;
  issuedAt: string;
  timeSource: AnchorTimeSource;
  signer: ReceiptActor;
}

export interface G3VerifyClock {
  nowMs: number;
  maxFutureSkewMs: number;
}

/**
 * Optional historical key-validity resolver for G3 envelopes. When supplied,
 * the signing key is checked at the envelope's signing time (`startedAt` for
 * deployment receipts, `requestedAt` for rollback receipts, `issuedAt` for
 * anchors and `createdAt` for the anchor checkpoint) instead of the
 * verification clock. Return `null` when valid or a reason string when not.
 */
export type G3KeyValidityAt = (key: ReleaseTrustKey, signedAt: string) => string | null;

export interface DeploymentCheckOptions {
  expectedReleaseDigest: string;
  expectedReleaseId?: string;
  expectedInstanceId?: string;
  expectedEnvironment?: string;
  expectedConfigDigest?: string;
  keyValidityAt?: G3KeyValidityAt;
}

export interface DeploymentCheckOutcome {
  verified: boolean;
  observed: boolean;
  deployed: boolean;
}

export interface RollbackCheckOptions {
  expectedReleaseDigest: string;
  expectedReleaseId?: string;
  expectedInstanceId?: string;
  expectedEnvironment?: string;
  expectedDeploymentReceiptDigest?: string;
  keyValidityAt?: G3KeyValidityAt;
}

export interface RollbackCheckOutcome {
  verified: boolean;
  observed: boolean;
  succeeded: boolean;
}

export interface AnchorCheckOptions {
  expectedReleaseDigest: string;
  expectedReleaseId?: string;
  /** Parsed dossier chain checkpoint object, or null when unavailable. */
  checkpoint: unknown;
  /** Parsed ledger receipts, or null/undefined when unavailable. */
  ledgerReceipts?: readonly unknown[] | null;
  maxAnchorAgeMs?: number;
  anchorPath?: string;
  dossierDir?: string;
  keyValidityAt?: G3KeyValidityAt;
}

export interface AnchorCheckOutcome {
  verified: boolean;
  truncationResistant: boolean;
}

export interface DeploymentVerifyOptions {
  trustStore: unknown;
  expectedReleaseDigest: string;
  expectedReleaseId?: string;
  expectedInstanceId?: string;
  expectedEnvironment?: string;
  expectedConfigDigest?: string;
  now?: string | Date;
  maxFutureSkewMs?: number;
  keyValidityAt?: G3KeyValidityAt;
}

export interface DeploymentVerificationReport {
  schema: typeof DEPLOYMENT_VERIFICATION_SCHEMA;
  receipt: {
    receiptId: string;
    schema: string;
    releaseId: string;
    releaseDigest: string;
    instanceId: string;
    environment: string;
    configDigest: string;
    endpoints: string[];
    status: DeploymentResultStatus;
    startedAt: string;
    observedAt: string | null;
  };
  verified: boolean;
  observed: boolean;
  deployed: boolean;
  legal_conformance: typeof LEGAL_CONFORMANCE;
  checkedAt: string;
  trustedTime: false;
  checks: EvidenceCheck[];
  errors: string[];
  warnings: string[];
  limitations: string[];
}

export interface RollbackVerifyOptions {
  trustStore: unknown;
  expectedReleaseDigest: string;
  expectedReleaseId?: string;
  expectedInstanceId?: string;
  expectedEnvironment?: string;
  expectedDeploymentReceiptDigest?: string;
  now?: string | Date;
  maxFutureSkewMs?: number;
  keyValidityAt?: G3KeyValidityAt;
}

export interface RollbackVerificationReport {
  schema: typeof ROLLBACK_VERIFICATION_SCHEMA;
  receipt: {
    receiptId: string;
    schema: string;
    action: RollbackAction;
    releaseId: string;
    releaseDigest: string;
    instanceId: string;
    environment: string;
    status: RollbackResultStatus;
    requestedAt: string;
    observedAt: string | null;
  };
  verified: boolean;
  observed: boolean;
  succeeded: boolean;
  legal_conformance: typeof LEGAL_CONFORMANCE;
  checkedAt: string;
  trustedTime: false;
  checks: EvidenceCheck[];
  errors: string[];
  warnings: string[];
  limitations: string[];
}

export interface AnchorVerifyOptions {
  trustStore: unknown;
  checkpoint: unknown;
  expectedReleaseDigest: string;
  expectedReleaseId?: string;
  ledgerReceipts?: readonly unknown[];
  now?: string | Date;
  maxFutureSkewMs?: number;
  maxAnchorAgeMs?: number;
  anchorPath?: string;
  dossierDir?: string;
  keyValidityAt?: G3KeyValidityAt;
}

export interface AnchorVerificationReport {
  schema: typeof ANCHOR_VERIFICATION_SCHEMA;
  anchor: {
    anchorId: string;
    location: string;
    issuedAt: string;
    coversCount: number;
    checkpointDigest: string;
  };
  verified: boolean;
  truncationResistant: boolean;
  legal_conformance: typeof LEGAL_CONFORMANCE;
  checkedAt: string;
  trustedTime: false;
  checks: EvidenceCheck[];
  errors: string[];
  warnings: string[];
  limitations: string[];
}

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

const DEPLOYMENT_LIMITATIONS = [
  "Offline verification checks the receipt signature, key validity at the verification time, release/instance bindings and the observed result predicate only; it does not establish legal conformance, certification, factual truth, or that the deployed control works.",
  "Verification time is caller-supplied or the local system clock; it is not independently trusted time.",
  "The receipt binds the signer's key identity; it does not prove the signer was authorized for the deployer role (authority/role lifecycle is separate).",
] as const;

const ROLLBACK_LIMITATIONS = [
  "Offline verification checks the receipt signature, key validity at the verification time, release/instance bindings and the observed rollback or safe-stop result predicate only; it does not establish legal conformance, certification, factual truth, or that the stop or rollback physically took effect.",
  "Verification time is caller-supplied or the local system clock; it is not independently trusted time.",
  "The receipt binds the signer's key identity; it does not prove the signer was authorized to request or observe the rollback or safe-stop (authority/role lifecycle is separate).",
] as const;

const ANCHOR_LIMITATIONS = [
  "Offline verification checks the anchor signature, key validity, release and checkpoint binding, truncation against the anchored count and freshness only; it does not establish legal conformance, certification or that the external location is immutable.",
  "Verification time is caller-supplied or the local system clock; it is not independently trusted time. A claimed qualified time source is not verified offline and fails closed.",
  "An anchor proves the anchored head only as far as the anchor signer and the external location are trusted out of band; it does not prove the ledger is complete beyond the anchored head.",
] as const;

function checkSignature(value: unknown, locator: string): void {
  if (value === null) return;
  const signature = checkObject(value, locator);
  checkFields(signature, ["alg", "kid", "value"], [], locator);
  if (signature.alg !== "Ed25519") {
    throw new ReleaseInputError(`${locator}.alg must be Ed25519`);
  }
  checkString(signature.kid, `${locator}.kid`);
  if (typeof signature.value !== "string" || !BASE64URL_RE.test(signature.value)) {
    throw new ReleaseInputError(`${locator}.value must be base64url text`);
  }
}

function checkActor(value: unknown, locator: string): Record<string, unknown> {
  const actor = checkObject(value, locator);
  checkFields(actor, ["identity"], ["keyId"], locator);
  checkString(actor.identity, `${locator}.identity`);
  checkOptionalString(actor, "keyId", locator);
  return actor;
}

function checkReleaseBinding(value: unknown, locator: string): Record<string, unknown> {
  const release = checkObject(value, locator);
  checkFields(release, ["releaseId", "releaseDigest"], [], locator);
  checkString(release.releaseId, `${locator}.releaseId`);
  checkDigest(release.releaseDigest, `${locator}.releaseDigest`);
  return release;
}

function checkObservedAt(value: unknown, status: string, locator: string): string | null {
  if (status === "PENDING") {
    if (value !== null) {
      throw new ReleaseInputError(`${locator} must be null when result.status is PENDING`);
    }
    return null;
  }
  return checkTimestamp(value, locator);
}

function checkObservedResult(
  value: unknown,
  locator: string,
  statuses: readonly string[] = DEPLOYMENT_RESULT_STATUSES,
): Record<string, unknown> {
  const result = checkObject(value, locator);
  checkFields(result, ["status", "observedAt", "digest", "observer"], ["detail"], locator);
  const status = checkEnum(result.status, statuses, `${locator}.status`);
  checkObservedAt(result.observedAt, status, `${locator}.observedAt`);
  checkDigest(result.digest, `${locator}.digest`);
  checkActor(result.observer, `${locator}.observer`);
  checkOptionalString(result, "detail", locator);
  return result;
}

/** Validate an `evidence.deployment/1` deployed-instance receipt. Throws `ReleaseInputError`. */
export function parseDeploymentReceipt(data: unknown): DeploymentReceipt {
  const receipt = checkObject(data, "deployment receipt");
  checkFields(
    receipt,
    ["schema", "receiptId", "release", "instance", "deployer", "startedAt", "result", "signature"],
    [],
    "deployment receipt",
  );
  if (receipt.schema !== DEPLOYMENT_RECEIPT_SCHEMA) {
    throw new ReleaseInputError(`unsupported deployment receipt schema: ${String(receipt.schema)}`);
  }
  checkString(receipt.receiptId, "deployment receipt.receiptId");
  checkReleaseBinding(receipt.release, "deployment receipt.release");
  const instance = checkObject(receipt.instance, "deployment receipt.instance");
  checkFields(
    instance,
    ["instanceId", "environment", "configDigest", "endpoints"],
    ["region"],
    "deployment receipt.instance",
  );
  checkString(instance.instanceId, "deployment receipt.instance.instanceId");
  checkString(instance.environment, "deployment receipt.instance.environment");
  checkDigest(instance.configDigest, "deployment receipt.instance.configDigest");
  if (!Array.isArray(instance.endpoints) || instance.endpoints.length === 0) {
    throw new ReleaseInputError(
      "deployment receipt.instance.endpoints must be a non-empty array of endpoint identifiers",
    );
  }
  checkStringArray(instance.endpoints, "deployment receipt.instance.endpoints");
  checkOptionalString(instance, "region", "deployment receipt.instance");
  checkActor(receipt.deployer, "deployment receipt.deployer");
  checkTimestamp(receipt.startedAt, "deployment receipt.startedAt");
  checkObservedResult(receipt.result, "deployment receipt.result");
  checkSignature(receipt.signature, "deployment receipt.signature");
  return receipt as unknown as DeploymentReceipt;
}

/** Validate an `evidence.rollback/1` rollback or safe-stop receipt. Throws `ReleaseInputError`. */
export function parseRollbackReceipt(data: unknown): RollbackReceipt {
  const receipt = checkObject(data, "rollback receipt");
  checkFields(
    receipt,
    [
      "schema",
      "receiptId",
      "action",
      "release",
      "instance",
      "requestedBy",
      "requestedAt",
      "result",
      "signature",
    ],
    ["deploymentReceiptDigest", "restoredTo"],
    "rollback receipt",
  );
  if (receipt.schema !== ROLLBACK_RECEIPT_SCHEMA) {
    throw new ReleaseInputError(`unsupported rollback receipt schema: ${String(receipt.schema)}`);
  }
  checkString(receipt.receiptId, "rollback receipt.receiptId");
  const action = checkEnum(receipt.action, ROLLBACK_ACTIONS, "rollback receipt.action");
  checkReleaseBinding(receipt.release, "rollback receipt.release");
  const instance = checkObject(receipt.instance, "rollback receipt.instance");
  checkFields(instance, ["instanceId", "environment"], ["endpoints"], "rollback receipt.instance");
  checkString(instance.instanceId, "rollback receipt.instance.instanceId");
  checkString(instance.environment, "rollback receipt.instance.environment");
  if ("endpoints" in instance) {
    if (!Array.isArray(instance.endpoints) || instance.endpoints.length === 0) {
      throw new ReleaseInputError(
        "rollback receipt.instance.endpoints must be a non-empty array of endpoint identifiers",
      );
    }
    checkStringArray(instance.endpoints, "rollback receipt.instance.endpoints");
  }
  if ("deploymentReceiptDigest" in receipt) {
    checkDigest(receipt.deploymentReceiptDigest, "rollback receipt.deploymentReceiptDigest");
  }
  checkActor(receipt.requestedBy, "rollback receipt.requestedBy");
  checkTimestamp(receipt.requestedAt, "rollback receipt.requestedAt");
  checkObservedResult(receipt.result, "rollback receipt.result", ROLLBACK_RESULT_STATUSES);
  if (action === "rollback") {
    if (!("restoredTo" in receipt)) {
      throw new ReleaseInputError("rollback receipt.restoredTo is required for action rollback");
    }
    const restored = checkObject(receipt.restoredTo, "rollback receipt.restoredTo");
    checkFields(
      restored,
      [],
      ["releaseId", "releaseDigest", "version"],
      "rollback receipt.restoredTo",
    );
    if (
      !("releaseId" in restored) &&
      !("releaseDigest" in restored) &&
      !("version" in restored)
    ) {
      throw new ReleaseInputError(
        "rollback receipt.restoredTo must name releaseId, releaseDigest or version",
      );
    }
    if ("releaseId" in restored) {
      checkString(restored.releaseId, "rollback receipt.restoredTo.releaseId");
    }
    if ("releaseDigest" in restored) {
      checkDigest(restored.releaseDigest, "rollback receipt.restoredTo.releaseDigest");
    }
    if ("version" in restored) {
      checkString(restored.version, "rollback receipt.restoredTo.version");
    }
  } else if ("restoredTo" in receipt) {
    throw new ReleaseInputError("rollback receipt.restoredTo is only allowed for action rollback");
  }
  checkSignature(receipt.signature, "rollback receipt.signature");
  return receipt as unknown as RollbackReceipt;
}

/** Validate an `evidence.anchor/1` external anchor. Throws `ReleaseInputError`. */
export function parseEvidenceAnchor(data: unknown): EvidenceAnchor {
  const anchor = checkObject(data, "anchor");
  checkFields(
    anchor,
    [
      "schema",
      "anchorId",
      "location",
      "release",
      "checkpoint",
      "issuedAt",
      "timeSource",
      "signer",
      "signature",
    ],
    [],
    "anchor",
  );
  if (anchor.schema !== EVIDENCE_ANCHOR_SCHEMA) {
    throw new ReleaseInputError(`unsupported anchor schema: ${String(anchor.schema)}`);
  }
  checkString(anchor.anchorId, "anchor.anchorId");
  checkString(anchor.location, "anchor.location");
  checkReleaseBinding(anchor.release, "anchor.release");
  const checkpoint = checkObject(anchor.checkpoint, "anchor.checkpoint");
  checkFields(
    checkpoint,
    ["count", "headDigest", "chainDigest", "createdAt", "checkpointDigest"],
    [],
    "anchor.checkpoint",
  );
  if (
    typeof checkpoint.count !== "number" ||
    !Number.isSafeInteger(checkpoint.count) ||
    checkpoint.count < 0
  ) {
    throw new ReleaseInputError("anchor.checkpoint.count must be a non-negative integer");
  }
  checkDigest(checkpoint.headDigest, "anchor.checkpoint.headDigest");
  checkDigest(checkpoint.chainDigest, "anchor.checkpoint.chainDigest");
  checkTimestamp(checkpoint.createdAt, "anchor.checkpoint.createdAt");
  checkDigest(checkpoint.checkpointDigest, "anchor.checkpoint.checkpointDigest");
  checkTimestamp(anchor.issuedAt, "anchor.issuedAt");
  const timeSource = checkObject(anchor.timeSource, "anchor.timeSource");
  checkFields(timeSource, ["id", "kind", "trusted"], [], "anchor.timeSource");
  checkString(timeSource.id, "anchor.timeSource.id");
  checkEnum(timeSource.kind, ANCHOR_TIME_SOURCE_KINDS, "anchor.timeSource.kind");
  if (typeof timeSource.trusted !== "boolean") {
    throw new ReleaseInputError("anchor.timeSource.trusted must be a boolean");
  }
  checkActor(anchor.signer, "anchor.signer");
  checkSignature(anchor.signature, "anchor.signature");
  return anchor as unknown as EvidenceAnchor;
}

/** `sha256:<hex>` over the RFC 8785 canonical JSON of a checkpoint object. */
export function evidenceCheckpointDigest(checkpoint: unknown): string {
  return `sha256:${sha256Hex(canonicalizeJcs(checkpoint))}`;
}

/** `sha256:<hex>` over the canonical deployment receipt without `signature`. */
export function deploymentReceiptDigest(
  receipt: DeploymentReceipt | Record<string, unknown>,
): string {
  const { signature: _signature, ...payload } = receipt as Record<string, unknown>;
  return `sha256:${sha256Hex(canonicalizeJcs(payload))}`;
}

/** `sha256:<hex>` over the canonical rollback receipt without `signature`. */
export function rollbackReceiptDigest(receipt: RollbackReceipt | Record<string, unknown>): string {
  const { signature: _signature, ...payload } = receipt as Record<string, unknown>;
  return `sha256:${sha256Hex(canonicalizeJcs(payload))}`;
}

/** `sha256:<hex>` over the canonical anchor without `signature`. */
export function anchorDigest(anchor: EvidenceAnchor | Record<string, unknown>): string {
  const { signature: _signature, ...payload } = anchor as Record<string, unknown>;
  return `sha256:${sha256Hex(canonicalizeJcs(payload))}`;
}

/** Build an unsigned `evidence.deployment/1` receipt. */
export function createDeploymentReceipt(input: DeploymentReceiptInput): DeploymentReceipt {
  if (!isRecord(input)) throw new ReleaseInputError("deployment receipt input must be an object");
  return parseDeploymentReceipt({
    schema: DEPLOYMENT_RECEIPT_SCHEMA,
    ...input,
    signature: null,
  });
}

/** Sign a deployment receipt over its canonical payload (everything except `signature`). */
export function signDeploymentReceipt(
  receipt: DeploymentReceipt,
  privateKey: string | KeyObject,
  keyId: string,
): DeploymentReceipt {
  const parsed = parseDeploymentReceipt(receipt);
  const { signature: _signature, ...payload } = parsed;
  return { ...parsed, signature: signEd25519Payload(payload, privateKey, keyId) };
}

/** Build an unsigned `evidence.rollback/1` receipt. */
export function createRollbackReceipt(input: RollbackReceiptInput): RollbackReceipt {
  if (!isRecord(input)) throw new ReleaseInputError("rollback receipt input must be an object");
  return parseRollbackReceipt({
    schema: ROLLBACK_RECEIPT_SCHEMA,
    ...input,
    signature: null,
  });
}

/** Sign a rollback/safe-stop receipt over its canonical payload (everything except `signature`). */
export function signRollbackReceipt(
  receipt: RollbackReceipt,
  privateKey: string | KeyObject,
  keyId: string,
): RollbackReceipt {
  const parsed = parseRollbackReceipt(receipt);
  const { signature: _signature, ...payload } = parsed;
  return { ...parsed, signature: signEd25519Payload(payload, privateKey, keyId) };
}

/** Build an unsigned `evidence.anchor/1` from a signed checkpoint object. */
export function createEvidenceAnchor(input: EvidenceAnchorInput): EvidenceAnchor {
  if (!isRecord(input)) throw new ReleaseInputError("anchor input must be an object");
  const checkpoint = input.checkpoint as unknown;
  if (!isRecord(checkpoint)) {
    throw new ReleaseInputError("anchor input.checkpoint must be an object");
  }
  return parseEvidenceAnchor({
    schema: EVIDENCE_ANCHOR_SCHEMA,
    anchorId: input.anchorId,
    location: input.location,
    release: input.release,
    checkpoint: {
      count: checkpoint.count,
      headDigest: checkpoint.headDigest,
      chainDigest: checkpoint.chainDigest,
      createdAt: checkpoint.createdAt,
      checkpointDigest: evidenceCheckpointDigest(checkpoint),
    },
    issuedAt: input.issuedAt,
    timeSource: input.timeSource,
    signer: input.signer,
    signature: null,
  });
}

/** Sign an anchor over its canonical payload (everything except `signature`). */
export function signEvidenceAnchor(
  anchor: EvidenceAnchor,
  privateKey: string | KeyObject,
  keyId: string,
): EvidenceAnchor {
  const parsed = parseEvidenceAnchor(anchor);
  const { signature: _signature, ...payload } = parsed;
  return { ...parsed, signature: signEd25519Payload(payload, privateKey, keyId) };
}

/** Resolve the verification clock and future-skew allowance for G3 checks. */
export function resolveG3Clock(options: {
  now?: string | Date;
  maxFutureSkewMs?: number;
}): G3VerifyClock {
  const nowMs = resolveVerificationNow(options.now);
  const maxFutureSkewMs = options.maxFutureSkewMs ?? 120_000;
  if (!Number.isFinite(maxFutureSkewMs) || maxFutureSkewMs < 0) {
    throw new ReleaseInputError("maxFutureSkewMs must be a non-negative number");
  }
  return { nowMs, maxFutureSkewMs };
}

function prefixIntegrityFailed(checks: CheckCollector, prefix: string): boolean {
  return checks.items.some(
    (check) =>
      check.id.startsWith(prefix) && check.category === "integrity" && check.result === "FAIL",
  );
}

function checkEnvelopeSignature(
  envelope: { signature: ReleaseSignature | null },
  payload: Record<string, unknown>,
  trustStore: ReleaseTrustStore,
  clock: G3VerifyClock,
  checks: CheckCollector,
  prefix: string,
  label: string,
  signedAt: string,
  keyValidityAt?: G3KeyValidityAt,
): void {
  const signatureId = `${prefix}signature`;
  const keyId = `${prefix}key`;
  if (envelope.signature === null) {
    checks.fail(signatureId, `${label} is unsigned`);
    return;
  }
  const signature = envelope.signature;
  const key = trustStore.keys.find((entry) => entry.keyId === signature.kid);
  if (!key) {
    checks.fail(keyId, `unknown key: ${signature.kid}`);
    checks.fail(signatureId, `cannot verify signature: unknown key ${signature.kid}`);
    return;
  }
  const keyError = keyValidityAt
    ? keyValidityAt(key, signedAt)
    : releaseKeyValidityError(key, clock.nowMs * 1000);
  if (keyError) {
    checks.fail(keyId, `${keyError}: ${key.keyId}`);
  } else if (keyValidityAt) {
    checks.pass(keyId, `key ${key.keyId} is valid at signing time ${signedAt}`);
    const verificationError = releaseKeyValidityError(key, clock.nowMs * 1000);
    if (verificationError) {
      checks.warn(
        `${keyId}_at_verification`,
        `key ${key.keyId} is ${verificationError} at the verification time but was valid at signing time ${signedAt}`,
      );
    }
  } else {
    checks.pass(keyId, `key ${key.keyId} is active and valid at the verification time`);
  }
  if (decodeBase64UrlSignature(signature.value) === null) {
    checks.fail(signatureId, "signature encoding invalid");
    return;
  }
  const ok = verifyEd25519Payload(payload, signature.value, key.publicKeyPem);
  checks.add(
    signatureId,
    "integrity",
    ok,
    ok ? `Ed25519 signature verified with key ${key.keyId}` : "signature verification failed",
  );
}

function checkReleaseBindingChecks(
  release: ReleaseBinding,
  options: { expectedReleaseDigest: string; expectedReleaseId?: string },
  checks: CheckCollector,
  prefix: string,
): void {
  const digestOk = release.releaseDigest === options.expectedReleaseDigest;
  checks.add(
    `${prefix}release_digest`,
    "integrity",
    digestOk,
    digestOk
      ? `release digest ${release.releaseDigest} matches`
      : `release digest mismatch: expected ${options.expectedReleaseDigest}, got ${release.releaseDigest}`,
  );
  if (options.expectedReleaseId !== undefined) {
    const idOk = release.releaseId === options.expectedReleaseId;
    checks.add(
      `${prefix}release_id`,
      "integrity",
      idOk,
      idOk
        ? `release id ${release.releaseId} matches`
        : `release id mismatch: expected ${options.expectedReleaseId}, got ${release.releaseId}`,
    );
  }
}

function checkExpectedField(
  actual: string,
  expected: string | undefined,
  checks: CheckCollector,
  id: string,
  label: string,
): void {
  if (expected === undefined) {
    checks.pass(id, `signed ${label} ${actual}; no expected ${label} supplied to pin against`);
    return;
  }
  const ok = actual === expected;
  checks.add(
    id,
    "integrity",
    ok,
    ok
      ? `${label} ${actual} matches expected ${label}`
      : `${label} mismatch: expected ${expected}, got ${actual}`,
  );
}

function checkActorKeyIds(
  declared: ReadonlyArray<{ label: string; keyId?: string }>,
  signature: ReleaseSignature | null,
  checks: CheckCollector,
  prefix: string,
): void {
  const id = `${prefix}actor_keys`;
  if (signature === null) {
    checks.warn(id, "receipt is unsigned; declared actor keyIds were not compared with signature.kid");
    return;
  }
  const declaredIds = declared.filter(
    (entry): entry is { label: string; keyId: string } => entry.keyId !== undefined,
  );
  if (declaredIds.length === 0) {
    checks.pass(id, `no declared actor keyIds to compare with signature.kid ${signature.kid}`);
    return;
  }
  const mismatches = declaredIds.filter((entry) => entry.keyId !== signature.kid);
  if (mismatches.length === 0) {
    checks.pass(id, `declared actor keyId(s) match signature.kid ${signature.kid}`);
    return;
  }
  checks.warn(
    id,
    `declared actor keyId mismatch: ${mismatches
      .map((entry) => `${entry.label}=${entry.keyId}`)
      .join(", ")}; signature.kid=${signature.kid}`,
  );
}

/**
 * Append deployed-instance receipt checks to `checks` and return the
 * integrity/predicate outcome. `prefix` is `""` for a standalone report and
 * `"deployment."` when folded into a dossier report.
 */
export function collectDeploymentChecks(
  receipt: DeploymentReceipt,
  trustStore: ReleaseTrustStore,
  clock: G3VerifyClock,
  options: DeploymentCheckOptions,
  checks: CheckCollector,
  prefix = "",
): DeploymentCheckOutcome {
  const { signature: _signature, ...payload } = receipt;
  checkEnvelopeSignature(
    receipt,
    payload as Record<string, unknown>,
    trustStore,
    clock,
    checks,
    prefix,
    "deployment receipt",
    receipt.startedAt,
    options.keyValidityAt,
  );
  checkReleaseBindingChecks(receipt.release, options, checks, prefix);
  checkActorKeyIds(
    [
      { label: "deployer.keyId", keyId: receipt.deployer.keyId },
      { label: "result.observer.keyId", keyId: receipt.result.observer.keyId },
    ],
    receipt.signature,
    checks,
    prefix,
  );

  checkExpectedField(
    receipt.instance.instanceId,
    options.expectedInstanceId,
    checks,
    `${prefix}instance_id`,
    "instance id",
  );
  checkExpectedField(
    receipt.instance.environment,
    options.expectedEnvironment,
    checks,
    `${prefix}environment`,
    "environment",
  );
  checkExpectedField(
    receipt.instance.configDigest,
    options.expectedConfigDigest,
    checks,
    `${prefix}config_digest`,
    "config digest",
  );
  checks.pass(
    `${prefix}endpoints`,
    `${receipt.instance.endpoints.length} endpoint identifier(s) signed: ${receipt.instance.endpoints.join(", ")}`,
  );

  const startedMs = timestampMs(receipt.startedAt);
  const observedMs =
    receipt.result.observedAt === null ? null : timestampMs(receipt.result.observedAt);
  const future =
    startedMs > clock.nowMs + clock.maxFutureSkewMs ||
    (observedMs !== null && observedMs > clock.nowMs + clock.maxFutureSkewMs);
  checks.add(
    `${prefix}time_skew`,
    "integrity",
    !future,
    future
      ? "deployment timestamp is in the future of the verification clock"
      : "deployment timestamps are not in the future of the verification clock",
  );
  const orderOk = observedMs === null || observedMs >= startedMs;
  checks.add(
    `${prefix}time_order`,
    "integrity",
    orderOk,
    observedMs === null
      ? "no observedAt for PENDING result"
      : orderOk
        ? "result observedAt is at or after startedAt"
        : "result observedAt predates startedAt",
  );

  const observed = receipt.result.status !== "PENDING" && observedMs !== null && orderOk;
  checks.add(
    `${prefix}result_observed`,
    "completeness",
    observed,
    observed
      ? `deployment result ${receipt.result.status} observed at ${receipt.result.observedAt}`
      : receipt.result.status === "PENDING"
        ? "deployment result is PENDING; not observed"
        : "deployment result observation is invalid",
  );
  const succeeded = observed && receipt.result.status === "SUCCEEDED";
  checks.add(
    `${prefix}result_succeeded`,
    "completeness",
    succeeded,
    succeeded
      ? "deployment observed result is SUCCEEDED"
      : receipt.result.status === "FAILED"
        ? "deployment observed result is FAILED"
        : "deployment result is PENDING; not observed",
  );

  const verified = !prefixIntegrityFailed(checks, prefix);
  return { verified, observed, deployed: verified && succeeded };
}

/**
 * Append rollback/safe-stop receipt checks to `checks` and return the
 * integrity/predicate outcome. `prefix` is `""` for a standalone report and
 * `"rollback."` when folded into a dossier report.
 */
export function collectRollbackChecks(
  receipt: RollbackReceipt,
  trustStore: ReleaseTrustStore,
  clock: G3VerifyClock,
  options: RollbackCheckOptions,
  checks: CheckCollector,
  prefix = "",
): RollbackCheckOutcome {
  const { signature: _signature, ...payload } = receipt;
  checkEnvelopeSignature(
    receipt,
    payload as Record<string, unknown>,
    trustStore,
    clock,
    checks,
    prefix,
    "rollback receipt",
    receipt.requestedAt,
    options.keyValidityAt,
  );
  checkReleaseBindingChecks(receipt.release, options, checks, prefix);
  checkActorKeyIds(
    [
      { label: "requestedBy.keyId", keyId: receipt.requestedBy.keyId },
      { label: "result.observer.keyId", keyId: receipt.result.observer.keyId },
    ],
    receipt.signature,
    checks,
    prefix,
  );

  checkExpectedField(
    receipt.instance.instanceId,
    options.expectedInstanceId,
    checks,
    `${prefix}instance_id`,
    "instance id",
  );
  checkExpectedField(
    receipt.instance.environment,
    options.expectedEnvironment,
    checks,
    `${prefix}environment`,
    "environment",
  );

  if (receipt.deploymentReceiptDigest !== undefined) {
    if (options.expectedDeploymentReceiptDigest !== undefined) {
      const linkOk =
        receipt.deploymentReceiptDigest === options.expectedDeploymentReceiptDigest;
      checks.add(
        `${prefix}deployment_link`,
        "integrity",
        linkOk,
        linkOk
          ? `rollback receipt links deployment receipt ${receipt.deploymentReceiptDigest}`
          : `deployment receipt digest mismatch: expected ${options.expectedDeploymentReceiptDigest}, got ${receipt.deploymentReceiptDigest}`,
      );
    } else {
      checks.pass(
        `${prefix}deployment_link`,
        `rollback receipt links deployment receipt digest ${receipt.deploymentReceiptDigest}`,
      );
    }
  } else if (options.expectedDeploymentReceiptDigest !== undefined) {
    checks.warn(
      `${prefix}deployment_link`,
      "rollback receipt does not reference the supplied deployment receipt digest",
    );
  }

  const requestedMs = timestampMs(receipt.requestedAt);
  const observedMs =
    receipt.result.observedAt === null ? null : timestampMs(receipt.result.observedAt);
  const future =
    requestedMs > clock.nowMs + clock.maxFutureSkewMs ||
    (observedMs !== null && observedMs > clock.nowMs + clock.maxFutureSkewMs);
  checks.add(
    `${prefix}time_skew`,
    "integrity",
    !future,
    future
      ? "rollback timestamp is in the future of the verification clock"
      : "rollback timestamps are not in the future of the verification clock",
  );
  const orderOk = observedMs === null || observedMs >= requestedMs;
  checks.add(
    `${prefix}time_order`,
    "integrity",
    orderOk,
    observedMs === null
      ? "no observedAt for PENDING result"
      : orderOk
        ? "result observedAt is at or after requestedAt"
        : "result observedAt predates requestedAt",
  );

  const observed = receipt.result.status !== "PENDING" && observedMs !== null && orderOk;
  checks.add(
    `${prefix}result_observed`,
    "completeness",
    observed,
    observed
      ? `${receipt.action} result ${receipt.result.status} observed at ${receipt.result.observedAt}`
      : receipt.result.status === "PENDING"
        ? `${receipt.action} result is PENDING; not observed`
        : `${receipt.action} result observation is invalid`,
  );
  const succeeded = observed && receipt.result.status === "SUCCEEDED";
  checks.add(
    `${prefix}result_succeeded`,
    "completeness",
    succeeded,
    succeeded
      ? `${receipt.action} observed result is SUCCEEDED`
      : receipt.result.status === "FAILED"
        ? `${receipt.action} observed result is FAILED`
        : `${receipt.action} result is PENDING; not observed`,
  );

  const verified = !prefixIntegrityFailed(checks, prefix);
  return { verified, observed, succeeded: verified && succeeded };
}

function resolveRealOrLexical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * Append external-anchor checks to `checks` and return the integrity and
 * truncation-resistance outcome. `prefix` is `""` for a standalone report and
 * `"anchor."` when folded into a dossier report.
 */
export function collectAnchorChecks(
  anchor: EvidenceAnchor,
  trustStore: ReleaseTrustStore,
  clock: G3VerifyClock,
  options: AnchorCheckOptions,
  checks: CheckCollector,
  prefix = "",
): AnchorCheckOutcome {
  const { signature: _signature, ...payload } = anchor;
  checkEnvelopeSignature(
    anchor,
    payload as Record<string, unknown>,
    trustStore,
    clock,
    checks,
    prefix,
    "anchor",
    anchor.issuedAt,
    options.keyValidityAt,
  );
  checkReleaseBindingChecks(anchor.release, options, checks, prefix);
  checkActorKeyIds(
    [{ label: "signer.keyId", keyId: anchor.signer.keyId }],
    anchor.signature,
    checks,
    prefix,
  );

  const checkpoint = isRecord(options.checkpoint) ? options.checkpoint : null;
  if (checkpoint === null) {
    checks.fail(
      `${prefix}checkpoint_binding`,
      "dossier chain checkpoint is unavailable for anchor binding",
    );
  } else {
    const mismatches: string[] = [];
    if (anchor.checkpoint.count !== checkpoint.count) {
      mismatches.push(
        `count expected ${String(checkpoint.count)}, anchor has ${anchor.checkpoint.count}`,
      );
    }
    if (anchor.checkpoint.headDigest !== checkpoint.headDigest) mismatches.push("headDigest");
    if (anchor.checkpoint.chainDigest !== checkpoint.chainDigest) mismatches.push("chainDigest");
    if (anchor.checkpoint.createdAt !== checkpoint.createdAt) mismatches.push("createdAt");
    let actualDigest: string | null = null;
    try {
      actualDigest = evidenceCheckpointDigest(checkpoint);
    } catch {
      actualDigest = null;
    }
    if (actualDigest === null || anchor.checkpoint.checkpointDigest !== actualDigest) {
      mismatches.push(
        `checkpointDigest expected ${actualDigest ?? "(unavailable)"}, anchor has ${anchor.checkpoint.checkpointDigest}`,
      );
    }
    checks.add(
      `${prefix}checkpoint_binding`,
      "integrity",
      mismatches.length === 0,
      mismatches.length === 0
        ? `anchor binds checkpoint count ${anchor.checkpoint.count}, head, chain and checkpoint digests`
        : `anchor/checkpoint mismatch: ${mismatches.join("; ")}`,
    );
  }

  const ledgerReceipts = options.ledgerReceipts;
  if (ledgerReceipts === undefined || ledgerReceipts === null) {
    checks.warn(
      `${prefix}truncation`,
      "ledger receipts not supplied; truncation against the anchor was not checked",
    );
  } else if (ledgerReceipts.length < anchor.checkpoint.count) {
    checks.fail(
      `${prefix}truncation`,
      `truncated: anchor covers ${anchor.checkpoint.count} receipts but only ${ledgerReceipts.length} are present`,
    );
  } else {
    const covered = ledgerReceipts.slice(0, anchor.checkpoint.count);
    const headOk = checkpointHeadDigest(covered) === anchor.checkpoint.headDigest;
    const chainOk = checkpointChainDigest(covered) === anchor.checkpoint.chainDigest;
    checks.add(
      `${prefix}truncation`,
      "integrity",
      headOk && chainOk,
      headOk && chainOk
        ? `ledger has ${ledgerReceipts.length} receipt(s) covering the anchor's ${anchor.checkpoint.count}`
        : `ledger prefix does not match the anchor: ${[
            !headOk ? "headDigest mismatch" : "",
            !chainOk ? "chainDigest mismatch" : "",
          ]
            .filter(Boolean)
            .join(", ")}`,
    );
  }

  const anchorIssuedMs = timestampMs(anchor.issuedAt);
  const checkpointCreatedAt =
    checkpoint !== null && typeof checkpoint.createdAt === "string" ? checkpoint.createdAt : null;
  const checkpointCreatedMs =
    checkpointCreatedAt !== null && parseTimestampMicros(checkpointCreatedAt) !== null
      ? timestampMs(checkpointCreatedAt)
      : null;
  const staleReasons: string[] = [];
  if (checkpointCreatedMs !== null && anchorIssuedMs < checkpointCreatedMs) {
    staleReasons.push(
      `anchor issuedAt ${anchor.issuedAt} predates checkpoint createdAt ${checkpointCreatedAt}`,
    );
  }
  if (options.maxAnchorAgeMs !== undefined) {
    if (!Number.isFinite(options.maxAnchorAgeMs) || options.maxAnchorAgeMs < 0) {
      throw new ReleaseInputError("maxAnchorAgeMs must be a non-negative number");
    }
    if (clock.nowMs - anchorIssuedMs > options.maxAnchorAgeMs) {
      staleReasons.push(
        `anchor issuedAt ${anchor.issuedAt} is older than maxAnchorAgeMs ${options.maxAnchorAgeMs}`,
      );
    }
  }
  const staleSkippedNote =
    checkpointCreatedMs === null
      ? " (checkpoint createdAt comparison skipped: checkpoint createdAt unavailable)"
      : "";
  checks.add(
    `${prefix}stale`,
    "integrity",
    staleReasons.length === 0,
    staleReasons.length === 0
      ? `anchor is not stale relative to the checkpoint and freshness policy${staleSkippedNote}`
      : `stale anchor: ${staleReasons.join("; ")}${staleSkippedNote}`,
  );

  const future = anchorIssuedMs > clock.nowMs + clock.maxFutureSkewMs;
  checks.add(
    `${prefix}time_skew`,
    "integrity",
    !future,
    future
      ? "anchor issuedAt is in the future of the verification clock"
      : "anchor issuedAt is not in the future of the verification clock",
  );

  const claimsTrusted =
    anchor.timeSource.trusted ||
    anchor.timeSource.kind === "rfc3161" ||
    anchor.timeSource.kind === "eidas-qualified";
  checks.add(
    `${prefix}time_source`,
    "integrity",
    !claimsTrusted,
    claimsTrusted
      ? `anchor claims trusted time source ${anchor.timeSource.id} (${anchor.timeSource.kind}); this offline verifier cannot verify qualified time, so trustedTime remains false`
      : `anchor time source ${anchor.timeSource.id} (${anchor.timeSource.kind}) is not independently trusted time; trustedTime remains false`,
  );
  checks.warn(
    `${prefix}trusted_time`,
    "anchor time is not independently trusted time; trustedTime remains false",
  );

  if (options.anchorPath !== undefined && options.dossierDir !== undefined) {
    const anchorResolved = resolveRealOrLexical(options.anchorPath);
    const dossierResolved = resolveRealOrLexical(options.dossierDir);
    const inside =
      anchorResolved === dossierResolved || anchorResolved.startsWith(dossierResolved + sep);
    checks.add(
      `${prefix}detached`,
      "integrity",
      !inside,
      inside
        ? "anchor file is inside the dossier package directory; the anchor must be supplied separately from mutable package files"
        : "anchor is supplied separately from the dossier package",
    );
  } else {
    checks.warn(
      `${prefix}detached`,
      "anchor detachment was not checked: anchorPath and dossierDir were not both supplied",
    );
  }

  const verified = !prefixIntegrityFailed(checks, prefix);
  const truncationChecked = Array.isArray(ledgerReceipts);
  return { verified, truncationResistant: verified && truncationChecked };
}

function reportErrors(checks: CheckCollector): string[] {
  return checks.items
    .filter((check) => check.result === "FAIL")
    .map((check) => `${check.id}: ${check.detail}`);
}

function reportWarnings(checks: CheckCollector): string[] {
  return checks.items
    .filter((check) => check.result === "WARN")
    .map((check) => `${check.id}: ${check.detail}`);
}

function requireOptionsRecord<T>(options: unknown, label: string): T {
  if (!isRecord(options)) throw new ReleaseInputError(`${label} options must be an object`);
  return options as unknown as T;
}

/** Verify an `evidence.deployment/1` receipt offline against a trust store and expected release digest. */
export function verifyDeploymentReceipt(
  receiptInput: unknown,
  optionsInput: DeploymentVerifyOptions,
): DeploymentVerificationReport {
  const options = requireOptionsRecord<DeploymentVerifyOptions>(
    optionsInput,
    "deployment verification",
  );
  const receipt = parseDeploymentReceipt(receiptInput);
  const trustStore = parseReleaseTrustStore(options.trustStore);
  const expectedReleaseDigest = checkDigest(options.expectedReleaseDigest, "expectedReleaseDigest");
  const clock = resolveG3Clock({
    now: options.now,
    maxFutureSkewMs: options.maxFutureSkewMs,
  });
  const checks = new CheckCollector();
  const outcome = collectDeploymentChecks(
    receipt,
    trustStore,
    clock,
    {
      expectedReleaseDigest,
      expectedReleaseId: options.expectedReleaseId,
      expectedInstanceId: options.expectedInstanceId,
      expectedEnvironment: options.expectedEnvironment,
      expectedConfigDigest: options.expectedConfigDigest,
      keyValidityAt: options.keyValidityAt,
    },
    checks,
  );
  return {
    schema: DEPLOYMENT_VERIFICATION_SCHEMA,
    receipt: {
      receiptId: receipt.receiptId,
      schema: receipt.schema,
      releaseId: receipt.release.releaseId,
      releaseDigest: receipt.release.releaseDigest,
      instanceId: receipt.instance.instanceId,
      environment: receipt.instance.environment,
      configDigest: receipt.instance.configDigest,
      endpoints: [...receipt.instance.endpoints],
      status: receipt.result.status,
      startedAt: receipt.startedAt,
      observedAt: receipt.result.observedAt,
    },
    verified: outcome.verified,
    observed: outcome.observed,
    deployed: outcome.deployed,
    legal_conformance: LEGAL_CONFORMANCE,
    checkedAt: new Date(clock.nowMs).toISOString(),
    trustedTime: false,
    checks: checks.items,
    errors: reportErrors(checks),
    warnings: reportWarnings(checks),
    limitations: [...DEPLOYMENT_LIMITATIONS],
  };
}

/** Verify an `evidence.rollback/1` rollback or safe-stop receipt offline. */
export function verifyRollbackReceipt(
  receiptInput: unknown,
  optionsInput: RollbackVerifyOptions,
): RollbackVerificationReport {
  const options = requireOptionsRecord<RollbackVerifyOptions>(
    optionsInput,
    "rollback verification",
  );
  const receipt = parseRollbackReceipt(receiptInput);
  const trustStore = parseReleaseTrustStore(options.trustStore);
  const expectedReleaseDigest = checkDigest(options.expectedReleaseDigest, "expectedReleaseDigest");
  const clock = resolveG3Clock({
    now: options.now,
    maxFutureSkewMs: options.maxFutureSkewMs,
  });
  const checks = new CheckCollector();
  const outcome = collectRollbackChecks(
    receipt,
    trustStore,
    clock,
    {
      expectedReleaseDigest,
      expectedReleaseId: options.expectedReleaseId,
      expectedInstanceId: options.expectedInstanceId,
      expectedEnvironment: options.expectedEnvironment,
      expectedDeploymentReceiptDigest: options.expectedDeploymentReceiptDigest,
      keyValidityAt: options.keyValidityAt,
    },
    checks,
  );
  return {
    schema: ROLLBACK_VERIFICATION_SCHEMA,
    receipt: {
      receiptId: receipt.receiptId,
      schema: receipt.schema,
      action: receipt.action,
      releaseId: receipt.release.releaseId,
      releaseDigest: receipt.release.releaseDigest,
      instanceId: receipt.instance.instanceId,
      environment: receipt.instance.environment,
      status: receipt.result.status,
      requestedAt: receipt.requestedAt,
      observedAt: receipt.result.observedAt,
    },
    verified: outcome.verified,
    observed: outcome.observed,
    succeeded: outcome.succeeded,
    legal_conformance: LEGAL_CONFORMANCE,
    checkedAt: new Date(clock.nowMs).toISOString(),
    trustedTime: false,
    checks: checks.items,
    errors: reportErrors(checks),
    warnings: reportWarnings(checks),
    limitations: [...ROLLBACK_LIMITATIONS],
  };
}

/**
 * Verify an `evidence.anchor/1` external anchor offline against a checkpoint
 * object, optional ledger receipts, a trust store and the expected release
 * digest. The checkpoint's own signature is also checked when present.
 */
export function verifyEvidenceAnchor(
  anchorInput: unknown,
  optionsInput: AnchorVerifyOptions,
): AnchorVerificationReport {
  const options = requireOptionsRecord<AnchorVerifyOptions>(optionsInput, "anchor verification");
  const anchor = parseEvidenceAnchor(anchorInput);
  const trustStore = parseReleaseTrustStore(options.trustStore);
  const expectedReleaseDigest = checkDigest(options.expectedReleaseDigest, "expectedReleaseDigest");
  const clock = resolveG3Clock({
    now: options.now,
    maxFutureSkewMs: options.maxFutureSkewMs,
  });
  const checks = new CheckCollector();

  if (isRecord(options.checkpoint)) {
    const checkpointSignature = isRecord(options.checkpoint.signature)
      ? options.checkpoint.signature
      : null;
    const checkpointKid =
      checkpointSignature && typeof checkpointSignature.kid === "string"
        ? checkpointSignature.kid
        : null;
    const checkpointKey = checkpointKid
      ? trustStore.keys.find((entry) => entry.keyId === checkpointKid)
      : undefined;
    if (!checkpointKey) {
      checks.fail("checkpoint.key", `unknown checkpoint key: ${checkpointKid ?? "(missing)"}`);
      checks.fail(
        "checkpoint.signature",
        `cannot verify checkpoint signature: unknown key ${checkpointKid ?? "(missing)"}`,
      );
    } else {
      const checkpointCreatedAt =
        typeof options.checkpoint.createdAt === "string" ? options.checkpoint.createdAt : null;
      const keyError = options.keyValidityAt
        ? checkpointCreatedAt === null
          ? "invalid_checkpoint_timestamp"
          : options.keyValidityAt(checkpointKey, checkpointCreatedAt)
        : releaseKeyValidityError(checkpointKey, clock.nowMs * 1000);
      if (keyError) {
        checks.fail("checkpoint.key", `${keyError}: ${checkpointKey.keyId}`);
      } else if (options.keyValidityAt) {
        checks.pass(
          "checkpoint.key",
          `checkpoint key ${checkpointKey.keyId} is valid at signing time ${checkpointCreatedAt}`,
        );
        const verificationError = releaseKeyValidityError(checkpointKey, clock.nowMs * 1000);
        if (verificationError) {
          checks.warn(
            "checkpoint.key_at_verification",
            `checkpoint key ${checkpointKey.keyId} is ${verificationError} at the verification time but was valid at signing time ${checkpointCreatedAt}`,
          );
        }
      } else {
        checks.pass("checkpoint.key", `checkpoint key ${checkpointKey.keyId} is active and valid`);
      }
      const result = verifyEvidenceCheckpoint(options.checkpoint, checkpointKey.publicKeyPem);
      checks.add(
        "checkpoint.signature",
        "integrity",
        result.ok && keyError === null,
        result.ok ? "checkpoint signature verified" : result.errors.join("; "),
      );
    }
  } else {
    checks.fail(
      "checkpoint.signature",
      "checkpoint not supplied or not an object; checkpoint signature not checked",
    );
  }

  const outcome = collectAnchorChecks(
    anchor,
    trustStore,
    clock,
    {
      expectedReleaseDigest,
      expectedReleaseId: options.expectedReleaseId,
      checkpoint: options.checkpoint,
      ledgerReceipts: options.ledgerReceipts,
      maxAnchorAgeMs: options.maxAnchorAgeMs,
      anchorPath: options.anchorPath,
      dossierDir: options.dossierDir,
      keyValidityAt: options.keyValidityAt,
    },
    checks,
  );
  return {
    schema: ANCHOR_VERIFICATION_SCHEMA,
    anchor: {
      anchorId: anchor.anchorId,
      location: anchor.location,
      issuedAt: anchor.issuedAt,
      coversCount: anchor.checkpoint.count,
      checkpointDigest: anchor.checkpoint.checkpointDigest,
    },
    verified: outcome.verified,
    truncationResistant: outcome.truncationResistant,
    legal_conformance: LEGAL_CONFORMANCE,
    checkedAt: new Date(clock.nowMs).toISOString(),
    trustedTime: false,
    checks: checks.items,
    errors: reportErrors(checks),
    warnings: reportWarnings(checks),
    limitations: [...ANCHOR_LIMITATIONS],
  };
}
