/** Campaign evidence contracts shared by lab execution and verification. */

import type { LabProvenance, LabRawArtifact } from "./index.js";

export const CAMPAIGN_MANIFEST_SCHEMA = "dirgha.lab.campaign-manifest/1" as const;
export const CAMPAIGN_RECEIPT_SCHEMA = "dirgha.lab.campaign-receipt/1" as const;
export const CAMPAIGN_BUNDLE_SCHEMA = "dirgha.lab.campaign-bundle/1" as const;
export const CAMPAIGN_SIGNATURE_SCHEMES = ["unsigned-dev", "hmac-sha256-dev", "ed25519-v1"] as const;
export type CampaignSignatureScheme = (typeof CAMPAIGN_SIGNATURE_SCHEMES)[number];

export interface CampaignManifest {
  readonly schema: typeof CAMPAIGN_MANIFEST_SCHEMA;
  readonly campaign_id: string;
  readonly protocol: {
    readonly protocol_id: string;
    readonly version: string;
    readonly sha256: string;
  };
  readonly workcell_id: string;
  readonly created_at: string;
  readonly agent: string;
  readonly provenance: LabProvenance;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface CampaignEvent {
  readonly seq: number;
  readonly ts: string;
  readonly type: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly prev_hash: string;
  readonly hash: string;
}

export interface CampaignReceipt {
  readonly schema: typeof CAMPAIGN_RECEIPT_SCHEMA;
  readonly campaign_id: string;
  readonly manifest_sha256: string;
  readonly head_hash: string;
  readonly last_seq: number;
  readonly scheme: CampaignSignatureScheme;
  readonly signature: string | null;
  readonly issued_at: string;
  /** Optional trust-store key identifier bound into the signature. */
  readonly key_id?: string;
}

export interface CampaignEvidenceBundle {
  readonly schema: typeof CAMPAIGN_BUNDLE_SCHEMA;
  readonly manifest: CampaignManifest;
  readonly events: readonly CampaignEvent[];
  readonly receipt: CampaignReceipt;
  readonly artifacts: readonly LabRawArtifact[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function isTimestamp(value: unknown): value is string {
  return isNonEmptyString(value) && !Number.isNaN(Date.parse(value));
}

export function validateCampaignManifest(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) return ["campaign manifest must be an object"];
  if (raw.schema !== CAMPAIGN_MANIFEST_SCHEMA) errors.push(`schema must be ${CAMPAIGN_MANIFEST_SCHEMA}`);
  if (!isNonEmptyString(raw.campaign_id)) errors.push("campaign_id must be a non-empty string");
  if (!isRecord(raw.protocol)) {
    errors.push("protocol must be an object");
  } else {
    if (!isNonEmptyString(raw.protocol.protocol_id)) errors.push("protocol.protocol_id must be a non-empty string");
    if (!isNonEmptyString(raw.protocol.version)) errors.push("protocol.version must be a non-empty string");
    if (!isSha256(raw.protocol.sha256)) errors.push("protocol.sha256 must be lowercase sha256 hex");
  }
  if (!isNonEmptyString(raw.workcell_id)) errors.push("workcell_id must be a non-empty string");
  if (!isTimestamp(raw.created_at)) errors.push("created_at must be an ISO timestamp");
  if (!isNonEmptyString(raw.agent)) errors.push("agent must be a non-empty string");
  if (!["real", "simulated"].includes(String(raw.provenance))) errors.push("provenance must be real or simulated");
  if (raw.metadata !== undefined && !isRecord(raw.metadata)) errors.push("metadata must be an object");
  return errors;
}

export function validateCampaignReceipt(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) return ["campaign receipt must be an object"];
  if (raw.schema !== CAMPAIGN_RECEIPT_SCHEMA) errors.push(`schema must be ${CAMPAIGN_RECEIPT_SCHEMA}`);
  if (!isNonEmptyString(raw.campaign_id)) errors.push("campaign_id must be a non-empty string");
  if (!isSha256(raw.manifest_sha256)) errors.push("manifest_sha256 must be lowercase sha256 hex");
  if (!isSha256(raw.head_hash)) errors.push("head_hash must be lowercase sha256 hex");
  if (!Number.isInteger(raw.last_seq) || Number(raw.last_seq) < 0) errors.push("last_seq must be a non-negative integer");
  if (!(CAMPAIGN_SIGNATURE_SCHEMES as readonly unknown[]).includes(raw.scheme)) errors.push("scheme is unknown");
  if (raw.signature !== null && !isNonEmptyString(raw.signature)) errors.push("signature must be a non-empty string or null");
  if (raw.scheme !== "unsigned-dev" && raw.signature === null) errors.push("signed schemes require a signature");
  if (raw.scheme === "unsigned-dev" && raw.signature !== null) errors.push("unsigned-dev signature must be null");
  if (!isTimestamp(raw.issued_at)) errors.push("issued_at must be an ISO timestamp");
  if (raw.key_id !== undefined && !isNonEmptyString(raw.key_id)) errors.push("key_id must be a non-empty string");
  return errors;
}

export function validateCampaignBundle(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) return ["campaign bundle must be an object"];
  if (raw.schema !== CAMPAIGN_BUNDLE_SCHEMA) errors.push(`schema must be ${CAMPAIGN_BUNDLE_SCHEMA}`);
  errors.push(...validateCampaignManifest(raw.manifest).map((error) => `manifest: ${error}`));
  errors.push(...validateCampaignReceipt(raw.receipt).map((error) => `receipt: ${error}`));
  if (!Array.isArray(raw.events)) {
    errors.push("events must be an array");
  } else {
    raw.events.forEach((event, index) => {
      const path = `events[${index}]`;
      if (!isRecord(event)) {
        errors.push(`${path} must be an object`);
        return;
      }
      if (event.seq !== index) errors.push(`${path}.seq must equal its array index`);
      if (!isTimestamp(event.ts)) errors.push(`${path}.ts must be an ISO timestamp`);
      if (!isNonEmptyString(event.type)) errors.push(`${path}.type must be a non-empty string`);
      if (!isRecord(event.payload)) errors.push(`${path}.payload must be an object`);
      if (!isSha256(event.prev_hash)) errors.push(`${path}.prev_hash must be lowercase sha256 hex`);
      if (!isSha256(event.hash)) errors.push(`${path}.hash must be lowercase sha256 hex`);
    });
  }
  if (!Array.isArray(raw.artifacts)) errors.push("artifacts must be an array");
  else raw.artifacts.forEach((artifact, index) => {
    if (!isRecord(artifact) || !isSha256(artifact.sha256)) errors.push(`artifacts[${index}].sha256 must be lowercase sha256 hex`);
  });
  if (isRecord(raw.manifest) && isRecord(raw.receipt) && raw.manifest.campaign_id !== raw.receipt.campaign_id) {
    errors.push("manifest and receipt campaign_id must match");
  }
  return errors;
}
