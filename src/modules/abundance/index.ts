/**
 * Non-custodial Abundance payment module for the Dirgha module host.
 *
 * Abundance is authoritative for mandate coverage, caps and approvals. This
 * adapter only maps a payment intent to that evaluation seam and returns a
 * canonical decision plus evidence. It never signs, holds funds, executes a
 * payment, or creates/signs a Dirgha decision receipt.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { computeActionDigest } from "../../kernel/action-pipeline.js";
import { canonicalizeJcs, sha256Hex } from "../../evidence/canonical.js";
import {
  ACTION_EFFECTS,
  type ActionContext,
  type DirghaModule,
  type EvidenceBundle,
  type EvidenceReference,
  type ModuleHealth,
  type ModuleManifest,
  type VerificationResult,
} from "../contracts.js";
import type {
  AbundanceAuthorizationResponse,
  AbundanceBackend,
  AbundanceMandate,
  AbundanceSettlement,
  AbundanceSpend,
  AbundanceSpendRequest,
} from "./types.js";

export const ABUNDANCE_AUTHORIZATION_SCHEMA = "abundance.authorization/1";
export const ABUNDANCE_SETTLEMENT_SCHEMA = "abundance.settlement/1";
export const ABUNDANCE_EVIDENCE_SCHEMAS = Object.freeze([
  ABUNDANCE_AUTHORIZATION_SCHEMA,
  ABUNDANCE_SETTLEMENT_SCHEMA,
]);

export type {
  AbundanceAuthorizationResponse,
  AbundanceAuthorizationStatus,
  AbundanceBackend,
  AbundanceJsonValue,
  AbundanceMandate,
  AbundanceSettlement,
  AbundanceSettlementStatus,
  AbundanceSpend,
  AbundanceSpendRequest,
} from "./types.js";

export interface AbundanceModuleOptions {
  /** Omitted/unknown backends fail closed for spend evaluation. */
  readonly backend?: AbundanceBackend;
  readonly version?: string;
  readonly artifactDigest: string;
  readonly signatureRef: string;
  readonly platforms?: readonly string[];
  readonly source?: { readonly repository?: string; readonly commit?: string };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isDigest(value: unknown): value is string {
  return typeof value === "string" && /^sha256:[A-Za-z0-9_-]{16,}$/.test(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isAddress(value: unknown): value is string {
  return typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value);
}

/** Structural checks only; signature, coverage, caps and time remain backend-owned. */
export function isAbundanceMandate(value: unknown): value is AbundanceMandate {
  if (!isRecord(value)) return false;
  return value.version === "ap2/0.2"
    && isNonEmptyString(value.mandateId)
    && isNonEmptyString(value.entityId)
    && isAddress(value.issuer)
    && isNonEmptyString(value.agentId)
    && isAddress(value.subject)
    && isAddress(value.payee)
    && isNonEmptyString(value.asset)
    && isPositiveInteger(value.chainId)
    && isPositiveInteger(value.maxAmountMicro)
    && isAddress(value.escrow)
    && isNonEmptyString(value.purpose)
    && typeof value.issuedAt === "number" && Number.isSafeInteger(value.issuedAt)
    && typeof value.expiresAt === "number" && Number.isSafeInteger(value.expiresAt)
    && value.expiresAt > value.issuedAt
    && typeof value.nonce === "string" && /^0x[0-9a-fA-F]{64}$/.test(value.nonce);
}

function validSpend(value: unknown): value is AbundanceSpend {
  return isRecord(value)
    && typeof value.amountMinor === "number"
    && Number.isSafeInteger(value.amountMinor)
    && value.amountMinor >= 0
    && isNonEmptyString(value.currency)
    && isNonEmptyString(value.window);
}

function isApplicable(context: ActionContext): boolean {
  return context.effect === "spend"
    || context.effect === "external-commitment"
    || context.estimatedSpend !== undefined;
}

function extractMandate(context: ActionContext): {
  mandate: AbundanceMandate;
  mandateSignature?: string;
} | null {
  const container = isRecord(context.arguments)
    ? context.arguments
    : isRecord(context.mandate) ? context : null;
  if (!container || !isAbundanceMandate(container.mandate)) return null;
  return {
    mandate: container.mandate,
    ...(isNonEmptyString(container.mandateSignature)
      ? { mandateSignature: container.mandateSignature }
      : {}),
  };
}

export function abundanceEvidenceDigest(value: unknown): string {
  return `sha256:${sha256Hex(canonicalizeJcs(value))}`;
}

function authorizationEvidence(response: AbundanceAuthorizationResponse): EvidenceReference {
  return {
    type: ABUNDANCE_AUTHORIZATION_SCHEMA,
    digest: abundanceEvidenceDigest(response),
    state: "present",
  };
}

function settlementEvidence(settlement: AbundanceSettlement): EvidenceReference {
  return {
    type: ABUNDANCE_SETTLEMENT_SCHEMA,
    digest: abundanceEvidenceDigest(settlement),
    state: "present",
  };
}

function isAuthorizationResponse(value: unknown): value is AbundanceAuthorizationResponse {
  return isRecord(value)
    && value.schema === ABUNDANCE_AUTHORIZATION_SCHEMA
    && value.nonCustodial === true
    && isNonEmptyString(value.actionId)
    && isDigest(value.actionDigest)
    && ["allowed", "denied", "approval_required", "pending", "unknown"].includes(value.status as string);
}

function isSettlement(value: unknown): value is AbundanceSettlement {
  return isRecord(value)
    && value.schema === ABUNDANCE_SETTLEMENT_SCHEMA
    && value.nonCustodial === true
    && isNonEmptyString(value.actionId)
    && ["settled", "failed", "unknown"].includes(value.status as string);
}

function authorizationRequest(
  context: ActionContext,
  mandate: AbundanceMandate,
  mandateSignature?: string,
): AbundanceSpendRequest {
  if (!validSpend(context.estimatedSpend)) {
    throw new TypeError("estimatedSpend is missing or malformed");
  }
  const actionDigest = computeActionDigest(context);
  const request = {
    schema: "abundance.authorize-spend/1",
    nonCustodial: true,
    actionId: context.actionId,
    actionDigest,
    effect: context.effect,
    reversibility: context.reversibility,
    principal: context.principal,
    agent: context.agent,
    workspace: context.workspace,
    session: context.session,
    tool: context.tool,
    target: context.target,
    ...(context.arguments !== undefined ? { arguments: context.arguments } : {}),
    estimatedSpend: context.estimatedSpend,
    mandate,
    ...(mandateSignature !== undefined ? { mandateSignature } : {}),
  } as AbundanceSpendRequest;
  // Round-trip through the canonical helper so the seam cannot carry BigInt,
  // cycles, functions, non-finite numbers or other non-JSON values.
  return JSON.parse(canonicalizeJcs(request)) as AbundanceSpendRequest;
}

export function createAbundanceModule(options: AbundanceModuleOptions): DirghaModule {
  const manifest: ModuleManifest = {
    name: "abundance",
    version: options.version ?? "0.1.0",
    apiVersion: 1,
    capabilities: ["payment.authorize", "payment.evidence"],
    decisionOwnership: ["spend", "payment"],
    licenses: ["Apache-2.0"],
    platforms: options.platforms ?? ["linux-x64", "windows-x64", "macos-arm64"],
    // The adapter is pure mapping code with no custody or execution capability.
    // A sidecar declaration would imply an isolation boundary this module does
    // not itself provide; deployments must trust the injected backend instead.
    isolation: "in-process",
    resources: {
      maxRssMb: 128,
      startupBudgetMs: 5_000,
      decisionBudgetP95Ms: 1_000,
    },
    evidenceSchemas: [...ABUNDANCE_EVIDENCE_SCHEMAS],
    artifact: { digest: options.artifactDigest, signatureRef: options.signatureRef },
    ...(options.source ? { source: options.source } : {}),
  };

  return {
    manifest: () => manifest,
    init: async (): Promise<ModuleHealth> => {
      if (!options.backend) return { healthy: false, message: "Abundance backend is not configured" };
      return options.backend.health?.() ?? { healthy: true };
    },
    beforeAction: async (context, call) => {
      if (!ACTION_EFFECTS.includes(context.effect)) {
        return { decision: "INDETERMINATE", reasonCode: "ABUNDANCE_ACTION_EFFECT_INVALID" };
      }
      if (!isApplicable(context)) {
        return { decision: "ALLOW", reasonCode: "ABUNDANCE_NOT_APPLICABLE", evidenceRefs: [] };
      }

      const extracted = extractMandate(context);
      if (!extracted) {
        return { decision: "INDETERMINATE", reasonCode: "ABUNDANCE_MANDATE_MISSING_OR_MALFORMED" };
      }
      if (!validSpend(context.estimatedSpend)) {
        return { decision: "INDETERMINATE", reasonCode: "ABUNDANCE_SPEND_MISSING_OR_MALFORMED" };
      }
      if (!options.backend) {
        return { decision: "INDETERMINATE", reasonCode: "ABUNDANCE_BACKEND_UNKNOWN" };
      }

      let request: AbundanceSpendRequest;
      try {
        request = authorizationRequest(context, extracted.mandate, extracted.mandateSignature);
      } catch {
        return { decision: "INDETERMINATE", reasonCode: "ABUNDANCE_ACTION_DIGEST_FAILED" };
      }

      let response: AbundanceAuthorizationResponse;
      try {
        const value = await options.backend.authorizeSpend(request, call?.signal);
        if (!isAuthorizationResponse(value) || value.actionId !== context.actionId) {
          return { decision: "INDETERMINATE", reasonCode: "ABUNDANCE_RESPONSE_MALFORMED" };
        }
        response = value;
      } catch {
        return { decision: "INDETERMINATE", reasonCode: "ABUNDANCE_EVALUATION_FAILED" };
      }

      if (response.actionDigest !== request.actionDigest) {
        return { decision: "INDETERMINATE", reasonCode: "ABUNDANCE_ACTION_DIGEST_MISMATCH" };
      }

      const evidenceRefs = [authorizationEvidence(response)];
      if (response.status === "denied") {
        return { decision: "DENY", reasonCode: "ABUNDANCE_DENIED", evidenceRefs };
      }
      if (response.status === "approval_required" || response.status === "pending") {
        return { decision: "ESCALATE", reasonCode: "ABUNDANCE_APPROVAL_REQUIRED", evidenceRefs };
      }
      if (response.status === "unknown") {
        return { decision: "INDETERMINATE", reasonCode: "ABUNDANCE_BACKEND_UNKNOWN", evidenceRefs };
      }
      if (!isNonEmptyString(response.mandateId) || response.mandateId !== extracted.mandate.mandateId) {
        return { decision: "INDETERMINATE", reasonCode: "ABUNDANCE_MANDATE_UNBOUND", evidenceRefs };
      }

      return {
        decision: "ALLOW",
        reasonCode: "ABUNDANCE_ALLOWED",
        obligations: [{
          type: "abundance.capture-settlement-evidence",
          actionId: context.actionId,
          required: true,
        }],
        evidenceRefs,
      };
    },
    afterAction: async (context, result) => {
      if (!isApplicable(context)) {
        return { evidenceRefs: [], reasonCode: "ABUNDANCE_NOT_APPLICABLE" };
      }

      if (result.status !== "succeeded") {
        const evidence: AbundanceSettlement = {
          schema: ABUNDANCE_SETTLEMENT_SCHEMA,
          nonCustodial: true,
          actionId: context.actionId,
          status: result.status === "failed" ? "failed" : "unknown",
        };
        return {
          evidenceRefs: [settlementEvidence(evidence)],
          reasonCode: result.status === "failed" ? "ABUNDANCE_ACTION_FAILED" : "ABUNDANCE_ACTION_UNKNOWN",
          observations: [{ settlementStatus: evidence.status, settlementRef: null }],
        };
      }

      let settlement: AbundanceSettlement | null | undefined;
      try {
        settlement = options.backend?.getSettlement
          ? await options.backend.getSettlement(context.actionId)
          : undefined;
      } catch {
        settlement = undefined;
      }
      if (!isSettlement(settlement) || settlement.actionId !== context.actionId) {
        return {
          evidenceRefs: [{ type: ABUNDANCE_SETTLEMENT_SCHEMA, state: "missing" }],
          reasonCode: "ABUNDANCE_SETTLEMENT_MISSING",
          observations: [{ settlementStatus: "missing", settlementRef: null }],
        };
      }
      if (settlement.status !== "settled" || !isNonEmptyString(settlement.settlementRef)) {
        const status = settlement.status === "settled" ? "missing" : settlement.status;
        return {
          evidenceRefs: [{ type: ABUNDANCE_SETTLEMENT_SCHEMA, state: "missing" }],
          reasonCode: `ABUNDANCE_SETTLEMENT_${status.toUpperCase()}`,
          observations: [{ settlementStatus: status, settlementRef: settlement.settlementRef ?? null }],
        };
      }
      return {
        evidenceRefs: [settlementEvidence(settlement)],
        reasonCode: "ABUNDANCE_SETTLEMENT_RECORDED",
        observations: [{
          settlementStatus: settlement.status,
          settlementRef: settlement.settlementRef,
        }],
      };
    },
    verifyEvidence: async (bundle: EvidenceBundle): Promise<VerificationResult> => {
      const references = bundle.evidenceRefs.filter((reference) =>
        ABUNDANCE_EVIDENCE_SCHEMAS.includes(reference.type),
      );
      if (references.length === 0) {
        return { valid: true, reasonCode: "ABUNDANCE_NOT_APPLICABLE", checks: [] };
      }
      if (!options.backend?.verifyEvidence) {
        return { valid: false, reasonCode: "ABUNDANCE_VERIFIER_UNAVAILABLE", checks: references };
      }
      const errors = references.flatMap((reference) => {
        const problems: string[] = [];
        if (reference.state !== "present") problems.push("evidence is not present");
        if (!isDigest(reference.digest)) problems.push("evidence digest is missing or invalid");
        return problems;
      });
      if (errors.length > 0) {
        return { valid: false, reasonCode: "ABUNDANCE_EVIDENCE_INVALID", checks: references };
      }
      try {
        const valid = await options.backend.verifyEvidence(bundle);
        return {
          valid: valid === true,
          reasonCode: valid === true ? "ABUNDANCE_EVIDENCE_VERIFIED" : "ABUNDANCE_EVIDENCE_INVALID",
          checks: references,
          evidenceRefs: references,
        };
      } catch {
        return { valid: false, reasonCode: "ABUNDANCE_VERIFIER_FAILED", checks: references };
      }
    },
  };
}
