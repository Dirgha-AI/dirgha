/**
 * Versioned Lokahi policy module for the Dirgha module host.
 *
 * The adapter maps Dirgha ActionContext to AuthZEN Access Evaluation and maps
 * the response back to the four canonical decisions. Lokahi remains the
 * deterministic policy authority; this module never executes the action.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash } from "node:crypto";
import { canonicalizeJcs } from "../../safety/lokahi-crypto.js";
import { computeActionDigest } from "../../kernel/action-pipeline.js";
import type {
  ActionContext,
  ActionResult,
  Decision,
  DirghaModule,
  EvidenceBundle,
  ModuleHealth,
  ModuleManifest,
  VerificationResult,
} from "../index.js";
import type {
  AuthZenEvaluationRequest,
  AuthZenEvaluationResponse,
} from "./authzen.js";

export const LOKAHI_EVIDENCE_SCHEMA = "lokahi.evidence/1";

export interface LokahiBackend {
  health?(): ModuleHealth | Promise<ModuleHealth>;
  evaluate(
    request: AuthZenEvaluationRequest,
    signal?: AbortSignal,
  ): Promise<AuthZenEvaluationResponse> | AuthZenEvaluationResponse;
  getReceipt?(actionId: string): Promise<unknown> | unknown;
  verifyEvidence?(bundle: EvidenceBundle): Promise<boolean> | boolean;
}

export interface LokahiModuleOptions {
  readonly backend: LokahiBackend;
  readonly version?: string;
  readonly artifactDigest: string;
  readonly signatureRef: string;
  readonly platforms?: readonly string[];
  readonly source?: { readonly repository?: string; readonly commit?: string };
}

function mapLokahiResponse(response: AuthZenEvaluationResponse, actionDigest: string): Decision {
  const reportedDigest = response.context.action_digest;
  if (typeof reportedDigest === "string" && reportedDigest !== actionDigest) {
    return "INDETERMINATE";
  }
  if (response.decision === true) {
    return typeof reportedDigest === "string" ? "ALLOW" : "INDETERMINATE";
  }

  const approvalStatus = response.context.approval_status;
  if (approvalStatus === "pending" || approvalStatus === "required" || approvalStatus === "escalated") {
    return "ESCALATE";
  }
  if (approvalStatus === "refused" || approvalStatus === "timed_out") return "DENY";

  const reasons = response.context.reasons;
  if (!Array.isArray(reasons) || reasons.length === 0) return "INDETERMINATE";
  return "DENY";
}

function digestEvidence(value: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalizeJcs(value), "utf8").digest("hex")}`;
}

export function createLokahiModule(options: LokahiModuleOptions): DirghaModule {
  const manifest: ModuleManifest = {
    name: "lokahi",
    version: options.version ?? "1.4.0",
    apiVersion: 1,
    capabilities: ["policy.evaluate", "approval.verify", "evidence.decision"],
    decisionOwnership: ["policy.evaluate"],
    licenses: ["Apache-2.0"],
    platforms: options.platforms ?? ["linux-x64", "windows-x64", "macos-arm64"],
    isolation: "sidecar",
    resources: {
      maxRssMb: 512,
      startupBudgetMs: 5_000,
      decisionBudgetP95Ms: 50,
    },
    evidenceSchemas: [LOKAHI_EVIDENCE_SCHEMA],
    artifact: { digest: options.artifactDigest, signatureRef: options.signatureRef },
    ...(options.source ? { source: options.source } : {}),
  };

  return {
    manifest: () => manifest,
    init: async () => options.backend.health?.() ?? { healthy: true },
    beforeAction: async (context, call) => {
      if (context.arguments === undefined) {
        return {
          decision: "INDETERMINATE",
          reasonCode: "LOKAHI_ARGUMENTS_MISSING",
          evidenceRefs: [],
        };
      }

      const actionDigest = computeActionDigest(context);
      const request: AuthZenEvaluationRequest = {
        subject: { type: context.principal.type ?? "workload", id: context.principal.id },
        action: { name: context.tool.id, properties: context.arguments },
        resource: { type: "tool", id: context.tool.id },
        context: {
          source: "dirgha",
          actionId: context.actionId,
          workspaceId: context.workspace.id,
          sessionId: context.session.id,
          traceId: context.session.traceId,
          jurisdiction: context.target.jurisdiction,
          dataClass: context.target.dataClass,
          effect: context.effect,
          reversibility: context.reversibility,
          estimatedSpend: context.estimatedSpend ?? null,
          policyDigest: context.policy.digest,
        },
      };

      let response: AuthZenEvaluationResponse;
      try {
        response = await options.backend.evaluate(request, call?.signal);
      } catch (error) {
        return {
          decision: "INDETERMINATE",
          reasonCode: "LOKAHI_EVALUATION_FAILED",
          evidenceRefs: [],
        };
      }

      const decision = mapLokahiResponse(response, actionDigest);
      const reasons = Array.isArray(response.context.reasons) ? response.context.reasons : [];
      return {
        decision,
        reasonCode: `LOKAHI_${decision}`,
        obligations: [],
        evidenceRefs: [{
          type: LOKAHI_EVIDENCE_SCHEMA,
          digest: digestEvidence(response),
          state: reasons.length > 0 ? "present" : "missing",
        }],
      };
    },
    afterAction: async (context: ActionContext, _result: ActionResult) => {
      if (!options.backend.getReceipt) {
        return { evidenceRefs: [], reasonCode: "LOKAHI_RECEIPT_NOT_CONFIGURED" };
      }
      const receipt = await options.backend.getReceipt(context.actionId);
      if (receipt === undefined || receipt === null) {
        return {
          evidenceRefs: [{ type: LOKAHI_EVIDENCE_SCHEMA, state: "missing" }],
          reasonCode: "LOKAHI_RECEIPT_MISSING",
        };
      }
      return {
        evidenceRefs: [{ type: LOKAHI_EVIDENCE_SCHEMA, digest: digestEvidence(receipt), state: "present" }],
        reasonCode: "LOKAHI_RECEIPT_RECORDED",
      };
    },
    verifyEvidence: async (bundle: EvidenceBundle): Promise<VerificationResult> => {
      const references = bundle.evidenceRefs.filter((reference) => reference.type === LOKAHI_EVIDENCE_SCHEMA);
      if (references.length === 0) {
        return { valid: true, reasonCode: "LOKAHI_NOT_APPLICABLE", checks: [] };
      }
      if (!options.backend.verifyEvidence) {
        return { valid: false, reasonCode: "LOKAHI_VERIFIER_UNAVAILABLE", checks: [] };
      }
      const valid = await options.backend.verifyEvidence(bundle);
      return {
        valid,
        reasonCode: valid ? "LOKAHI_EVIDENCE_VERIFIED" : "LOKAHI_EVIDENCE_INVALID",
        checks: references,
        evidenceRefs: references,
      };
    },
  };
}
