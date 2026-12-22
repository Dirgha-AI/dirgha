/**
 * Pay (Abundance) spend adapter — the spend boundary in Dirgha's security plane.
 *
 * One flow per spend intent:
 *   1. validate the intent (amount is a positive safe integer in minor units);
 *   2. translate it to a canonical `GuardCall` (`tool: "pay"`,
 *      `action: "spend"`, `target`: counterparty) and run Guard;
 *   3. require a `spend` approval from the canonical approval queue and bind it
 *      to the exact intent (kind, tool/action/target, input digest, expiry);
 *   4. sign a deterministic decision receipt and persist it *before* the rail
 *      runs, so a receipt failure refuses the spend;
 *   5. hand the authorized request to the injected `PayRailClient` and receipt
 *      the outcome.
 *
 * Fail closed everywhere: a gate error, missing/expired/mismatched approval,
 * receipt write failure or rail failure never results in `ok: true`. The
 * module holds no keys and never settles funds itself — the external Abundance
 * rail stays external behind `PayRailClient`.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { randomUUID } from "node:crypto";
import type { ApprovalQueueAdapter } from "../approvals/adapters.js";
import {
  actionInputDigest,
  type ApprovalRecord,
  type RequestApprovalInput,
} from "../approvals/model.js";
import { canonicalizeJcs, sha256Hex, type CryptoKeyInput } from "../receipts/canonical.js";
import { signReceipt } from "../receipts/receipt.js";
import type { CanonicalReceipt } from "../receipts/schema.js";
import { computeGuardActionDigest } from "../safety/guard/decision-receipt.js";
import type { GuardEngine } from "../safety/guard/engine.js";
import type { GuardCall, GuardDecision } from "../safety/guard/types.js";
import { isPositiveSafeInt, isSpendCurrency } from "../spend/policy.js";
import type {
  PayRailClient,
  PayRailResult,
  SpendApprovalPolicy,
  SpendIntent,
  SpendOutcome,
  SpendReceiptPayloadSource,
} from "./types.js";
import {
  SPEND_DECISION_RECEIPT_KIND,
  SPEND_OUTCOME_RECEIPT_KIND,
  SPEND_RECEIPT_PAYLOAD_SCHEMA,
} from "./types.js";

export const SPEND_MODULE = "pay" as const;
export const DEFAULT_SPEND_APPROVAL_TTL_SECONDS = 900;
/** Amounts at or above this (minor units) escalate to `high` risk + step-up. */
export const DEFAULT_SPEND_ESCALATION_THRESHOLD = 100_000;

export interface SpendReceiptSigner {
  keyId: string;
  privateKey: CryptoKeyInput;
}

/** Persistence hook for canonical receipts (audit log, file, sink). */
export interface SpendReceiptSink {
  write(
    receipt: CanonicalReceipt,
    meta: { kind: string; stage: "decision" | "outcome"; intentDigest: string },
  ): Promise<void>;
}

export interface SpendAdapterOptions {
  guard: GuardEngine;
  approvals: ApprovalQueueAdapter;
  rail: PayRailClient;
  signer: SpendReceiptSigner;
  /** Optional durable sink; when omitted receipts are returned, not persisted. */
  receipts?: SpendReceiptSink;
  module?: string;
  escalationThreshold?: number;
  approvalTtlSeconds?: number;
  requireStepUp?: boolean;
  now?: () => Date;
  newNonce?: () => string;
}

export interface RunSpendOptions {
  /** Approval id that authorised this spend. Required unless Guard denied. */
  approvalId?: string;
  /** Envelope timestamp override (tests / replay). Never part of the payload. */
  issuedAt?: string;
}

export interface SpendAdapter {
  readonly module: string;
  readonly railId: string;
  /** True only when the injected rail moves real funds. */
  readonly live: boolean;
  toGuardCall(intent: SpendIntent): GuardCall;
  toApprovalInput(intent: SpendIntent): RequestApprovalInput;
  approvalPolicy(intent: SpendIntent): SpendApprovalPolicy;
  run(intent: SpendIntent, opts?: RunSpendOptions): Promise<SpendOutcome>;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function refuse(
  stage: SpendOutcome["stage"],
  code: SpendOutcome["code"],
  message: string,
  extra: Partial<SpendOutcome> = {},
): SpendOutcome {
  return {
    ok: false,
    stage,
    code,
    message,
    settled: false,
    receipted: false,
    ...extra,
  };
}

/** Deterministic intent digest: the money movement, canonicalized. */
export function computeSpendIntentDigest(intent: SpendIntent): string {
  return `sha256:${sha256Hex(
    canonicalizeJcs({
      workspaceId: intent.workspaceId,
      amount: intent.amount,
      currency: intent.currency,
      counterparty: intent.counterparty,
      walletRef: intent.walletRef,
      reason: intent.reason,
      memo: intent.memo ?? null,
    }),
  )}`;
}

/** Structural validation shared by the adapter and `requestPayApproval`. */
export function validateSpendIntent(intent: SpendIntent): string | null {
  if (!intent || typeof intent !== "object") return "intent must be an object";
  if (!str(intent.workspaceId)) return "workspaceId is required";
  if (!intent.requester || !str(intent.requester.id)) return "requester.id is required";
  if (!isPositiveSafeInt(intent.amount)) {
    return "amount must be a positive safe integer in minor units";
  }
  if (!isSpendCurrency(intent.currency)) {
    return "currency must be one of usd_cents, micro_usdc, sats";
  }
  if (!str(intent.counterparty)) return "counterparty is required";
  if (!str(intent.reason)) return "reason is required";
  if (!str(intent.walletRef)) return "walletRef is required";
  return null;
}

/**
 * Canonical Guard call for a spend: the same shape the product would send for
 * any other module action, with the money movement in masked `inputs`.
 */
export function spendGuardCall(intent: SpendIntent): GuardCall {
  return {
    tool: "pay",
    action: "spend",
    target: intent.counterparty,
    inputs: {
      amount: intent.amount,
      currency: intent.currency,
      counterparty: intent.counterparty,
      reason: intent.reason,
      walletRef: intent.walletRef,
      ...(intent.memo !== undefined ? { memo: intent.memo } : {}),
    },
    actor: intent.requester.id,
    metadata: { workspaceId: intent.workspaceId, module: SPEND_MODULE },
  };
}

/** Canonical `spend` approval request for a spend intent. */
export function spendApprovalInput(
  intent: SpendIntent,
  policy: SpendApprovalPolicy,
): RequestApprovalInput {
  return {
    workspaceId: intent.workspaceId,
    kind: "spend",
    requester: intent.requester,
    action: {
      tool: "pay",
      action: "spend",
      target: intent.counterparty,
      input: spendActionInput(intent),
    },
    resource: {
      summary: `Spend ${intent.amount} ${intent.currency} to ${intent.counterparty}: ${intent.reason}`,
      diffRef: null,
      contextRef: `pay:wallet:${intent.walletRef}`,
    },
    riskLevel: policy.riskLevel,
    stepUp: policy.stepUp,
    ttlSeconds: policy.ttlSeconds,
  };
}

/** The exact input object the approval digest and receipt bind to. */
export function spendActionInput(intent: SpendIntent): Record<string, unknown> {
  return {
    amount: intent.amount,
    currency: intent.currency,
    counterparty: intent.counterparty,
    reason: intent.reason,
    walletRef: intent.walletRef,
    ...(intent.memo !== undefined ? { memo: intent.memo } : {}),
  };
}

/** Policy derived from the amount: bigger spends escalate risk and step-up. */
export function spendPolicyForAmount(
  intent: SpendIntent,
  options: { escalationThreshold?: number; ttlSeconds?: number; requireStepUp?: boolean } = {},
): SpendApprovalPolicy {
  const threshold = options.escalationThreshold ?? DEFAULT_SPEND_ESCALATION_THRESHOLD;
  const escalated = intent.amount >= threshold;
  return {
    riskLevel: escalated ? "high" : "medium",
    stepUp: (options.requireStepUp ?? false) || escalated,
    ttlSeconds: options.ttlSeconds ?? DEFAULT_SPEND_APPROVAL_TTL_SECONDS,
  };
}

/**
 * Deterministic receipt payload: no timestamp, nonce or random approval id
 * enters the hashed body. The approval is bound by its input digest and its
 * decision outcome only, so the same decision always produces the same bytes.
 */
export function buildSpendReceiptPayload(
  source: SpendReceiptPayloadSource,
): Record<string, unknown> {
  const { intent, decision, approval, module } = source;
  const payload: Record<string, unknown> = {
    source_schema: SPEND_RECEIPT_PAYLOAD_SCHEMA,
    module,
    intent_digest: computeSpendIntentDigest(intent),
    workspace_id: intent.workspaceId,
    amount: intent.amount,
    currency: intent.currency,
    counterparty: intent.counterparty,
    wallet_ref: intent.walletRef,
    reason: intent.reason,
    memo: intent.memo ?? null,
    verdict: decision.effect,
    requires_approval: decision.requiresApproval,
    rule_ids: [...decision.ruleIds].sort(),
    decisive_rule_id: decision.trace.decisiveRuleId,
    policy_version: decision.policyVersion,
    action_digest: computeGuardActionDigest(decision),
    inputs_digest: decision.trace.inputsDigest,
    trace_hash: decision.trace.traceHash,
    trace_id: decision.trace.traceId,
    approval_digest: approval ? approval.action.inputDigest : null,
    approval_kind: approval ? approval.kind : null,
    approval_status: approval ? approval.status : null,
  };
  if (source.outcome !== undefined) payload.outcome = source.outcome;
  return payload;
}

export function createSpendAdapter(options: SpendAdapterOptions): SpendAdapter {
  const { guard, approvals, rail, signer } = options;
  const module = options.module ?? SPEND_MODULE;
  const now = options.now ?? (() => new Date());
  const newNonce = options.newNonce ?? (() => randomUUID().replace(/-/g, ""));

  const approvalPolicy = (intent: SpendIntent): SpendApprovalPolicy =>
    spendPolicyForAmount(intent, {
      ...(options.escalationThreshold !== undefined
        ? { escalationThreshold: options.escalationThreshold }
        : {}),
      ...(options.approvalTtlSeconds !== undefined
        ? { ttlSeconds: options.approvalTtlSeconds }
        : {}),
      ...(options.requireStepUp !== undefined ? { requireStepUp: options.requireStepUp } : {}),
    });

  async function writeReceipt(
    receipt: CanonicalReceipt,
    stage: "decision" | "outcome",
    intentDigest: string,
  ): Promise<boolean> {
    if (!options.receipts) return false;
    try {
      await options.receipts.write(receipt, { kind: receipt.kind, stage, intentDigest });
      return true;
    } catch {
      return false;
    }
  }

  return {
    module,
    railId: rail.id,
    live: rail.live,
    toGuardCall: spendGuardCall,
    toApprovalInput: (intent) => spendApprovalInput(intent, approvalPolicy(intent)),
    approvalPolicy,
    async run(intent, runOpts = {}) {
      const invalid = validateSpendIntent(intent);
      if (invalid !== null) {
        return refuse("validate", "invalid_intent", `invalid spend intent: ${invalid}`);
      }

      // 1. Gate. Any engine error is a deny, never an allow.
      const guardCall = spendGuardCall(intent);
      let decision: GuardDecision;
      try {
        decision = guard.check(guardCall, { explain: "fails" });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        try {
          decision = guard.failClosed(
            guardCall,
            "guard.evaluation_error",
            `evaluation_error: ${message}`,
            { explain: "fails" },
          );
        } catch {
          return refuse("gate", "gate_unavailable", `guard unavailable: ${message}`);
        }
        return refuse("gate", "gate_unavailable", `guard unavailable: ${message}`, { decision });
      }
      if (decision.effect === "deny" || !decision.allowed) {
        return refuse("gate", "gate_denied", decision.reason || "Guard denied the spend", {
          decision,
        });
      }

      // 2. Approval. Spend always needs an approved `spend` approval.
      const approvalId = runOpts.approvalId;
      if (!approvalId) {
        return refuse("approval", "approval_required", "A spend approval id is required", {
          decision,
        });
      }
      let approval: ApprovalRecord | null;
      try {
        approval = await approvals.get(approvalId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return refuse(
          "approval",
          "approval_not_found",
          `approval queue unavailable: ${message}`,
          { decision },
        );
      }
      if (!approval) {
        return refuse("approval", "approval_not_found", "No approval record for that id", {
          decision,
        });
      }
      if (approval.kind !== "spend") {
        return refuse("approval", "approval_mismatch", "Approval kind is not spend", {
          decision,
          approval,
        });
      }
      if (approval.action.tool !== "pay" || approval.action.action !== "spend") {
        return refuse("approval", "approval_mismatch", "Approval is not a pay/spend action", {
          decision,
          approval,
        });
      }
      if (approval.action.target !== intent.counterparty) {
        return refuse("approval", "approval_mismatch", "Approval payee does not match the intent", {
          decision,
          approval,
        });
      }
      const expectedDigest = actionInputDigest(spendActionInput(intent));
      if (approval.action.inputDigest !== expectedDigest) {
        return refuse(
          "approval",
          "approval_mismatch",
          "Approval does not match this amount, payee or wallet",
          { decision, approval },
        );
      }
      const expiresMs = Date.parse(approval.expiresAt);
      if (!Number.isFinite(expiresMs) || expiresMs <= now().getTime()) {
        return refuse("approval", "approval_expired", "The approval window has closed", {
          decision,
          approval,
        });
      }
      if (approval.status !== "approved") {
        return refuse(
          "approval",
          "approval_not_approved",
          `Approval status is ${approval.status}; an approved spend is required`,
          { decision, approval },
        );
      }

      // 3. Pre-settlement decision receipt. Failure refuses before the rail.
      const intentDigest = computeSpendIntentDigest(intent);
      const payload = buildSpendReceiptPayload({ intent, decision, approval, module });
      let receipt: CanonicalReceipt;
      try {
        receipt = signReceipt(payload, signer.privateKey, {
          keyId: signer.keyId,
          kind: SPEND_DECISION_RECEIPT_KIND,
          nonce: newNonce(),
          ...(runOpts.issuedAt !== undefined ? { issuedAt: runOpts.issuedAt } : {}),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return refuse("receipt", "receipt_unavailable", `decision receipt failed: ${message}`, {
          decision,
          approval,
        });
      }
      const receipted = await writeReceipt(receipt, "decision", intentDigest);
      if (options.receipts && !receipted) {
        return refuse(
          "receipt",
          "receipt_unavailable",
          "decision receipt could not be persisted",
          { decision, approval, receipt },
        );
      }

      // 4. Rail. Transport errors are a refusal, not a success.
      const request = {
        workspaceId: intent.workspaceId,
        amount: intent.amount,
        currency: intent.currency,
        counterparty: intent.counterparty,
        walletRef: intent.walletRef,
        reason: intent.reason,
        memo: intent.memo ?? null,
        intentDigest,
        approvalId: approval.id,
      };
      let settlement: PayRailResult;
      try {
        settlement = await rail.authorize(request);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const outcomeReceipt = signOutcome(
          intent,
          decision,
          approval,
          module,
          "rail_unavailable",
          signer,
          newNonce,
          runOpts.issuedAt,
        );
        const wrote = outcomeReceipt
          ? await writeReceipt(outcomeReceipt, "outcome", intentDigest)
          : false;
        return refuse("rail", "rail_unavailable", `pay rail unavailable: ${message}`, {
          decision,
          approval,
          receipt,
          ...(outcomeReceipt ? { outcomeReceipt } : {}),
          receipted: wrote,
        });
      }

      // 5. Outcome receipt, then the result.
      const outcome = settlement.ok ? "authorized" : "refused";
      const outcomeReceipt = signOutcome(
        intent,
        decision,
        approval,
        module,
        outcome,
        signer,
        newNonce,
        runOpts.issuedAt,
      );
      const outcomeWritten = outcomeReceipt
        ? await writeReceipt(outcomeReceipt, "outcome", intentDigest)
        : false;

      if (!settlement.ok) {
        return refuse("rail", "rail_refused", settlement.message, {
          decision,
          approval,
          settlement,
          receipt,
          ...(outcomeReceipt ? { outcomeReceipt } : {}),
          receipted: outcomeWritten,
        });
      }
      if (options.receipts && !outcomeWritten) {
        return refuse(
          "settle",
          "outcome_receipt_unavailable",
          "settlement reported but the outcome receipt could not be persisted",
          {
            decision,
            approval,
            settlement,
            receipt,
            ...(outcomeReceipt ? { outcomeReceipt } : {}),
          },
        );
      }

      return {
        ok: true,
        stage: "settle",
        code: null,
        message: settlement.simulated
          ? "Authorized by the pay rail (simulated; no funds moved)"
          : "Authorized by the pay rail",
        // A simulated authorization is not a real settlement.
        settled: !settlement.simulated,
        receipted: outcomeWritten,
        decision,
        approval,
        settlement,
        receipt,
        outcomeReceipt,
      };
    },
  };
}

/** Best-effort outcome receipt; null when signing fails (caller stays honest). */
function signOutcome(
  intent: SpendIntent,
  decision: GuardDecision,
  approval: ApprovalRecord,
  module: string,
  outcome: string,
  signer: SpendReceiptSigner,
  newNonce: () => string,
  issuedAt: string | undefined,
): CanonicalReceipt | null {
  try {
    const payload = buildSpendReceiptPayload({ intent, decision, approval, module, outcome });
    return signReceipt(payload, signer.privateKey, {
      keyId: signer.keyId,
      kind: SPEND_OUTCOME_RECEIPT_KIND,
      nonce: newNonce(),
      ...(issuedAt !== undefined ? { issuedAt } : {}),
    });
  } catch {
    return null;
  }
}
