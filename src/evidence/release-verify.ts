/**
 * Profile-driven offline completeness verifier for `evidence.release/1`.
 *
 * `verified` and `complete` are separate fields:
 * - `verified` is true when every integrity check passes: the dossier schema,
 *   the Ed25519 signature under a trusted key valid at the verification time,
 *   every annex/ref hash and byte length, the sensitivity manifest, the
 *   ledger/checkpoint chain, and any profile `expected` bindings.
 * - `complete` is true only when `verified` is true and every clause and
 *   artifact the profile requires is satisfied. Required clauses that are
 *   absent are reported as `missing`, unresolved ones as `unknown`, and
 *   explicitly waived ones as `not_applicable` (a waiver requires a named
 *   reviewer and reason; an absent entry never silently waives itself).
 *
 * `legal_conformance` is always `NOT_ASSESSED`. Verification is offline and
 * never contacts a network service; the verification time is caller-supplied
 * or the local system clock and is not independently trusted time.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createPublicKey, verify as cryptoVerify } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { canonicalizeJcs, publicKeyFingerprint, sha256Hex } from "./canonical.js";
import { checkpointReceiptErrors } from "./checkpoint.js";
import { parseJsonl, verifyReceipt } from "./decision-receipt.js";
import {
  collectAnchorChecks,
  collectDeploymentChecks,
  collectRollbackChecks,
  deploymentReceiptDigest,
  parseDeploymentReceipt,
  parseEvidenceAnchor,
  parseRollbackReceipt,
  type DeploymentResultStatus,
  type RollbackAction,
  type RollbackResultStatus,
} from "./deployment-receipt.js";
import {
  LEGAL_CONFORMANCE,
  RELEASE_VERIFICATION_SCHEMA,
  ReleaseInputError,
  isSafeReleasePath,
  parseReleaseDossier,
  parseReleaseProfile,
  parseReleaseTrustStore,
  releaseDossierDigest,
  releaseKeyValidityError,
  type ReleaseAnnex,
  type ReleaseArtifactRef,
  type ReleaseDossier,
  type ReleaseProfile,
  type ReleaseTrustKey,
  type ReleaseTrustStore,
} from "./release-dossier.js";
import {
  CheckCollector,
  decodeBase64UrlSignature,
  resolveVerificationNow,
  timestampMs,
  type EvidenceCheck,
  type EvidenceCheckCategory,
  type EvidenceCheckResult,
} from "./verify-common.js";

export type ReleaseCheckCategory = EvidenceCheckCategory;
export type ReleaseCheckResult = EvidenceCheckResult;
export type ReleaseCheck = EvidenceCheck;

export interface AnchorSummary {
  supplied: boolean;
  verified: boolean;
  anchorId?: string;
  location?: string;
  issuedAt?: string;
  coversCount?: number;
  trustedTime: false;
}

export interface DeploymentSummary {
  receiptId: string;
  verified: boolean;
  observed: boolean;
  deployed: boolean;
  status: DeploymentResultStatus;
  instanceId: string;
  environment: string;
  configDigest: string;
  endpoints: string[];
  releaseDigest: string;
}

export interface RollbackSummary {
  receiptId: string;
  action: RollbackAction;
  verified: boolean;
  observed: boolean;
  succeeded: boolean;
  status: RollbackResultStatus;
  instanceId: string;
  environment: string;
  releaseDigest: string;
}

export interface ReleaseVerificationReport {
  schema: typeof RELEASE_VERIFICATION_SCHEMA;
  dossier: {
    path: string;
    schema: string;
    releaseId: string;
    releaseDigest: string;
  };
  profile: { profileId: string; version: string };
  verified: boolean;
  complete: boolean;
  /** True only when a verified external anchor is bound to the checkpoint and release digest. */
  truncationResistant: boolean;
  anchor: AnchorSummary;
  deployment?: DeploymentSummary;
  rollback?: RollbackSummary;
  legal_conformance: typeof LEGAL_CONFORMANCE;
  checkedAt: string;
  trustedTime: false;
  checks: ReleaseCheck[];
  errors: string[];
  warnings: string[];
  clauses: {
    required: string[];
    satisfied: string[];
    missing: string[];
    unknown: string[];
    not_applicable: string[];
  };
  artifacts: {
    required: string[];
    present: string[];
    missing: string[];
  };
  limitations: string[];
}

export interface ReleaseVerifyOptions {
  /** Directory relative annex/ref paths resolve against. */
  dossierDir: string;
  /** Display path recorded in the report. */
  dossierPath?: string;
  /** Verification clock (RFC 3339 string or Date); defaults to the system clock. */
  now?: string | Date;
  /** Maximum allowed future skew for dossier timestamps in milliseconds (default 120000). */
  maxFutureSkewMs?: number;
  /** External anchor (`evidence.anchor/1`) supplied separately from the dossier package. */
  anchor?: unknown;
  /** Path of the anchor file; an anchor inside `dossierDir` is not detached. */
  anchorPath?: string;
  /** Deployed-instance receipt (`evidence.deployment/1`) verified against the release digest. */
  deployment?: unknown;
  /** Rollback/kill receipt (`evidence.rollback/1`) verified against the release digest. */
  rollback?: unknown;
  /** Optional maximum anchor age in milliseconds relative to the verification clock. */
  maxAnchorAgeMs?: number;
  /**
   * Optional historical key-validity resolver. When supplied, each signing
   * key is checked against the signature's signing time (dossier `createdAt`,
   * checkpoint `createdAt`, canonical ledger receipt `issuedAt`, deployment
   * receipt `startedAt`, rollback receipt `requestedAt`, anchor `issuedAt`)
   * instead of the verification clock. Return `null` when valid or a reason
   * string when not.
   */
  keyValidityAt?: (key: ReleaseTrustKey, signedAt: string) => string | null;
}

const LIMITATIONS = [
  "Offline verification checks artifact integrity and profile completeness only; it does not establish legal conformance, certification, factual truth, or that a deployed control works.",
  "Verification time is caller-supplied or the local system clock; it is not independently trusted time.",
  "A valid signature proves integrity and key possession, not that the release is safe or approved by an authorized person.",
  "Truncation resistance is established only when a verified external anchor is bound to the chain checkpoint and release digest; a standalone checkpoint is not truncation-resistant.",
  "Deployment and rollback receipts bind signer identities as signed fields; they do not prove the signer was authorized for the role (authority/role lifecycle is separate).",
] as const;

type ReadResult = { ok: true; data: Buffer } | { ok: false; error: string };

class PackageReader {
  private readonly root: string;
  private readonly cache = new Map<string, Promise<ReadResult>>();

  constructor(root: string) {
    this.root = resolve(root);
  }

  read(path: string): Promise<ReadResult> {
    const existing = this.cache.get(path);
    if (existing) return existing;
    const pending = this.readUncached(path);
    this.cache.set(path, pending);
    return pending;
  }

  private async readUncached(path: string): Promise<ReadResult> {
    if (!isSafeReleasePath(path)) return { ok: false, error: `unsafe path: ${path}` };
    const resolved = resolve(this.root, path);
    if (resolved !== this.root && !resolved.startsWith(this.root + sep)) {
      return { ok: false, error: `path escapes dossier directory: ${path}` };
    }
    // Walk every segment with lstat: lstat on the final path alone follows
    // intermediate directory symlinks, which would let a symlinked directory
    // inside the package point outside it.
    const segments = path.split("/");
    let current = this.root;
    for (let index = 0; index < segments.length; index += 1) {
      current = join(current, segments[index]!);
      let stat;
      try {
        stat = await lstat(current);
      } catch {
        return { ok: false, error: `missing file: ${path}` };
      }
      if (stat.isSymbolicLink()) {
        return {
          ok: false,
          error:
            index === segments.length - 1
              ? `symlink not allowed: ${path}`
              : `symlinked directory not allowed: ${path}`,
        };
      }
      if (index < segments.length - 1 && !stat.isDirectory()) {
        return { ok: false, error: `not a directory: ${segments.slice(0, index + 1).join("/")}` };
      }
      if (index === segments.length - 1 && !stat.isFile()) {
        return { ok: false, error: `not a regular file: ${path}` };
      }
    }
    try {
      const realRoot = await realpath(this.root);
      const realFile = await realpath(resolved);
      if (realFile !== realRoot && !realFile.startsWith(realRoot + sep)) {
        return { ok: false, error: `path escapes dossier directory: ${path}` };
      }
      return { ok: true, data: await readFile(resolved) };
    } catch {
      return { ok: false, error: `unreadable file: ${path}` };
    }
  }

  async verifyRef(
    ref: ReleaseArtifactRef,
  ): Promise<{ ok: boolean; error?: string; data?: Buffer }> {
    const read = await this.read(ref.path);
    if (!read.ok) return { ok: false, error: read.error };
    if (read.data.length !== ref.bytes) {
      return {
        ok: false,
        error: `byte length mismatch for ${ref.path}: expected ${ref.bytes}, got ${read.data.length}`,
      };
    }
    const digest = `sha256:${sha256Hex(read.data)}`;
    if (digest !== ref.sha256) {
      return {
        ok: false,
        error: `sha256 mismatch for ${ref.path}: expected ${ref.sha256}, got ${digest}`,
      };
    }
    return { ok: true, data: read.data };
  }
}

interface ClauseOutcome {
  status: "satisfied" | "missing" | "unknown" | "not_applicable";
  detail: string;
  integrityFail?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Verify an `evidence.release/1` dossier against a profile offline.
 *
 * Throws `ReleaseInputError` for malformed/unsupported dossier, profile,
 * trust-store or verification-time input (CLI exit 2). Every verification or
 * completeness failure is reported in the returned report (CLI exit 1).
 */
export async function verifyReleaseDossier(
  dossierInput: unknown,
  profileInput: unknown,
  trustStoreInput: unknown,
  options: ReleaseVerifyOptions,
): Promise<ReleaseVerificationReport> {
  const dossier: ReleaseDossier = parseReleaseDossier(dossierInput);
  const profile: ReleaseProfile = parseReleaseProfile(profileInput);
  const trustStore: ReleaseTrustStore = parseReleaseTrustStore(trustStoreInput);
  if (
    !isRecord(options) ||
    typeof options.dossierDir !== "string" ||
    options.dossierDir.length === 0
  ) {
    throw new ReleaseInputError("dossierDir is required");
  }
  const nowMs = resolveVerificationNow(options.now);
  const nowMicros = nowMs * 1000;
  const maxFutureSkewMs = options.maxFutureSkewMs ?? 120_000;
  const reader = new PackageReader(options.dossierDir);
  const checks = new CheckCollector();
  let releaseDigest: string;
  try {
    releaseDigest = releaseDossierDigest(dossier);
  } catch (error) {
    throw new ReleaseInputError(
      `dossier cannot be canonicalized: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // --- time ---------------------------------------------------------------
  checks.warn(
    "time.trusted",
    "verification time is caller-supplied or the local system clock; not independently trusted time",
  );
  if (timestampMs(dossier.createdAt) > nowMs + maxFutureSkewMs) {
    checks.fail("time.skew", "dossier createdAt is in the future of the verification clock");
  } else {
    checks.pass("time.skew", "dossier createdAt is not in the future of the verification clock");
  }
  const recordTimes: Array<{ label: string; value: string }> = [];
  for (const approval of dossier.approvals ?? []) {
    recordTimes.push({
      label: `approvals[${approval.identity}].approvedAt`,
      value: approval.approvedAt,
    });
  }
  if (dossier.deployment) {
    recordTimes.push({ label: "deployment.deployedAt", value: dossier.deployment.deployedAt });
    recordTimes.push({
      label: "deployment.outcome.observedAt",
      value: dossier.deployment.outcome.observedAt,
    });
  }
  if (dossier.customerAcceptance?.acceptedAt) {
    recordTimes.push({
      label: "customerAcceptance.acceptedAt",
      value: dossier.customerAcceptance.acceptedAt,
    });
  }
  const futureRecords = recordTimes.filter(
    ({ value }) => timestampMs(value) > nowMs + maxFutureSkewMs,
  );
  if (futureRecords.length > 0) {
    checks.fail(
      "time.records",
      `future-dated record timestamp(s): ${futureRecords.map((record) => record.label).join(", ")}`,
    );
  } else {
    checks.pass("time.records", "record timestamps are not in the future of the verification clock");
  }

  // --- dossier signature --------------------------------------------------
  if (dossier.signature === null) {
    checks.fail("signature.dossier", "dossier is unsigned");
  } else {
    const signature = dossier.signature;
    const key = trustStore.keys.find((entry) => entry.keyId === signature.kid);
    if (!key) {
      checks.fail("trust.key", `unknown key: ${signature.kid}`);
      checks.fail("signature.dossier", `cannot verify signature: unknown key ${signature.kid}`);
    } else {
      const keyError = options.keyValidityAt
        ? options.keyValidityAt(key, dossier.createdAt)
        : releaseKeyValidityError(key, nowMicros);
      if (keyError) checks.fail("trust.key", `${keyError}: ${key.keyId}`);
      else
        checks.pass(
          "trust.key",
          options.keyValidityAt
            ? `key ${key.keyId} is valid at signing time ${dossier.createdAt}`
            : `key ${key.keyId} is active and valid at the verification time`,
        );
      const sigBytes = decodeBase64UrlSignature(signature.value);
      if (sigBytes === null) {
        checks.fail("signature.dossier", "signature encoding invalid");
      } else {
        const { signature: _signature, ...payload } = dossier;
        let ok = false;
        try {
          ok = cryptoVerify(
            null,
            Buffer.from(canonicalizeJcs(payload), "utf8"),
            createPublicKey(key.publicKeyPem),
            sigBytes,
          );
        } catch {
          ok = false;
        }
        checks.add(
          "signature.dossier",
          "integrity",
          ok,
          ok
            ? `Ed25519 signature verified with key ${key.keyId}`
            : "signature verification failed",
        );
      }
    }
  }

  // --- annexes ------------------------------------------------------------
  const annexes = dossier.annexes ?? [];
  const annexById = new Map<string, ReleaseAnnex>();
  const annexOk = new Map<string, boolean>();
  const duplicateIds = new Set<string>();
  for (const annex of annexes) {
    if (annexById.has(annex.id)) duplicateIds.add(annex.id);
    else annexById.set(annex.id, annex);
  }
  if (duplicateIds.size > 0) {
    checks.fail("annex.ids", `duplicate annex id(s): ${[...duplicateIds].join(", ")}`);
  } else {
    checks.pass("annex.ids", `${annexes.length} annex id(s) unique`);
  }
  for (const annex of annexes) {
    const result = await reader.verifyRef(annex);
    const ok = result.ok && !duplicateIds.has(annex.id);
    annexOk.set(annex.id, ok);
    checks.add(
      `annex.${annex.id}`,
      "integrity",
      ok,
      result.ok
        ? duplicateIds.has(annex.id)
          ? `duplicate annex id: ${annex.id}`
          : `annex ${annex.id} (${annex.kind}) hash and length match`
        : result.error!,
    );
  }

  const referencedFiles: Array<{ path: string; sha256: string; label: string }> = [];
  for (const annex of annexes) {
    referencedFiles.push({ path: annex.path, sha256: annex.sha256, label: `annex ${annex.id}` });
  }

  // --- source -------------------------------------------------------------
  let sourceReviewOk = false;
  if (dossier.source) {
    const review = dossier.source.reviewDiff;
    const result = await reader.verifyRef(review);
    let ok = result.ok;
    let detail = result.ok ? "review diff hash and length match" : result.error!;
    if (ok && review.headCommit !== dossier.subject.commit) {
      ok = false;
      detail = `review diff headCommit ${review.headCommit} does not match subject.commit ${dossier.subject.commit}`;
    }
    sourceReviewOk = ok;
    checks.add("source.review_diff", "integrity", ok, detail);
    checks.pass("source.tree_digest", "source tree digest is a valid sha256 binding");
    if (dossier.source.attestedSourceDigest) {
      checks.pass("source.attested_digest", "attested source digest is a valid sha256 binding");
    }
    referencedFiles.push({
      path: review.path,
      sha256: review.sha256,
      label: "source.reviewDiff",
    });
  }

  // --- build --------------------------------------------------------------
  let buildProvenanceOk = false;
  if (dossier.build) {
    const result = await reader.verifyRef(dossier.build.provenance);
    buildProvenanceOk = result.ok;
    checks.add(
      "build.provenance",
      "integrity",
      result.ok,
      result.ok ? "build provenance hash and length match" : result.error!,
    );
    checks.pass("build.image_digest", "build image digest is a valid sha256 binding");
    referencedFiles.push({
      path: dossier.build.provenance.path,
      sha256: dossier.build.provenance.sha256,
      label: "build.provenance",
    });
    if (dossier.build.reproducible === true && !dossier.build.reproducibility) {
      checks.fail(
        "build.reproducibility",
        "reproducible=true requires a reproducibility evidence ref",
      );
    }
    if (dossier.build.reproducibility) {
      const repro = await reader.verifyRef(dossier.build.reproducibility);
      checks.add(
        "build.reproducibility",
        "integrity",
        repro.ok,
        repro.ok ? "reproducibility evidence hash and length match" : repro.error!,
      );
      referencedFiles.push({
        path: dossier.build.reproducibility.path,
        sha256: dossier.build.reproducibility.sha256,
        label: "build.reproducibility",
      });
    }
  }

  // --- policy -------------------------------------------------------------
  if (dossier.policy) {
    checks.pass("policy.digest", "policy digest is a valid sha256 binding");
    checks.pass("policy.head", "policy head is a valid sha256 binding");
    if (dossier.policy.artifact) {
      const result = await reader.verifyRef(dossier.policy.artifact);
      let ok = result.ok;
      let detail = result.ok ? "policy artifact hash and length match" : result.error!;
      if (ok && dossier.policy.artifact.sha256 !== dossier.policy.digest) {
        ok = false;
        detail = `policy artifact sha256 ${dossier.policy.artifact.sha256} does not match policy.digest ${dossier.policy.digest}`;
      }
      checks.add("policy.artifact", "integrity", ok, detail);
      referencedFiles.push({
        path: dossier.policy.artifact.path,
        sha256: dossier.policy.artifact.sha256,
        label: "policy.artifact",
      });
    }
  }

  // --- chain files (hash/length first; parsed after sensitivity coverage) --
  let ledgerResult: { ok: boolean; error?: string; data?: Buffer } | null = null;
  let checkpointResult: { ok: boolean; error?: string; data?: Buffer } | null = null;
  if (dossier.chain) {
    ledgerResult = await reader.verifyRef(dossier.chain.ledger);
    checks.add(
      "chain.ledger",
      "integrity",
      ledgerResult.ok,
      ledgerResult.ok ? "ledger hash and length match" : ledgerResult.error!,
    );
    checkpointResult = await reader.verifyRef(dossier.chain.checkpoint);
    checks.add(
      "chain.checkpoint_file",
      "integrity",
      checkpointResult.ok,
      checkpointResult.ok ? "checkpoint hash and length match" : checkpointResult.error!,
    );
    referencedFiles.push({
      path: dossier.chain.ledger.path,
      sha256: dossier.chain.ledger.sha256,
      label: "chain.ledger",
    });
    referencedFiles.push({
      path: dossier.chain.checkpoint.path,
      sha256: dossier.chain.checkpoint.sha256,
      label: "chain.checkpoint",
    });
  }

  // --- deployment ---------------------------------------------------------
  let deploymentOutcomeOk = false;
  if (dossier.deployment) {
    const deployedMs = timestampMs(dossier.deployment.deployedAt);
    const observedMs = timestampMs(dossier.deployment.outcome.observedAt);
    const ok = observedMs >= deployedMs;
    deploymentOutcomeOk = ok;
    checks.add(
      "deployment.outcome",
      "integrity",
      ok,
      ok ? "outcome observed at or after deployment" : "outcome observedAt predates deployedAt",
    );
  }

  // Clause declarations may reference package files by path; those files are
  // referenced evidence too and must be covered by the sensitivity manifest.
  for (const [clauseId, declaration] of Object.entries(dossier.clauses ?? {})) {
    if (!declaration.ref || annexById.has(declaration.ref)) continue;
    const read = await reader.read(declaration.ref);
    const sha256 = read.ok ? `sha256:${sha256Hex(read.data)}` : (declaration.digest ?? "");
    referencedFiles.push({ path: declaration.ref, sha256, label: `clause ${clauseId}` });
  }

  // --- sensitivity manifest ----------------------------------------------
  let sensitivityOk = false;
  if (dossier.sensitivity) {
    const sensitivity = dossier.sensitivity;
    const problems: string[] = [];
    if (sensitivity.containsSecrets) {
      checks.fail(
        "sensitivity.secrets",
        "dossier declares containsSecrets=true; secrets must not be in a release dossier",
      );
    } else {
      checks.pass("sensitivity.secrets", "no secrets declared");
    }
    const personalDataOk =
      !sensitivity.containsPersonalData ||
      (typeof sensitivity.personalDataBasis === "string" &&
        sensitivity.personalDataBasis.trim().length > 0);
    if (sensitivity.containsPersonalData) {
      checks.add(
        "sensitivity.personal_data",
        "integrity",
        personalDataOk,
        personalDataOk
          ? "personal data declared with a basis reference"
          : "containsPersonalData=true requires personalDataBasis",
      );
    } else {
      checks.pass("sensitivity.personal_data", "no personal data declared");
    }
    const manifestByPath = new Map<string, { classification: string; sha256: string }>();
    for (const entry of sensitivity.manifest) {
      if (manifestByPath.has(entry.path)) {
        problems.push(`duplicate sensitivity manifest path: ${entry.path}`);
      }
      manifestByPath.set(entry.path, entry);
    }
    for (const ref of referencedFiles) {
      const entry = manifestByPath.get(ref.path);
      if (!entry) problems.push(`${ref.label} path ${ref.path} missing from sensitivity manifest`);
      else if (entry.sha256 !== ref.sha256) {
        problems.push(`sensitivity manifest sha256 mismatch for ${ref.path}`);
      }
    }
    for (const entry of sensitivity.manifest) {
      const read = await reader.read(entry.path);
      if (!read.ok) {
        problems.push(`sensitivity manifest entry unreadable: ${entry.path} (${read.error})`);
        continue;
      }
      const actual = `sha256:${sha256Hex(read.data)}`;
      if (actual !== entry.sha256) {
        problems.push(`sensitivity manifest sha256 mismatch for ${entry.path}`);
      }
    }
    sensitivityOk = problems.length === 0 && !sensitivity.containsSecrets && personalDataOk;
    checks.add(
      "sensitivity.manifest",
      "integrity",
      problems.length === 0,
      problems.length === 0
        ? `sensitivity manifest covers ${referencedFiles.length} referenced file(s)`
        : problems.join("; "),
    );
  }

  // --- chain / checkpoint -------------------------------------------------
  let chainOk = false;
  let parsedCheckpoint: unknown = null;
  let parsedReceipts: unknown[] | null = null;
  if (dossier.chain && ledgerResult?.ok && checkpointResult?.ok) {
    let receipts: unknown[] | null = null;
    try {
      receipts = parseJsonl(ledgerResult.data!.toString("utf8"));
    } catch {
      checks.fail("chain.ledger_parse", "ledger is not valid JSONL");
    }
    let checkpoint: unknown = null;
    try {
      checkpoint = JSON.parse(checkpointResult.data!.toString("utf8")) as unknown;
    } catch {
      checks.fail("chain.checkpoint_parse", "checkpoint is not valid JSON");
    }
    parsedCheckpoint = checkpoint;
    parsedReceipts = receipts;
    if (receipts !== null && checkpoint !== null) {
      if (receipts.length === 0) {
        checks.fail("chain.ledger", "ledger has no receipts");
      }
      const cpSig =
        isRecord(checkpoint) && isRecord(checkpoint.signature) ? checkpoint.signature : null;
      const cpKid = cpSig && typeof cpSig.kid === "string" ? cpSig.kid : null;
      const cpKey = cpKid
        ? trustStore.keys.find((entry) => entry.keyId === cpKid)
        : undefined;
      let checkpointOk = false;
      if (!cpKey) {
        checks.fail("chain.checkpoint_key", `unknown checkpoint key: ${cpKid ?? "(missing)"}`);
      } else {
        const cpCreatedAt =
          isRecord(checkpoint) && typeof checkpoint.createdAt === "string"
            ? checkpoint.createdAt
            : null;
        const keyError = options.keyValidityAt
          ? cpCreatedAt === null
            ? "invalid_checkpoint_timestamp"
            : options.keyValidityAt(cpKey, cpCreatedAt)
          : releaseKeyValidityError(cpKey, nowMicros);
        if (keyError) checks.fail("chain.checkpoint_key", `${keyError}: ${cpKey.keyId}`);
        else
          checks.pass(
            "chain.checkpoint_key",
            options.keyValidityAt
              ? `checkpoint key ${cpKey.keyId} is valid at signing time ${cpCreatedAt}`
              : `checkpoint key ${cpKey.keyId} is active and valid`,
          );
        const cpErrors = checkpointReceiptErrors(checkpoint, receipts, cpKey.publicKeyPem);
        checkpointOk = cpErrors.length === 0 && keyError === null;
        const coveringCount =
          isRecord(checkpoint) &&
          typeof checkpoint.count === "number" &&
          Number.isSafeInteger(checkpoint.count) &&
          checkpoint.count >= 0
            ? checkpoint.count
            : null;
        checks.add(
          "chain.checkpoint",
          "integrity",
          checkpointOk,
          cpErrors.length === 0
            ? `checkpoint covers ${coveringCount ?? "(invalid count)"} of ${receipts.length} ledger receipt(s)`
            : cpErrors.join("; "),
        );
        if (cpErrors.length === 0 && coveringCount !== null && receipts.length > coveringCount) {
          checks.warn(
            "chain.checkpoint_suffix",
            `ledger has ${receipts.length - coveringCount} receipt(s) beyond the checkpoint's covered prefix of ${coveringCount}; the suffix is not covered by the checkpoint`,
          );
        }
      }
      const receiptErrors: string[] = [];
      receipts.forEach((receipt, index) => {
        if (!isRecord(receipt)) {
          receiptErrors.push(`receipt ${index}: not an object`);
          return;
        }
        const issuer = typeof receipt.issuer === "string" ? receipt.issuer : null;
        if (!issuer) {
          receiptErrors.push(`receipt ${index}: missing issuer`);
          return;
        }
        const key = trustStore.keys.find(
          (entry) => publicKeyFingerprint(entry.publicKeyPem) === issuer,
        );
        if (!key) {
          receiptErrors.push(`receipt ${index}: unknown issuer key ${issuer}`);
          return;
        }
        const issuedAt = typeof receipt.issuedAt === "string" ? receipt.issuedAt : null;
        const keyError = options.keyValidityAt
          ? issuedAt === null
            ? "invalid_receipt_timestamp"
            : options.keyValidityAt(key, issuedAt)
          : releaseKeyValidityError(key, nowMicros);
        if (keyError) {
          receiptErrors.push(`receipt ${index}: ${keyError} (${key.keyId})`);
          return;
        }
        const result = verifyReceipt(receipt, key.publicKeyPem);
        if (!result.ok) receiptErrors.push(`receipt ${index}: ${result.errors.join("; ")}`);
      });
      const receiptsOk = receiptErrors.length === 0 && receipts.length > 0;
      checks.add(
        "chain.receipts",
        "integrity",
        receiptsOk,
        receiptsOk
          ? `${receipts.length} ledger receipt signature(s) verified`
          : receiptErrors.join("; ") || "ledger has no receipts",
      );
      chainOk = checkpointOk && receiptsOk;
    }
  }

  // --- G3: external anchor, deployed-instance and rollback receipts ------
  let anchorSummary: AnchorSummary = { supplied: false, verified: false, trustedTime: false };
  let truncationResistant = false;
  if (options.anchor !== undefined) {
    const anchor = parseEvidenceAnchor(options.anchor);
    const anchorOutcome = collectAnchorChecks(
      anchor,
      trustStore,
      { nowMs, maxFutureSkewMs },
      {
        expectedReleaseDigest: releaseDigest,
        expectedReleaseId: dossier.releaseId,
        checkpoint: parsedCheckpoint,
        ledgerReceipts: parsedReceipts,
        maxAnchorAgeMs: options.maxAnchorAgeMs,
        anchorPath: options.anchorPath,
        dossierDir: options.dossierDir,
        keyValidityAt: options.keyValidityAt,
      },
      checks,
      "anchor.",
    );
    truncationResistant = anchorOutcome.truncationResistant;
    anchorSummary = {
      supplied: true,
      verified: anchorOutcome.verified,
      anchorId: anchor.anchorId,
      location: anchor.location,
      issuedAt: anchor.issuedAt,
      coversCount: anchor.checkpoint.count,
      trustedTime: false,
    };
  } else {
    checks.warn(
      "anchor.absent",
      "no external anchor supplied; truncation resistance beyond the checkpoint is not established",
    );
  }

  const dossierEnvironment = dossier.deployment?.environment;
  let parsedDeployment: ReturnType<typeof parseDeploymentReceipt> | null = null;
  let deploymentSummary: DeploymentSummary | undefined;
  if (options.deployment !== undefined) {
    parsedDeployment = parseDeploymentReceipt(options.deployment);
    const deploymentOutcome = collectDeploymentChecks(
      parsedDeployment,
      trustStore,
      { nowMs, maxFutureSkewMs },
      {
        expectedReleaseDigest: releaseDigest,
        expectedReleaseId: dossier.releaseId,
        expectedEnvironment: dossierEnvironment,
        keyValidityAt: options.keyValidityAt,
      },
      checks,
      "deployment.",
    );
    deploymentSummary = {
      receiptId: parsedDeployment.receiptId,
      verified: deploymentOutcome.verified,
      observed: deploymentOutcome.observed,
      deployed: deploymentOutcome.deployed,
      status: parsedDeployment.result.status,
      instanceId: parsedDeployment.instance.instanceId,
      environment: parsedDeployment.instance.environment,
      configDigest: parsedDeployment.instance.configDigest,
      endpoints: [...parsedDeployment.instance.endpoints],
      releaseDigest: parsedDeployment.release.releaseDigest,
    };
  }

  let rollbackSummary: RollbackSummary | undefined;
  if (options.rollback !== undefined) {
    const rollback = parseRollbackReceipt(options.rollback);
    const rollbackOutcome = collectRollbackChecks(
      rollback,
      trustStore,
      { nowMs, maxFutureSkewMs },
      {
        expectedReleaseDigest: releaseDigest,
        expectedReleaseId: dossier.releaseId,
        expectedInstanceId: parsedDeployment?.instance.instanceId,
        expectedEnvironment: parsedDeployment?.instance.environment ?? dossierEnvironment,
        expectedDeploymentReceiptDigest: parsedDeployment
          ? deploymentReceiptDigest(parsedDeployment)
          : undefined,
        keyValidityAt: options.keyValidityAt,
      },
      checks,
      "rollback.",
    );
    rollbackSummary = {
      receiptId: rollback.receiptId,
      action: rollback.action,
      verified: rollbackOutcome.verified,
      observed: rollbackOutcome.observed,
      succeeded: rollbackOutcome.succeeded,
      status: rollback.result.status,
      instanceId: rollback.instance.instanceId,
      environment: rollback.instance.environment,
      releaseDigest: rollback.release.releaseDigest,
    };
  }

  // --- profile expected bindings -----------------------------------------
  const expected = profile.expected ?? {};
  const expectedChecks: Array<{
    key: "policyDigest" | "policyHead" | "imageDigest" | "sourceCommit" | "treeDigest";
    id: string;
    actual: string | undefined;
  }> = [
    { key: "policyDigest", id: "profile.expected.policy_digest", actual: dossier.policy?.digest },
    { key: "policyHead", id: "profile.expected.policy_head", actual: dossier.policy?.head },
    { key: "imageDigest", id: "profile.expected.image_digest", actual: dossier.build?.imageDigest },
    { key: "sourceCommit", id: "profile.expected.source_commit", actual: dossier.subject.commit },
    { key: "treeDigest", id: "profile.expected.tree_digest", actual: dossier.source?.treeDigest },
  ];
  for (const { key, id, actual } of expectedChecks) {
    const wanted = expected[key];
    if (wanted === undefined) continue;
    const ok = actual === wanted;
    checks.add(
      id,
      "integrity",
      ok,
      ok
        ? `${key} matches profile expectation`
        : `${key} mismatch: expected ${wanted}, got ${actual ?? "(absent)"}`,
    );
  }

  // --- clauses ------------------------------------------------------------
  const evaluateBuiltin = (id: string): ClauseOutcome => {
    if (id.startsWith("annex.")) {
      const annexId = id.slice("annex.".length);
      const annex = annexById.get(annexId);
      if (!annex) return { status: "missing", detail: `required annex ${annexId} is absent` };
      if (!annexOk.get(annexId)) {
        return { status: "missing", detail: `required annex ${annexId} failed hash verification` };
      }
      return { status: "satisfied", detail: `annex ${annexId} present and verified` };
    }
    switch (id) {
      case "source.review_diff":
        if (!dossier.source) return { status: "missing", detail: "source.reviewDiff is absent" };
        return sourceReviewOk
          ? {
              status: "satisfied",
              detail: "source review diff verified and bound to subject.commit",
            }
          : { status: "missing", detail: "source review diff failed verification" };
      case "source.tree_digest":
        return dossier.source?.treeDigest
          ? { status: "satisfied", detail: "source tree digest present" }
          : { status: "missing", detail: "source.treeDigest is absent" };
      case "source.attested_digest":
        return dossier.source?.attestedSourceDigest
          ? { status: "satisfied", detail: "attested source digest present" }
          : { status: "missing", detail: "source.attestedSourceDigest is absent" };
      case "build.provenance":
        if (!dossier.build) return { status: "missing", detail: "build.provenance is absent" };
        return buildProvenanceOk
          ? { status: "satisfied", detail: "build provenance verified" }
          : { status: "missing", detail: "build provenance failed verification" };
      case "build.image_digest":
        return dossier.build?.imageDigest
          ? { status: "satisfied", detail: "build image digest present" }
          : { status: "missing", detail: "build.imageDigest is absent" };
      case "policy.digest":
        return dossier.policy?.digest
          ? { status: "satisfied", detail: "policy digest present" }
          : { status: "missing", detail: "policy.digest is absent" };
      case "policy.head":
        return dossier.policy?.head
          ? { status: "satisfied", detail: "policy head present" }
          : { status: "missing", detail: "policy.head is absent" };
      case "approver": {
        const approvers = (dossier.approvals ?? []).filter((entry) => entry.role === "approver");
        return approvers.length > 0
          ? { status: "satisfied", detail: `${approvers.length} approver record(s) present` }
          : { status: "missing", detail: "no approval with role approver" };
      }
      case "deployment.identity":
        return dossier.deployment?.deployer.identity
          ? {
              status: "satisfied",
              detail: `deployer identity ${dossier.deployment.deployer.identity} present`,
            }
          : { status: "missing", detail: "deployment.deployer.identity is absent" };
      case "deployment.outcome": {
        if (!dossier.deployment) {
          return { status: "missing", detail: "deployment.outcome is absent" };
        }
        const status = dossier.deployment.outcome.status;
        if (status === "PENDING") return { status: "unknown", detail: "deployment outcome is PENDING" };
        if (status !== "SUCCEEDED") {
          return { status: "missing", detail: `deployment outcome is ${status}` };
        }
        if (!deploymentOutcomeOk) {
          return { status: "missing", detail: "deployment outcome observedAt predates deployedAt" };
        }
        return { status: "satisfied", detail: "deployment outcome SUCCEEDED and observed" };
      }
      case "sensitivity.manifest":
        if (!dossier.sensitivity) {
          return { status: "missing", detail: "sensitivity manifest is absent" };
        }
        return sensitivityOk
          ? { status: "satisfied", detail: "sensitivity manifest verified" }
          : { status: "missing", detail: "sensitivity manifest failed verification" };
      case "customer.acceptance": {
        const acceptance = dossier.customerAcceptance;
        if (!acceptance) return { status: "missing", detail: "customerAcceptance is absent" };
        if (acceptance.status === "ACCEPTED") {
          if (acceptance.acceptedBy && acceptance.acceptedAt && acceptance.reference) {
            return {
              status: "satisfied",
              detail: `accepted by ${acceptance.acceptedBy} (${acceptance.reference})`,
            };
          }
          return {
            status: "missing",
            detail: "ACCEPTED requires acceptedBy, acceptedAt and reference",
          };
        }
        if (acceptance.status === "PENDING") {
          return { status: "unknown", detail: "customer acceptance is PENDING" };
        }
        if (acceptance.status === "DECLINED") {
          return { status: "missing", detail: "customer acceptance is DECLINED" };
        }
        if (acceptance.reviewer && acceptance.reason) {
          return {
            status: "not_applicable",
            detail: `not required: reviewer ${acceptance.reviewer}; reason ${acceptance.reason}`,
          };
        }
        return {
          status: "missing",
          detail: "NOT_REQUIRED requires reviewer and reason",
          integrityFail: true,
        };
      }
      case "chain.checkpoint":
        if (!dossier.chain) return { status: "missing", detail: "chain.checkpoint is absent" };
        return chainOk
          ? { status: "satisfied", detail: "ledger and checkpoint verified" }
          : { status: "missing", detail: "chain/checkpoint verification failed" };
      case "chain.anchor":
        if (options.anchor === undefined) {
          return {
            status: "missing",
            detail: "no external anchor supplied; truncation resistance is not established",
          };
        }
        return truncationResistant
          ? {
              status: "satisfied",
              detail: "external anchor verified and bound to the chain checkpoint and release digest",
            }
          : { status: "missing", detail: "external anchor failed verification" };
      case "deployment.instance":
        if (!deploymentSummary) {
          return { status: "missing", detail: "no deployed-instance receipt supplied" };
        }
        return deploymentSummary.verified
          ? {
              status: "satisfied",
              detail: `deployment receipt ${deploymentSummary.receiptId} binds instance ${deploymentSummary.instanceId} in ${deploymentSummary.environment}`,
            }
          : { status: "missing", detail: "deployed-instance receipt failed verification" };
      case "deployment.observed": {
        if (!deploymentSummary) {
          return { status: "missing", detail: "no deployed-instance receipt supplied" };
        }
        if (!deploymentSummary.verified) {
          return { status: "missing", detail: "deployed-instance receipt failed verification" };
        }
        if (deploymentSummary.status === "PENDING") {
          return { status: "unknown", detail: "deployment result is PENDING; not observed" };
        }
        if (!deploymentSummary.deployed) {
          return {
            status: "missing",
            detail:
              deploymentSummary.status === "FAILED"
                ? "deployment observed result is FAILED"
                : "deployment observation is invalid",
          };
        }
        return { status: "satisfied", detail: "deployment observed result is SUCCEEDED" };
      }
      case "rollback.observed": {
        if (!rollbackSummary) {
          return { status: "missing", detail: "no rollback/safe-stop receipt supplied" };
        }
        if (!rollbackSummary.verified) {
          return { status: "missing", detail: "rollback/safe-stop receipt failed verification" };
        }
        if (rollbackSummary.status === "PENDING") {
          return {
            status: "unknown",
            detail: `${rollbackSummary.action} result is PENDING; not observed`,
          };
        }
        if (!rollbackSummary.succeeded) {
          return {
            status: "missing",
            detail:
              rollbackSummary.status === "FAILED"
                ? `${rollbackSummary.action} observed result is FAILED`
                : `${rollbackSummary.action} observation is invalid`,
          };
        }
        return {
          status: "satisfied",
          detail: `${rollbackSummary.action} observed result is SUCCEEDED on instance ${rollbackSummary.instanceId}`,
        };
      }
      default:
        return { status: "missing", detail: `unsupported clause id and no declaration: ${id}` };
    }
  };

  const resolveClauseRef = async (
    ref: string,
    digest: string | undefined,
  ): Promise<{ ok: boolean; detail: string }> => {
    const annex = annexById.get(ref);
    if (annex) {
      if (!annexOk.get(annex.id)) {
        return { ok: false, detail: `referenced annex ${ref} failed hash verification` };
      }
      if (digest && digest !== annex.sha256) {
        return { ok: false, detail: `declared digest does not match annex ${ref}` };
      }
      return { ok: true, detail: `annex ${ref} verified` };
    }
    if (!isSafeReleasePath(ref)) return { ok: false, detail: `invalid clause ref: ${ref}` };
    const read = await reader.read(ref);
    if (!read.ok) return { ok: false, detail: read.error };
    const actual = `sha256:${sha256Hex(read.data)}`;
    if (digest && digest !== actual) {
      return { ok: false, detail: `declared digest does not match ${ref}` };
    }
    return { ok: true, detail: `file ${ref} verified` };
  };

  const evaluateClause = async (id: string): Promise<ClauseOutcome> => {
    const declaration = dossier.clauses?.[id];
    if (declaration) {
      if (declaration.status === "not_applicable") {
        if (declaration.reviewer && declaration.reason) {
          return {
            status: "not_applicable",
            detail: `not applicable: reviewer ${declaration.reviewer}; reason ${declaration.reason}`,
          };
        }
        return {
          status: "missing",
          detail: "not_applicable declaration requires reviewer and reason",
          integrityFail: true,
        };
      }
      if (declaration.status === "unknown") {
        if (declaration.reason) {
          return { status: "unknown", detail: `unknown: ${declaration.reason}` };
        }
        return {
          status: "missing",
          detail: "unknown declaration requires a reason",
          integrityFail: true,
        };
      }
      if (declaration.ref) {
        const resolved = await resolveClauseRef(declaration.ref, declaration.digest);
        if (resolved.ok) return { status: "satisfied", detail: resolved.detail };
        return { status: "missing", detail: resolved.detail, integrityFail: true };
      }
      const builtin = evaluateBuiltin(id);
      if (builtin.status === "satisfied") return builtin;
      return {
        status: "missing",
        detail: "present declaration has no verified ref and no satisfied built-in field",
      };
    }
    return evaluateBuiltin(id);
  };

  const requiredClauses = [...(profile.required.clauses ?? [])];
  const satisfied: string[] = [];
  const missing: string[] = [];
  const unknown: string[] = [];
  const notApplicable: string[] = [];
  for (const id of requiredClauses) {
    const outcome = await evaluateClause(id);
    if (outcome.integrityFail) {
      checks.fail(`clause.${id}.declaration`, outcome.detail);
    }
    if (outcome.status === "satisfied") satisfied.push(id);
    else if (outcome.status === "not_applicable") notApplicable.push(id);
    else if (outcome.status === "unknown") unknown.push(id);
    else missing.push(id);
    checks.items.push({
      id: `clause.${id}`,
      category: "completeness",
      result:
        outcome.status === "satisfied" || outcome.status === "not_applicable" ? "PASS" : "FAIL",
      detail: outcome.detail,
    });
  }
  checks.add(
    "clauses.required",
    "completeness",
    missing.length === 0 && unknown.length === 0,
    missing.length === 0 && unknown.length === 0
      ? `${requiredClauses.length} required clause(s) satisfied or validly not applicable`
      : `missing: ${missing.join(", ") || "(none)"}; unknown: ${unknown.join(", ") || "(none)"}`,
  );

  // --- required artifacts -------------------------------------------------
  const requiredArtifacts = [...(profile.required.artifacts ?? [])];
  const presentArtifacts: string[] = [];
  const missingArtifacts: string[] = [];
  for (const id of requiredArtifacts) {
    const annex = annexById.get(id);
    const ok = Boolean(annex && annexOk.get(id));
    if (ok) presentArtifacts.push(id);
    else missingArtifacts.push(id);
    checks.items.push({
      id: `artifact.${id}`,
      category: "completeness",
      result: ok ? "PASS" : "FAIL",
      detail: annex
        ? ok
          ? `required artifact ${id} present and verified`
          : `required artifact ${id} failed hash verification`
        : `required artifact ${id} is missing`,
    });
  }
  checks.add(
    "artifacts.required",
    "completeness",
    missingArtifacts.length === 0,
    missingArtifacts.length === 0
      ? `${requiredArtifacts.length} required artifact(s) present and verified`
      : `missing required artifact(s): ${missingArtifacts.join(", ")}`,
  );

  const integrityFailed = checks.items.some(
    (check) => check.category === "integrity" && check.result === "FAIL",
  );
  const completenessFailed = checks.items.some(
    (check) => check.category === "completeness" && check.result === "FAIL",
  );
  const verified = !integrityFailed;
  const complete =
    verified &&
    !completenessFailed &&
    missing.length === 0 &&
    unknown.length === 0 &&
    missingArtifacts.length === 0;
  const errors = checks.items
    .filter((check) => check.result === "FAIL")
    .map((check) => `${check.id}: ${check.detail}`);
  const warnings = checks.items
    .filter((check) => check.result === "WARN")
    .map((check) => `${check.id}: ${check.detail}`);

  return {
    schema: RELEASE_VERIFICATION_SCHEMA,
    dossier: {
      path: options.dossierPath ?? options.dossierDir,
      schema: dossier.schema,
      releaseId: dossier.releaseId,
      releaseDigest,
    },
    profile: { profileId: profile.profileId, version: profile.version },
    verified,
    complete,
    truncationResistant,
    anchor: anchorSummary,
    ...(deploymentSummary ? { deployment: deploymentSummary } : {}),
    ...(rollbackSummary ? { rollback: rollbackSummary } : {}),
    legal_conformance: LEGAL_CONFORMANCE,
    checkedAt: new Date(nowMs).toISOString(),
    trustedTime: false,
    checks: checks.items,
    errors,
    warnings,
    clauses: {
      required: requiredClauses,
      satisfied,
      missing,
      unknown,
      not_applicable: notApplicable,
    },
    artifacts: {
      required: requiredArtifacts,
      present: presentArtifacts,
      missing: missingArtifacts,
    },
    limitations: [...LIMITATIONS],
  };
}

/**
 * Escape a dynamic value for report text: HTML-significant characters and all
 * C0/DEL control characters (including newlines) are escaped so a dossier
 * string cannot forge report lines or markup.
 */
export function escapeReleaseReportText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/[\u0000-\u001f\u007f]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** Human-readable report text; every dynamic value is escaped. JSON is authoritative. */
export function renderReleaseReportText(report: ReleaseVerificationReport): string {
  const list = (items: readonly string[]): string =>
    items.length === 0 ? "(none)" : items.map(escapeReleaseReportText).join(", ");
  const lines = [
    "Release dossier verification",
    `Dossier: ${escapeReleaseReportText(report.dossier.path)}`,
    `Release: ${escapeReleaseReportText(report.dossier.releaseId)}`,
    `Release digest: ${escapeReleaseReportText(report.dossier.releaseDigest)}`,
    `Profile: ${escapeReleaseReportText(report.profile.profileId)} v${escapeReleaseReportText(report.profile.version)}`,
    `Verified: ${report.verified ? "true" : "false"}`,
    `Complete: ${report.complete ? "true" : "false"}`,
    `Truncation resistant: ${report.truncationResistant ? "true" : "false"}`,
    `Anchor: ${
      report.anchor.supplied
        ? `${escapeReleaseReportText(report.anchor.anchorId ?? "(unnamed)")} at ${escapeReleaseReportText(report.anchor.location ?? "(unknown)")}, verified: ${report.anchor.verified ? "true" : "false"}`
        : "not supplied"
    }`,
    ...(report.deployment
      ? [
          `Deployment: ${escapeReleaseReportText(report.deployment.receiptId)} instance ${escapeReleaseReportText(report.deployment.instanceId)} status ${report.deployment.status} verified: ${report.deployment.verified ? "true" : "false"}, deployed: ${report.deployment.deployed ? "true" : "false"}`,
        ]
      : []),
    ...(report.rollback
      ? [
          `Rollback: ${escapeReleaseReportText(report.rollback.receiptId)} action ${report.rollback.action} instance ${escapeReleaseReportText(report.rollback.instanceId)} status ${report.rollback.status} verified: ${report.rollback.verified ? "true" : "false"}, observed: ${report.rollback.observed ? "true" : "false"}, succeeded: ${report.rollback.succeeded ? "true" : "false"}`,
        ]
      : []),
    `Legal conformance: ${report.legal_conformance}`,
    `Checked at: ${escapeReleaseReportText(report.checkedAt)} (trustedTime: ${report.trustedTime ? "true" : "false"})`,
    "",
    "Clauses:",
    `  satisfied: ${list(report.clauses.satisfied)}`,
    `  missing: ${list(report.clauses.missing)}`,
    `  unknown: ${list(report.clauses.unknown)}`,
    `  not_applicable: ${list(report.clauses.not_applicable)}`,
    "Artifacts:",
    `  present: ${list(report.artifacts.present)}`,
    `  missing: ${list(report.artifacts.missing)}`,
    "",
    "Checks:",
    ...report.checks.map(
      (check) =>
        `  [${check.result}] ${escapeReleaseReportText(check.id)} (${check.category}): ${escapeReleaseReportText(check.detail)}`,
    ),
    "",
    "Limitations:",
    ...report.limitations.map((limitation) => `  - ${escapeReleaseReportText(limitation)}`),
  ];
  return `${lines.join("\n")}\n`;
}
