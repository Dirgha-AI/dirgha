/**
 * tinker/serve-policy.ts — map a passing eval to a signed serving policy.
 *
 * The policy is the join between the trained run and the endpoint that will
 * serve it: it binds the admitted run receipt, the eval gate verdict and the
 * sealed dataset into one Ed25519-signed document (`dirgha.kiln-serve-policy.v1`),
 * and maps the model's labels onto Lokahi effects (`allow` / `deny` / `ask`).
 * An unmapped label or a missing prediction always resolves to `deny`.
 *
 * A policy is refused when the eval gate did not pass, when the eval report
 * or the run receipt does not bind the same dataset digest, or when the
 * receipt signature does not verify. `serve` verifies the policy signature
 * before it binds a port.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  canonicalizeJcs,
  sha256Hex,
  signManifestEd25519,
  verifyManifestEd25519,
} from "../safety/lokahi-crypto.js";
import { verifyTinkerReceipt } from "./receipt.js";
import { KILN_EVAL_REPORT_SCHEMA_VERSION, type KilnEvalReport } from "./eval-run.js";
import type { KilnDatasetManifest } from "./dataset.js";

export const KILN_SERVE_POLICY_SCHEMA_VERSION = "dirgha.kiln-serve-policy.v1" as const;

export const KILN_POLICY_EFFECTS = ["allow", "deny", "ask"] as const;
export type KilnPolicyEffect = (typeof KILN_POLICY_EFFECTS)[number];

export const KILN_POLICY_DEFAULT_EFFECT: KilnPolicyEffect = "deny";

export interface KilnServePolicyBody {
  schemaVersion: typeof KILN_SERVE_POLICY_SCHEMA_VERSION;
  policyId: string;
  issuedAt: string;
  model: {
    baseModelRevisionDigest: string;
    artifactDigest: string;
    trainingProviderId: string;
    stamp: string;
    runReceiptId: string;
    runReceiptHash: string;
  };
  datasetDigest: string;
  eval: {
    pass: boolean;
    liftPp: number;
    pValue?: number;
    reportDigest: string;
  };
  decisionMap: Record<string, KilnPolicyEffect>;
  defaultEffect: KilnPolicyEffect;
}

export interface KilnServePolicy extends KilnServePolicyBody {
  signature_algorithm?: "RFC8785-Ed25519";
  alg?: "ed25519";
  signer_key_fingerprint?: string;
  signature?: string;
}

export type KilnPolicyResult<T> =
  | ({ ok: true } & T)
  | { ok: false; reason: string; errors?: string[] };

export function isKilnPolicyEffect(value: unknown): value is KilnPolicyEffect {
  return typeof value === "string" && (KILN_POLICY_EFFECTS as readonly string[]).includes(value);
}

export function kilnPolicyBody(policy: KilnServePolicyBody): KilnServePolicyBody {
  return {
    schemaVersion: policy.schemaVersion,
    policyId: policy.policyId,
    issuedAt: policy.issuedAt,
    model: {
      baseModelRevisionDigest: policy.model.baseModelRevisionDigest,
      artifactDigest: policy.model.artifactDigest,
      trainingProviderId: policy.model.trainingProviderId,
      stamp: policy.model.stamp,
      runReceiptId: policy.model.runReceiptId,
      runReceiptHash: policy.model.runReceiptHash,
    },
    datasetDigest: policy.datasetDigest,
    eval: {
      pass: policy.eval.pass,
      liftPp: policy.eval.liftPp,
      ...(policy.eval.pValue !== undefined ? { pValue: policy.eval.pValue } : {}),
      reportDigest: policy.eval.reportDigest,
    },
    decisionMap: { ...policy.decisionMap },
    defaultEffect: policy.defaultEffect,
  };
}

export function kilnPolicyDigest(policy: KilnServePolicyBody): string {
  return `sha256:${sha256Hex(canonicalizeJcs(kilnPolicyBody(policy)))}`;
}

/** Parse an operator `--map label=effect,...` string. Fails on any bad entry. */
export function parseDecisionMap(spec: string): KilnPolicyResult<{ map: Record<string, KilnPolicyEffect> }> {
  const map: Record<string, KilnPolicyEffect> = {};
  const entries = spec
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (entries.length === 0) return { ok: false, reason: "decision_map_empty" };
  for (const entry of entries) {
    const separator = entry.indexOf("=");
    if (separator <= 0) return { ok: false, reason: `decision_map_invalid:${entry}` };
    const label = entry.slice(0, separator).trim();
    const effect = entry.slice(separator + 1).trim();
    if (label.length === 0) return { ok: false, reason: `decision_map_invalid:${entry}` };
    if (!isKilnPolicyEffect(effect)) {
      return { ok: false, reason: `decision_map_effect_invalid:${effect}` };
    }
    map[label] = effect;
  }
  return { ok: true, map };
}

export interface BuildServePolicyInput {
  runReceipt: unknown;
  runReceiptPublicKeyPem: string;
  evalReport: unknown;
  manifest: KilnDatasetManifest;
  decisionMap: Record<string, KilnPolicyEffect>;
  signingKeyPem: string;
  now?: Date;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function buildServePolicy(
  input: BuildServePolicyInput,
): KilnPolicyResult<{ policy: KilnServePolicy; policyDigest: string }> {
  const receiptCheck = verifyTinkerReceipt(input.runReceipt, input.runReceiptPublicKeyPem);
  if (!receiptCheck.valid) {
    return { ok: false, reason: `run_receipt_invalid:${receiptCheck.reason ?? "unknown"}` };
  }
  const receipt = input.runReceipt as Record<string, unknown>;
  if (!input.manifest.eval || !input.manifest.splitDigest) {
    return { ok: false, reason: "dataset_not_sealed" };
  }
  if (receipt.datasetDigest !== input.manifest.train.sha256) {
    return { ok: false, reason: "dataset_digest_mismatch" };
  }
  if (!isRecord(input.evalReport)) {
    return { ok: false, reason: "eval_report_invalid" };
  }
  const report = input.evalReport as Partial<KilnEvalReport>;
  if (report.schemaVersion !== KILN_EVAL_REPORT_SCHEMA_VERSION) {
    return { ok: false, reason: "eval_report_schema_unsupported" };
  }
  if (report.datasetDigest !== input.manifest.splitDigest) {
    return { ok: false, reason: "eval_dataset_mismatch" };
  }
  if (report.pass !== true) {
    return { ok: false, reason: "eval_gate_not_passed" };
  }
  const keys = Object.keys(input.decisionMap);
  if (keys.length === 0) return { ok: false, reason: "decision_map_empty" };
  for (const key of keys) {
    if (!isKilnPolicyEffect(input.decisionMap[key])) {
      return { ok: false, reason: `decision_map_effect_invalid:${input.decisionMap[key]}` };
    }
  }
  const issuedAt = (input.now ?? new Date()).toISOString();
  const model = {
    baseModelRevisionDigest: String(receipt.baseModelRevisionDigest ?? ""),
    artifactDigest: String(receipt.artifactDigest ?? ""),
    trainingProviderId: String(receipt.trainingProviderId ?? ""),
    stamp: String(receipt.stamp ?? ""),
    runReceiptId: String(receipt.receiptId ?? ""),
    runReceiptHash: String(receipt.hash ?? ""),
  };
  if (!model.baseModelRevisionDigest || !model.artifactDigest || !model.runReceiptId) {
    return { ok: false, reason: "run_receipt_invalid:missing_model_fields" };
  }
  const evalBlock = {
    pass: true,
    liftPp: typeof report.liftPp === "number" ? report.liftPp : 0,
    ...(typeof report.pValue === "number" ? { pValue: report.pValue } : {}),
    reportDigest: String(report.reportDigest ?? ""),
  };
  const datasetDigest = input.manifest.splitDigest;
  const policyId = `kiln-policy-${sha256Hex(
    canonicalizeJcs({ model, datasetDigest, eval: evalBlock, decisionMap: input.decisionMap }),
  ).slice(0, 12)}`;
  const body: KilnServePolicyBody = {
    schemaVersion: KILN_SERVE_POLICY_SCHEMA_VERSION,
    policyId,
    issuedAt,
    model,
    datasetDigest,
    eval: evalBlock,
    decisionMap: { ...input.decisionMap },
    defaultEffect: KILN_POLICY_DEFAULT_EFFECT,
  };
  const signed = signManifestEd25519(body as unknown as Record<string, unknown>, input.signingKeyPem);
  const policy = signed.signedManifest as unknown as KilnServePolicy;
  return { ok: true, policy, policyDigest: kilnPolicyDigest(body) };
}

export function verifyServePolicy(
  policy: unknown,
  publicKeyPem: string,
): KilnPolicyResult<{ policyDigest: string }> {
  if (!isRecord(policy)) return { ok: false, reason: "policy_invalid" };
  if (policy.schemaVersion !== KILN_SERVE_POLICY_SCHEMA_VERSION) {
    return { ok: false, reason: "policy_schema_unsupported" };
  }
  if (
    !isRecord(policy.model) ||
    typeof policy.model.artifactDigest !== "string" ||
    typeof policy.model.baseModelRevisionDigest !== "string"
  ) {
    return { ok: false, reason: "policy_invalid:model" };
  }
  if (!isRecord(policy.decisionMap) || !isRecord(policy.eval)) {
    return { ok: false, reason: "policy_invalid:fields" };
  }
  for (const effect of Object.values(policy.decisionMap)) {
    if (!isKilnPolicyEffect(effect)) return { ok: false, reason: "policy_invalid:decision_map" };
  }
  if (!isKilnPolicyEffect(policy.defaultEffect) || policy.defaultEffect !== "deny") {
    return { ok: false, reason: "policy_invalid:default_effect" };
  }
  if (policy.eval.pass !== true) return { ok: false, reason: "policy_invalid:eval_not_passed" };
  const verification = verifyManifestEd25519(policy, publicKeyPem);
  if (!verification.valid) {
    return { ok: false, reason: `policy_signature_invalid:${verification.reason ?? "unknown"}` };
  }
  return { ok: true, policyDigest: kilnPolicyDigest(policy as unknown as KilnServePolicyBody) };
}

/**
 * Resolve a model label to its policy effect. Unknown, empty or unmapped
 * labels fall back to the policy's fail-closed `deny`.
 */
export function resolvePolicyEffect(
  policy: Pick<KilnServePolicyBody, "decisionMap" | "defaultEffect">,
  label: string | null,
): { effect: KilnPolicyEffect; reason: string } {
  if (label === null || label.length === 0) {
    return { effect: policy.defaultEffect, reason: "no_label" };
  }
  if (Object.prototype.hasOwnProperty.call(policy.decisionMap, label)) {
    return { effect: policy.decisionMap[label]!, reason: "mapped" };
  }
  return { effect: policy.defaultEffect, reason: "unmapped_label" };
}
