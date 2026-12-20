/**
 * Fail-closed Dirgha Lab policy and campaign-evidence module.
 *
 * This adapter evaluates action metadata only. It never contacts an instrument,
 * executes a protocol, or creates a signed decision receipt.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash } from "node:crypto";
import {
  MODULE_API_VERSION,
  validateEvidenceReference,
  type ActionContext,
  type ActionResult,
  type DirghaModule,
  type EvidenceBundle,
  type EvidenceReference,
  type ModuleHealth,
  type ModuleManifest,
  type VerificationResult,
} from "../contracts.js";

export const LAB_MODULE_VERSION = "0.1.0" as const;
export const LAB_OUTCOME_EVIDENCE_TYPE = "lab.outcome" as const;
export const LAB_CAMPAIGN_BUNDLE_SCHEMA = "dirgha.lab.campaign-bundle/1" as const;
export const LAB_CAMPAIGN_MANIFEST_SCHEMA = "dirgha.lab.campaign-manifest/1" as const;
export const LAB_CAMPAIGN_RECEIPT_SCHEMA = "dirgha.lab.campaign-receipt/1" as const;

/** Optional structural verifier seam. A thrown or non-boolean result fails closed. */
export type LabBundleVerifier = (
  bundle: EvidenceBundle,
  signal?: AbortSignal,
) => boolean | Promise<boolean>;

export interface LabModuleOptions {
  readonly verifyBundle?: LabBundleVerifier;
  readonly artifactDigest?: string;
  readonly signatureRef?: string;
  readonly platforms?: readonly string[];
  /** Explicit development-only opt-in to accept unsigned-dev campaign evidence. Default: false. */
  readonly allowUnsigned?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function isTimestamp(value: unknown): value is string {
  return isNonEmptyString(value) && !Number.isNaN(Date.parse(value));
}

function decision(
  value: "ALLOW" | "DENY" | "ESCALATE",
  reasonCode: string,
): { decision: typeof value; reasonCode: string; evidenceRefs: readonly [] } {
  return { decision: value, reasonCode, evidenceRefs: [] };
}

function physicalMetadata(context: ActionContext): {
  readonly risk?: unknown;
  readonly reversible?: unknown;
  readonly reversibility?: unknown;
} {
  const args = isRecord(context.arguments) ? context.arguments : {};
  const nested = [args.physical, args.metadata, args.effect_metadata]
    .filter(isRecord);
  const records = [args, ...nested];
  const metadata: Record<string, unknown> = {};
  for (const key of ["risk", "reversible", "reversibility"] as const) {
    for (const record of records) {
      if (Object.hasOwn(record, key)) metadata[key] = record[key];
    }
  }
  return metadata;
}

/**
 * Low-reversibility physical work and explicitly unknown/low metadata are not
 * authorized by this module. ActionContext.reversibility is authoritative when
 * optional argument metadata is absent.
 */
function unsafePhysicalMetadata(context: ActionContext): boolean {
  if (context.reversibility === "reversible") return true;
  if (context.reversibility !== "compensable" && context.reversibility !== "irreversible") {
    return true;
  }
  const metadata = physicalMetadata(context);
  if (Object.hasOwn(metadata, "risk")) {
    if (typeof metadata.risk !== "string") return true;
    if (!["moderate", "high", "critical"].includes(metadata.risk.trim().toLowerCase())) return true;
  }
  if (Object.hasOwn(metadata, "reversible") && metadata.reversible !== false) return true;
  if (Object.hasOwn(metadata, "reversibility")) {
    if (metadata.reversibility !== "compensable" && metadata.reversibility !== "irreversible") return true;
  }
  return false;
}

function beforeAction(context: ActionContext) {
  const toolId = isRecord(context.tool) && isNonEmptyString(context.tool.id)
    ? context.tool.id
    : "";

  // Safety stops bypass data-class, approval, and physical-risk gates.
  if (toolId === "lab.stop" || toolId === "lab.estop") {
    return decision("ALLOW", "LAB_SAFETY_STOP_ALLOWED");
  }

  const dataClass = isRecord(context.target) && typeof context.target.dataClass === "string"
    ? context.target.dataClass.trim().toLowerCase()
    : "";
  if (dataClass === "personal" || dataClass === "clinical") {
    return decision("DENY", "LAB_SENSITIVE_DATA_DENIED");
  }

  const args = isRecord(context.arguments) ? context.arguments : {};
  if (toolId === "lab.read" || toolId === "lab.simulate") {
    return isNonEmptyString(args.workcell_id)
      ? decision("ALLOW", "LAB_WORKCELL_BOUND")
      : decision("DENY", "LAB_WORKCELL_REQUIRED");
  }

  if (toolId === "lab.execute") {
    if (!isSha256Hex(args.protocol_sha256)) {
      return decision("DENY", "LAB_PROTOCOL_SHA256_REQUIRED");
    }
    if (!isNonEmptyString(args.instrument_id)) {
      return decision("DENY", "LAB_INSTRUMENT_REQUIRED");
    }
    if (!Array.isArray(args.sample_ids) || args.sample_ids.length === 0 ||
        !args.sample_ids.every(isNonEmptyString)) {
      return decision("DENY", "LAB_SAMPLE_IDS_REQUIRED");
    }
    if (!isNonEmptyString(args.approval_ref)) {
      return decision("DENY", "LAB_APPROVAL_REF_REQUIRED");
    }
    if (!Array.isArray(context.approvals) || context.approvals.length === 0) {
      return decision("ESCALATE", "LAB_APPROVAL_REQUIRED");
    }
    if (context.effect === "physical" && unsafePhysicalMetadata(context)) {
      return decision("DENY", "LAB_PHYSICAL_METADATA_UNSAFE");
    }
    return decision("ALLOW", "LAB_EXECUTION_APPROVED");
  }

  if (context.effect === "physical" && unsafePhysicalMetadata(context)) {
    return decision("DENY", "LAB_PHYSICAL_METADATA_UNSAFE");
  }
  if (toolId.startsWith("lab.")) {
    return decision("DENY", "LAB_UNKNOWN_TOOL_DENIED");
  }
  if (context.effect === "physical") {
    return decision("DENY", "LAB_NON_LAB_PHYSICAL_DENIED");
  }
  return decision("ALLOW", "LAB_NOT_APPLICABLE");
}

function afterAction(result: ActionResult): {
  readonly evidenceRefs: readonly EvidenceReference[];
  readonly reasonCode: string;
} {
  const refs: EvidenceReference[] = [{
    type: LAB_OUTCOME_EVIDENCE_TYPE,
    state: result.status === "succeeded"
      ? "present"
      : result.status === "failed" ? "invalid" : "missing",
  }];
  let reasonCode = "LAB_OUTCOME_RECORDED";
  if (result.outcomeRef !== undefined) {
    const errors = validateEvidenceReference(result.outcomeRef);
    if (errors.length === 0) {
      refs.push({ ...result.outcomeRef });
    } else {
      refs[0] = { type: LAB_OUTCOME_EVIDENCE_TYPE, state: "invalid" };
      reasonCode = "LAB_OUTCOME_REF_INVALID";
    }
  }
  return { evidenceRefs: refs, reasonCode };
}

/** Strict, deterministic JSON suitable for the campaign hash-chain format. */
function canonicalJson(value: unknown, ancestors = new Set<object>()): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (typeof value !== "object" || value === null) {
    throw new TypeError("campaign evidence must contain only finite JSON values");
  }
  if (ancestors.has(value)) throw new TypeError("campaign evidence must be acyclic");
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new TypeError("campaign evidence must not contain symbol keys");
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const entries: string[] = [];
      for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, String(index))) {
          throw new TypeError("campaign evidence must not contain sparse arrays");
        }
        entries.push(canonicalJson(value[index], ancestors));
      }
      return `[${entries.join(",")}]`;
    }
    if (!isRecord(value)) throw new TypeError("campaign evidence must contain plain objects");
    return `{${Object.keys(value).sort().map((key) => {
      const entry = value[key];
      if (entry === undefined) throw new TypeError("campaign evidence must not contain undefined");
      return `${JSON.stringify(key)}:${canonicalJson(entry, ancestors)}`;
    }).join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function invalid(reasonCode: string, message: string): VerificationResult {
  return { valid: false, reasonCode, checks: [{ check: reasonCode, passed: false, message }] };
}

function valid(reasonCode: string, checks: readonly unknown[]): VerificationResult {
  return { valid: true, reasonCode, checks };
}

function verifyCampaignBundle(bundle: unknown, allowUnsigned = false): VerificationResult {
  try {
    if (!isRecord(bundle)) return invalid("LAB_BUNDLE_MALFORMED", "bundle must be an object");
    if (bundle.schema !== LAB_CAMPAIGN_BUNDLE_SCHEMA) {
      return invalid("LAB_BUNDLE_SCHEMA_INVALID", "unsupported campaign bundle schema");
    }
    if (!isNonEmptyString(bundle.actionId)) {
      return invalid("LAB_BUNDLE_MALFORMED", "actionId must be a non-empty string");
    }
    if (!Array.isArray(bundle.evidenceRefs)) {
      return invalid("LAB_BUNDLE_MALFORMED", "evidenceRefs must be an array");
    }
    for (let index = 0; index < bundle.evidenceRefs.length; index += 1) {
      const errors = validateEvidenceReference(bundle.evidenceRefs[index], `evidenceRefs[${index}]`);
      if (errors.length > 0) return invalid("LAB_BUNDLE_MALFORMED", errors.join("; "));
    }

    const manifest = bundle.manifest;
    const receipt = bundle.receipt;
    if (!isRecord(manifest) || manifest.schema !== LAB_CAMPAIGN_MANIFEST_SCHEMA) {
      return invalid("LAB_MANIFEST_INVALID", "campaign manifest schema is invalid");
    }
    if (!isNonEmptyString(manifest.campaign_id) || !isNonEmptyString(manifest.workcell_id) ||
        !isNonEmptyString(manifest.agent) || !isTimestamp(manifest.created_at) ||
        !["real", "simulated"].includes(String(manifest.provenance)) ||
        !isRecord(manifest.protocol) || !isNonEmptyString(manifest.protocol.protocol_id) ||
        !isNonEmptyString(manifest.protocol.version) || !isSha256Hex(manifest.protocol.sha256)) {
      return invalid("LAB_MANIFEST_INVALID", "campaign manifest fields are incomplete or malformed");
    }
    if (!isRecord(receipt) || receipt.schema !== LAB_CAMPAIGN_RECEIPT_SCHEMA) {
      return invalid("LAB_RECEIPT_INVALID", "campaign receipt schema is invalid");
    }
    if (!isNonEmptyString(receipt.campaign_id) || !isSha256Hex(receipt.manifest_sha256) ||
        !isSha256Hex(receipt.head_hash) || !Number.isSafeInteger(receipt.last_seq) ||
        Number(receipt.last_seq) < 0 || !isTimestamp(receipt.issued_at) ||
        !["unsigned-dev", "hmac-sha256-dev", "ed25519-v1"].includes(String(receipt.scheme))) {
      return invalid("LAB_RECEIPT_INVALID", "campaign receipt fields are incomplete or malformed");
    }
    if (receipt.scheme === "unsigned-dev" ? receipt.signature !== null : !isNonEmptyString(receipt.signature)) {
      return invalid("LAB_RECEIPT_INVALID", "receipt signature does not match its scheme");
    }
    if (receipt.scheme === "unsigned-dev" && !allowUnsigned) {
      return invalid("LAB_UNSIGNED_EVIDENCE_REJECTED", "unsigned-dev evidence requires explicit allowUnsigned acceptance");
    }
    if (manifest.campaign_id !== receipt.campaign_id) {
      return invalid("LAB_CAMPAIGN_MISMATCH", "manifest and receipt campaign_id must match");
    }
    if (!Array.isArray(bundle.events)) {
      return invalid("LAB_EVENT_CHAIN_INVALID", "events must be an array");
    }
    if (!Array.isArray(bundle.artifacts) || bundle.artifacts.some((artifact) =>
      !isRecord(artifact) || !isSha256Hex(artifact.sha256))) {
      return invalid("LAB_ARTIFACTS_INVALID", "artifacts must contain SHA-256 references");
    }

    const manifestHash = sha256(canonicalJson(manifest));
    if (receipt.manifest_sha256 !== manifestHash) {
      return invalid("LAB_MANIFEST_HASH_MISMATCH", "receipt manifest_sha256 does not match manifest");
    }

    let previousHash = manifestHash;
    for (let index = 0; index < bundle.events.length; index += 1) {
      const event = bundle.events[index];
      const prefix = `events[${index}]`;
      if (!isRecord(event) || event.seq !== index || !isTimestamp(event.ts) ||
          !isNonEmptyString(event.type) || !isRecord(event.payload) ||
          !isSha256Hex(event.prev_hash) || !isSha256Hex(event.hash)) {
        return invalid("LAB_EVENT_CHAIN_INVALID", `${prefix} is malformed or out of sequence`);
      }
      if (event.prev_hash !== previousHash) {
        return invalid("LAB_EVENT_CHAIN_INVALID", `${prefix}.prev_hash does not match the prior event`);
      }
      const { hash, ...unsigned } = event;
      if (sha256(canonicalJson(unsigned)) !== hash) {
        return invalid("LAB_EVENT_HASH_MISMATCH", `${prefix}.hash does not match its content`);
      }
      previousHash = hash;
    }

    const expectedLastSeq = bundle.events.length === 0 ? 0 : bundle.events.length - 1;
    if (receipt.last_seq !== expectedLastSeq || receipt.head_hash !== previousHash) {
      return invalid("LAB_RECEIPT_CHAIN_MISMATCH", "receipt head_hash or last_seq does not match events");
    }

    return valid("LAB_EVIDENCE_VERIFIED", [
      { check: "schema", passed: true },
      { check: "campaign_match", passed: true },
      { check: "manifest_hash", passed: true },
      { check: "event_sequence", passed: true },
      { check: "event_hash_chain", passed: true },
      { check: "receipt_chain", passed: true },
    ]);
  } catch (error) {
    return invalid(
      "LAB_BUNDLE_MALFORMED",
      error instanceof Error ? error.message : "campaign evidence could not be verified",
    );
  }
}

export function createLabModule(options: LabModuleOptions = {}): DirghaModule {
  const manifest: ModuleManifest = {
    name: "lab",
    version: LAB_MODULE_VERSION,
    apiVersion: MODULE_API_VERSION,
    capabilities: [
      "lab.protocol.validate",
      "lab.action.physical",
      "lab.evidence.verify",
    ],
    decisionOwnership: ["lab.physical-policy"],
    licenses: ["Apache-2.0"],
    platforms: options.platforms ?? ["linux-x64", "windows-x64", "macos-arm64"],
    isolation: "sidecar",
    resources: {
      maxRssMb: 256,
      startupBudgetMs: 5_000,
      decisionBudgetP95Ms: 25,
    },
    evidenceSchemas: [LAB_OUTCOME_EVIDENCE_TYPE, LAB_CAMPAIGN_BUNDLE_SCHEMA],
    artifact: {
      digest: options.artifactDigest ?? `sha256:${sha256(`dirgha-lab-module:${LAB_MODULE_VERSION}`)}`,
      signatureRef: options.signatureRef ?? "lab-module-unsigned-dev",
    },
  };
  const healthy = (): ModuleHealth => ({ healthy: true });

  return {
    manifest: () => manifest,
    init: () => healthy(),
    health: () => healthy(),
    shutdown: () => undefined,
    beforeAction,
    afterAction: (_context, result) => afterAction(result),
    verifyEvidence: async (bundle, call): Promise<VerificationResult> => {
      if (!options.verifyBundle) return verifyCampaignBundle(bundle, options.allowUnsigned === true);
      try {
        const result = await options.verifyBundle(bundle, call?.signal);
        return typeof result === "boolean"
          ? result
            ? valid("LAB_CALLBACK_VERIFIED", [{ check: "verifyBundle", passed: true }])
            : invalid("LAB_CALLBACK_REJECTED", "verifyBundle rejected the campaign evidence")
          : invalid("LAB_CALLBACK_INVALID", "verifyBundle must return a boolean");
      } catch (error) {
        return invalid(
          "LAB_CALLBACK_FAILED",
          error instanceof Error ? error.message : "verifyBundle threw a non-Error value",
        );
      }
    },
  };
}
