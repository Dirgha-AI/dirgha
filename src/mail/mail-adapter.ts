/**
 * Mail (Machine Mail) send adapter — the mail boundary in Dirgha's security plane.
 *
 * One flow per mail intent:
 *   1. validate the intent (recipient, subject, body/attachment digests, purpose);
 *   2. translate it to a canonical `GuardCall` (`tool: "mail_send"`,
 *      `action: "network"`, `target`: recipient) and run Guard;
 *   3. require a `mail_send` approval from the canonical approval queue and bind
 *      it to the exact intent (kind, tool/action/target, input digest, expiry);
 *   4. sign a deterministic decision receipt and persist it *before* the mail
 *      client runs, so a receipt failure refuses the send;
 *   5. hand the authorized request to the injected `MailClient` and receipt the
 *      outcome.
 *
 * There is no dedicated `mail` Guard action: a send is an outbound network
 * action, so it uses the existing `network` action exactly as the documented
 * Machine Mail contract in `docs/GUARD.md` §4 says (`tool: "mail_*"`,
 * `action: "network" | "read" | "delete"`). The approval side uses the existing
 * `mail_send` approval kind with the in-tree `mail`/`send` action shape.
 *
 * Fail closed everywhere: a gate error, missing/expired/mismatched approval,
 * receipt write failure or client failure never results in `ok: true`. The
 * module holds no credential and never delivers mail itself — the external
 * Machine Mail module stays external behind `MailClient`.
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
import {
  MAIL_DECISION_RECEIPT_KIND,
  MAIL_OUTCOME_RECEIPT_KIND,
  MAIL_RECEIPT_PAYLOAD_SCHEMA,
  type MailApprovalPolicy,
  type MailClient,
  type MailIntent,
  type MailOutcome,
  type MailReceiptPayloadSource,
  type MailResult,
} from "./types.js";

export const MAIL_MODULE = "mail" as const;
export const DEFAULT_MAIL_APPROVAL_TTL_SECONDS = 900;
/** Guard tool for a mail send; the documented Machine Mail call prefix. */
export const MAIL_GUARD_TOOL = "mail_send" as const;
/**
 * Guard action for a mail send. Guard has no mail action; sending is outbound
 * network egress and the documented Machine Mail contract already maps it to
 * `network` (see `docs/GUARD.md` §4).
 */
export const MAIL_GUARD_ACTION = "network" as const;
/** Approval action tool/kind pairing already used by `mailSendApprovalInput`. */
export const MAIL_APPROVAL_TOOL = "mail" as const;
export const MAIL_APPROVAL_ACTION = "send" as const;

export interface MailReceiptSigner {
  keyId: string;
  privateKey: CryptoKeyInput;
}

/** Persistence hook for canonical receipts (audit log, file, sink). */
export interface MailReceiptSink {
  write(
    receipt: CanonicalReceipt,
    meta: { kind: string; stage: "decision" | "outcome"; intentDigest: string },
  ): Promise<void>;
}

export interface MailAdapterOptions {
  guard: GuardEngine;
  approvals: ApprovalQueueAdapter;
  client: MailClient;
  signer: MailReceiptSigner;
  /** Optional durable sink; when omitted receipts are returned, not persisted. */
  receipts?: MailReceiptSink;
  module?: string;
  approvalTtlSeconds?: number;
  requireStepUp?: boolean;
  riskLevel?: MailApprovalPolicy["riskLevel"];
  now?: () => Date;
  newNonce?: () => string;
}

export interface RunMailOptions {
  /** Approval id that authorised this send. Required unless Guard denied. */
  approvalId?: string;
  /** Envelope timestamp override (tests / replay). Never part of the payload. */
  issuedAt?: string;
}

export interface MailAdapter {
  readonly module: string;
  readonly clientId: string;
  /** True only when the injected client delivers real mail. */
  readonly live: boolean;
  toGuardCall(intent: MailIntent): GuardCall;
  toApprovalInput(intent: MailIntent): RequestApprovalInput;
  approvalPolicy(intent: MailIntent): MailApprovalPolicy;
  run(intent: MailIntent, opts?: RunMailOptions): Promise<MailOutcome>;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function refuse(
  stage: MailOutcome["stage"],
  code: MailOutcome["code"],
  message: string,
  extra: Partial<MailOutcome> = {},
): MailOutcome {
  return {
    ok: false,
    stage,
    code,
    message,
    delivered: false,
    receipted: false,
    ...extra,
  };
}

/** Content digest of a message body: `sha256:<hex>` over its UTF-8 bytes. */
export function computeMailBodyDigest(body: string): string {
  return `sha256:${sha256Hex(body)}`;
}

/** Deterministic intent digest: the message identity, canonicalized. */
export function computeMailIntentDigest(intent: MailIntent): string {
  return `sha256:${sha256Hex(
    canonicalizeJcs({
      workspaceId: intent.workspaceId,
      recipient: intent.recipient,
      subject: intent.subject,
      bodyDigest: intent.bodyDigest,
      attachments: [...intent.attachments],
      purpose: intent.purpose,
    }),
  )}`;
}

/** Structural validation shared by the adapter and `requestMailApproval`. */
export function validateMailIntent(intent: MailIntent): string | null {
  if (!intent || typeof intent !== "object") return "intent must be an object";
  if (!str(intent.workspaceId)) return "workspaceId is required";
  if (!intent.requester || !str(intent.requester.id)) return "requester.id is required";
  const recipient = str(intent.recipient);
  if (!recipient) return "recipient is required";
  if (/\s/.test(recipient)) return "recipient must not contain whitespace";
  if (!str(intent.subject)) return "subject is required";
  if (!str(intent.bodyDigest)) return "bodyDigest is required";
  if (!Array.isArray(intent.attachments)) return "attachments must be an array of digests";
  if (intent.attachments.some((digest) => str(digest) === null)) {
    return "attachment digests must be non-empty strings";
  }
  if (!str(intent.purpose)) return "purpose is required";
  return null;
}

/**
 * Canonical Guard call for a mail send: the documented Machine Mail mapping,
 * with the message identity in masked `inputs`.
 */
export function mailGuardCall(intent: MailIntent): GuardCall {
  return {
    tool: MAIL_GUARD_TOOL,
    action: MAIL_GUARD_ACTION,
    target: intent.recipient,
    inputs: mailActionInput(intent),
    actor: intent.requester.id,
    metadata: { workspaceId: intent.workspaceId, module: MAIL_MODULE },
  };
}

/** The exact input object the approval digest and receipt bind to. */
export function mailActionInput(intent: MailIntent): Record<string, unknown> {
  return {
    recipient: intent.recipient,
    subject: intent.subject,
    bodyDigest: intent.bodyDigest,
    attachments: [...intent.attachments],
    purpose: intent.purpose,
  };
}

/** Canonical `mail_send` approval request for a mail intent. */
export function mailApprovalInput(
  intent: MailIntent,
  policy: MailApprovalPolicy,
): RequestApprovalInput {
  return {
    workspaceId: intent.workspaceId,
    kind: "mail_send",
    requester: intent.requester,
    action: {
      tool: MAIL_APPROVAL_TOOL,
      action: MAIL_APPROVAL_ACTION,
      target: intent.recipient,
      input: mailActionInput(intent),
    },
    resource: {
      summary: `Send mail to ${intent.recipient}: ${intent.subject}`,
      diffRef: null,
      contextRef: `mail:intent:${computeMailIntentDigest(intent)}`,
    },
    riskLevel: policy.riskLevel,
    stepUp: policy.stepUp,
    ttlSeconds: policy.ttlSeconds,
  };
}

/** Approval policy for a mail send; flat by default, overridable by the caller. */
export function mailApprovalPolicy(
  options: {
    ttlSeconds?: number;
    requireStepUp?: boolean;
    riskLevel?: MailApprovalPolicy["riskLevel"];
  } = {},
): MailApprovalPolicy {
  return {
    riskLevel: options.riskLevel ?? "medium",
    stepUp: options.requireStepUp ?? false,
    ttlSeconds: options.ttlSeconds ?? DEFAULT_MAIL_APPROVAL_TTL_SECONDS,
  };
}

/**
 * Deterministic receipt payload: no timestamp, nonce or random approval id
 * enters the hashed body. The approval is bound by its input digest and its
 * decision outcome only, so the same decision always produces the same bytes.
 */
export function buildMailReceiptPayload(
  source: MailReceiptPayloadSource,
): Record<string, unknown> {
  const { intent, decision, approval, module } = source;
  const payload: Record<string, unknown> = {
    source_schema: MAIL_RECEIPT_PAYLOAD_SCHEMA,
    module,
    intent_digest: computeMailIntentDigest(intent),
    workspace_id: intent.workspaceId,
    recipient: intent.recipient,
    subject: intent.subject,
    body_digest: intent.bodyDigest,
    attachment_digests: [...intent.attachments],
    purpose: intent.purpose,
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

export function createMailAdapter(options: MailAdapterOptions): MailAdapter {
  const { guard, approvals, client, signer } = options;
  const module = options.module ?? MAIL_MODULE;
  const now = options.now ?? (() => new Date());
  const newNonce = options.newNonce ?? (() => randomUUID().replace(/-/g, ""));

  const approvalPolicy = (_intent: MailIntent): MailApprovalPolicy =>
    mailApprovalPolicy({
      ...(options.approvalTtlSeconds !== undefined
        ? { ttlSeconds: options.approvalTtlSeconds }
        : {}),
      ...(options.requireStepUp !== undefined ? { requireStepUp: options.requireStepUp } : {}),
      ...(options.riskLevel !== undefined ? { riskLevel: options.riskLevel } : {}),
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

  function signOutcome(
    intent: MailIntent,
    decision: GuardDecision,
    approval: ApprovalRecord,
    outcome: string,
    issuedAt: string | undefined,
  ): CanonicalReceipt | null {
    try {
      const payload = buildMailReceiptPayload({
        intent,
        decision,
        approval,
        module,
        outcome,
      });
      return signReceipt(payload, signer.privateKey, {
        keyId: signer.keyId,
        kind: MAIL_OUTCOME_RECEIPT_KIND,
        nonce: newNonce(),
        ...(issuedAt !== undefined ? { issuedAt } : {}),
      });
    } catch {
      return null;
    }
  }

  return {
    module,
    clientId: client.id,
    live: client.live,
    toGuardCall: mailGuardCall,
    toApprovalInput: (intent) => mailApprovalInput(intent, approvalPolicy(intent)),
    approvalPolicy,
    async run(intent, runOpts = {}) {
      const invalid = validateMailIntent(intent);
      if (invalid !== null) {
        return refuse("validate", "invalid_intent", `invalid mail intent: ${invalid}`);
      }

      // 1. Gate. Any engine error is a deny, never an allow.
      const guardCall = mailGuardCall(intent);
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
        return refuse("gate", "gate_denied", decision.reason || "Guard denied the mail send", {
          decision,
        });
      }

      // 2. Approval. A mail send always needs an approved `mail_send` approval.
      const approvalId = runOpts.approvalId;
      if (!approvalId) {
        return refuse("approval", "approval_required", "A mail_send approval id is required", {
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
      if (approval.workspaceId !== intent.workspaceId) {
        return refuse(
          "approval",
          "approval_mismatch",
          "Approval workspace does not match the intent",
          { decision, approval },
        );
      }
      if (approval.kind !== "mail_send") {
        return refuse("approval", "approval_mismatch", "Approval kind is not mail_send", {
          decision,
          approval,
        });
      }
      if (
        approval.action.tool !== MAIL_APPROVAL_TOOL ||
        approval.action.action !== MAIL_APPROVAL_ACTION
      ) {
        return refuse("approval", "approval_mismatch", "Approval is not a mail/send action", {
          decision,
          approval,
        });
      }
      if (approval.action.target !== intent.recipient) {
        return refuse(
          "approval",
          "approval_mismatch",
          "Approval recipient does not match the intent",
          { decision, approval },
        );
      }
      const expectedDigest = actionInputDigest(mailActionInput(intent));
      if (approval.action.inputDigest !== expectedDigest) {
        return refuse(
          "approval",
          "approval_mismatch",
          "Approval does not match this recipient, subject, body or attachments",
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
          `Approval status is ${approval.status}; an approved mail_send is required`,
          { decision, approval },
        );
      }

      // 3. Pre-delivery decision receipt. Failure refuses before the client.
      const intentDigest = computeMailIntentDigest(intent);
      const payload = buildMailReceiptPayload({ intent, decision, approval, module });
      let receipt: CanonicalReceipt;
      try {
        receipt = signReceipt(payload, signer.privateKey, {
          keyId: signer.keyId,
          kind: MAIL_DECISION_RECEIPT_KIND,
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

      // 4. Mail client. Transport errors are a refusal, not a success.
      const request = {
        workspaceId: intent.workspaceId,
        recipient: intent.recipient,
        subject: intent.subject,
        bodyDigest: intent.bodyDigest,
        attachments: [...intent.attachments],
        purpose: intent.purpose,
        intentDigest,
        approvalId: approval.id,
      };
      let delivery: MailResult;
      try {
        delivery = await client.send(request);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const outcomeReceipt = signOutcome(
          intent,
          decision,
          approval,
          "mail_unavailable",
          runOpts.issuedAt,
        );
        const wrote = outcomeReceipt
          ? await writeReceipt(outcomeReceipt, "outcome", intentDigest)
          : false;
        return refuse("client", "mail_unavailable", `mail client unavailable: ${message}`, {
          decision,
          approval,
          receipt,
          ...(outcomeReceipt ? { outcomeReceipt } : {}),
          receipted: wrote,
        });
      }

      // 5. Outcome receipt, then the result.
      const outcome = delivery.ok ? "sent" : "refused";
      const outcomeReceipt = signOutcome(
        intent,
        decision,
        approval,
        outcome,
        runOpts.issuedAt,
      );
      const outcomeWritten = outcomeReceipt
        ? await writeReceipt(outcomeReceipt, "outcome", intentDigest)
        : false;

      if (!delivery.ok) {
        return refuse("client", "mail_refused", delivery.message, {
          decision,
          approval,
          delivery,
          receipt,
          ...(outcomeReceipt ? { outcomeReceipt } : {}),
          receipted: outcomeWritten,
        });
      }
      if (options.receipts && !outcomeWritten) {
        return refuse(
          "send",
          "outcome_receipt_unavailable",
          "delivery reported but the outcome receipt could not be persisted",
          {
            decision,
            approval,
            delivery,
            receipt,
            ...(outcomeReceipt ? { outcomeReceipt } : {}),
          },
        );
      }

      return {
        ok: true,
        stage: "send",
        code: null,
        message: delivery.simulated
          ? "Sent by the mail client (simulated; nothing delivered)"
          : "Sent by the mail client",
        // A simulated send is not a real delivery.
        delivered: !delivery.simulated,
        receipted: outcomeWritten,
        decision,
        approval,
        delivery,
        receipt,
        outcomeReceipt,
      };
    },
  };
}
