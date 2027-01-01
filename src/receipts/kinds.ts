/**
 * Canonical receipt kind registry.
 *
 * `dirgha.receipt/v1` deliberately keeps `kind` open (`^[a-z][a-z0-9._-]*$`),
 * so every module can emit its own kind without a schema change. That
 * openness is also a hazard for offline verification: a receipt signed as
 * `pay.spend.decision` whose payload is actually a Guard decision would pass
 * the signature check and be reported as verified with the wrong meaning.
 *
 * This registry names every kind Dirgha's security plane emits in this tree,
 * records the payload marker each kind commits to, and gives the verifier a
 * kind-specific summary. A registered kind whose payload does not carry its
 * own marker is rejected (`kind_payload_mismatch`); unregistered kinds keep
 * raw-envelope verification so third-party kinds are not broken.
 *
 * Marker strings are literals here (not imports) so this module stays free of
 * cycles with the emitters that import `receipts/receipt.ts`. Tests assert
 * every literal equals the exported constant.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { isRecord } from "./canonical.js";

/** `src/safety/guard/types.ts` — GUARD_DECISION_LOG_SCHEMA. */
const GUARD_DECISION_LOG_SCHEMA = "dirgha.guard.decision-log.v1";
/** `src/security/findings-to-rule.ts` — GUARD_RULE_PROPOSAL_SCHEMA. */
const GUARD_RULE_PROPOSAL_SCHEMA = "dirgha.guard.rule-proposal.v1";
/** `src/pay/types.ts` — SPEND_RECEIPT_PAYLOAD_SCHEMA. */
const SPEND_RECEIPT_PAYLOAD_SCHEMA = "dirgha.pay.spend-receipt-payload/v1";
/** `src/appsec/heal.ts` — APPSEC_HEAL_PROPOSAL_SCHEMA. */
const APPSEC_HEAL_PROPOSAL_SCHEMA = "dirgha.appsec.heal-proposal.v1";
/** `src/redteam/campaign.ts` — CAMPAIGN_RECEIPT_SCHEMA. */
const CAMPAIGN_RECEIPT_SCHEMA = "dirgha.redteam.campaign-receipt/1";
/** `src/redteam/scope.ts` — REDTEAM_SCOPE_SCHEMA. */
const REDTEAM_SCOPE_SCHEMA = "dirgha.redteam.scope/1";
/** `src/redteam/archive.ts` — ARCHIVE_ENTRY_SCHEMA. */
const ARCHIVE_ENTRY_SCHEMA = "dirgha.redteam.archive-entry/1";
/** `src/mail/types.ts` — MAIL_RECEIPT_PAYLOAD_SCHEMA. */
const MAIL_RECEIPT_PAYLOAD_SCHEMA = "dirgha.mail.send-receipt-payload/v1";
/** `src/jobs/schema.ts` — JOB_EXECUTION_RECEIPT_SCHEMA. */
const JOB_EXECUTION_RECEIPT_SCHEMA = "dirgha.job.execution-receipt/v1";
/** `src/jobs/schema.ts` — JOB_VERIFICATION_RECEIPT_SCHEMA. */
const JOB_VERIFICATION_RECEIPT_SCHEMA = "dirgha.job.verification-receipt/v1";
/** `src/verify/evidence.ts` — VERIFY_EVIDENCE_SCHEMA. */
const VERIFY_EVIDENCE_SCHEMA = "dirgha.verify-evidence/1";
/** `crates/dirgha-run/src/receipt.rs` — INFERENCE_RECEIPT_SCHEMA. */
const INFERENCE_RECEIPT_SCHEMA = "dirgha.inference/v1";
/** `src/pr/receipt.ts` — PR_REVIEW_RECEIPT_SCHEMA. */
const PR_REVIEW_RECEIPT_SCHEMA = "dirgha.pr.review-receipt/v1";
/** `src/pr/receipt.ts` — PR_MERGE_DECISION_SCHEMA. */
const PR_MERGE_DECISION_SCHEMA = "dirgha.pr.merge-decision/v1";
/** `src/pr/receipt.ts` — PR_DOSSIER_SCHEMA. */
const PR_DOSSIER_SCHEMA = "dirgha.pr.dossier/v1";
/** `src/db/receipt.ts` — DB_MIGRATION_SCHEMA. */
const DB_MIGRATION_SCHEMA = "dirgha.db.migration/v1";
/** `src/serving/receipt.ts` — SERVING_BENCHMARK_SCHEMA. */
const SERVING_BENCHMARK_SCHEMA = "dirgha.serve.benchmark/v1";

/** Kind used for the signed `dirgha.guard.decision-log.head.v1` pin file. */
export const GUARD_DECISION_LOG_HEAD_KIND = "guard.decision-log.head" as const;

export interface ReceiptKindSummary {
  kind: string;
  title: string;
  summary: Record<string, unknown>;
}

interface ReceiptKindSpec {
  kind: string;
  title: string;
  /**
   * Payload predicate for kinds that commit to a marker. Absent on summary-only
   * kinds (legacy `decision`/`audit`/`run-record`) whose historic payloads are
   * free-form; those keep signature-only verification.
   */
  matches?: (payload: Record<string, unknown>) => boolean;
  summarize: (payload: Record<string, unknown>) => Record<string, unknown>;
}

function pick(
  payload: Record<string, unknown>,
  fields: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (payload[field] !== undefined) out[field] = payload[field];
  }
  return out;
}

function hasSourceSchema(payload: Record<string, unknown>, schema: string): boolean {
  return payload.source_schema === schema;
}

const KIND_SPECS: readonly ReceiptKindSpec[] = [
  {
    kind: "guard.decision",
    title: "Guard policy decision",
    matches: (payload) => hasSourceSchema(payload, GUARD_DECISION_LOG_SCHEMA),
    summarize: (payload) => ({
      ...pick(payload, [
        "module",
        "verdict",
        "requires_approval",
        "decisive_rule_id",
        "policy_version",
        "action_digest",
      ]),
      ...(Array.isArray(payload.rule_ids) ? { rule_count: payload.rule_ids.length } : {}),
    }),
  },
  {
    kind: "guard.rule-approved",
    title: "Guard rule approved",
    matches: (payload) =>
      hasSourceSchema(payload, GUARD_RULE_PROPOSAL_SCHEMA) && payload.event === "approved",
    summarize: (payload) => ({
      ...pick(payload, [
        "proposal_id",
        "rule_id",
        "effect",
        "approval_id",
        "approval_receipt_ref",
      ]),
      event: payload.event,
    }),
  },
  {
    kind: "guard.rule-applied",
    title: "Guard rule applied",
    matches: (payload) =>
      hasSourceSchema(payload, GUARD_RULE_PROPOSAL_SCHEMA) && payload.event === "applied",
    summarize: (payload) => ({
      ...pick(payload, [
        "proposal_id",
        "rule_id",
        "effect",
        "approval_id",
        "approval_receipt_ref",
        "applied",
        "rules_file_sha256_before",
        "rules_file_sha256_after",
      ]),
      event: payload.event,
    }),
  },
  {
    kind: "pay.spend.decision",
    title: "Pay spend decision (pre-settlement)",
    matches: (payload) =>
      hasSourceSchema(payload, SPEND_RECEIPT_PAYLOAD_SCHEMA) && !("outcome" in payload),
    summarize: (payload) => ({
      ...pick(payload, [
        "module",
        "intent_digest",
        "amount",
        "currency",
        "counterparty",
        "verdict",
        "requires_approval",
        "approval_status",
      ]),
    }),
  },
  {
    kind: "pay.spend.outcome",
    title: "Pay spend outcome (post-settlement)",
    matches: (payload) =>
      hasSourceSchema(payload, SPEND_RECEIPT_PAYLOAD_SCHEMA) && "outcome" in payload,
    summarize: (payload) => ({
      ...pick(payload, [
        "module",
        "intent_digest",
        "amount",
        "currency",
        "counterparty",
        "verdict",
        "approval_status",
        "outcome",
      ]),
    }),
  },
  {
    kind: "heal.proposed",
    title: "AppSec heal proposal",
    matches: (payload) =>
      hasSourceSchema(payload, APPSEC_HEAL_PROPOSAL_SCHEMA) && payload.event === "proposed",
    summarize: (payload) => ({
      ...pick(payload, [
        "proposal_id",
        "finding_id",
        "probe",
        "rule_id",
        "patch_sha256",
        "base_commit",
        "verification",
      ]),
      event: payload.event,
    }),
  },
  {
    kind: "heal.applied",
    title: "AppSec heal applied",
    matches: (payload) =>
      hasSourceSchema(payload, APPSEC_HEAL_PROPOSAL_SCHEMA) && payload.event === "applied",
    summarize: (payload) => ({
      ...pick(payload, [
        "proposal_id",
        "finding_id",
        "probe",
        "rule_id",
        "patch_sha256",
        "base_commit",
        "applied",
        "approval_id",
        "approval_receipt_ref",
      ]),
      event: payload.event,
    }),
  },
  {
    kind: "redteam.campaign",
    title: "Red-team campaign stage",
    matches: (payload) => payload.schema === CAMPAIGN_RECEIPT_SCHEMA,
    summarize: (payload) => ({
      ...pick(payload, [
        "campaign_id",
        "scope_id",
        "stage",
        "seq",
        "status",
        "summary",
        "reason",
        "started_at",
        "finished_at",
      ]),
    }),
  },
  {
    kind: "redteam.scope",
    title: "Red-team signed scope",
    matches: (payload) => payload.schema === REDTEAM_SCOPE_SCHEMA,
    summarize: (payload) => ({
      ...pick(payload, ["scope_id", "issued_at", "expires_at"]),
      ...(Array.isArray(payload.targets) ? { target_count: payload.targets.length } : {}),
    }),
  },
  {
    kind: "redteam.archive",
    title: "Red-team self-modification archive entry",
    matches: (payload) => payload.schema === ARCHIVE_ENTRY_SCHEMA,
    summarize: (payload) => ({
      ...pick(payload, [
        "entryId",
        "sequence",
        "event",
        "kind",
        "title",
        "patchSha256",
        "status",
        "referenceEntryId",
        "score",
        "scoreDelta",
        "rollbackOf",
        "recordedAt",
      ]),
    }),
  },
  {
    kind: "mail.send.decision",
    title: "Mail send decision (pre-delivery)",
    matches: (payload) =>
      hasSourceSchema(payload, MAIL_RECEIPT_PAYLOAD_SCHEMA) && !("outcome" in payload),
    summarize: (payload) => ({
      ...pick(payload, [
        "module",
        "intent_digest",
        "workspace_id",
        "recipient",
        "subject",
        "body_digest",
        "purpose",
        "verdict",
        "requires_approval",
        "approval_status",
      ]),
      ...(Array.isArray(payload.attachment_digests)
        ? { attachment_count: payload.attachment_digests.length }
        : {}),
    }),
  },
  {
    kind: "mail.send.outcome",
    title: "Mail send outcome (post-delivery)",
    matches: (payload) =>
      hasSourceSchema(payload, MAIL_RECEIPT_PAYLOAD_SCHEMA) && "outcome" in payload,
    summarize: (payload) => ({
      ...pick(payload, [
        "module",
        "intent_digest",
        "workspace_id",
        "recipient",
        "subject",
        "verdict",
        "approval_status",
        "outcome",
      ]),
    }),
  },
  {
    kind: "job.execution",
    title: "Job execution receipt",
    matches: (payload) => payload.schema === JOB_EXECUTION_RECEIPT_SCHEMA,
    summarize: (payload) => ({
      ...pick(payload, [
        "job_id",
        "milestone_id",
        "terms_digest",
        "worker_principal_id",
        "worker_party_type",
        "artifact_digest",
        "result",
        "started_at",
        "ended_at",
      ]),
      ...(Array.isArray(payload.authorized_tools)
        ? { authorized_tool_count: payload.authorized_tools.length }
        : {}),
    }),
  },
  {
    kind: "job.verification",
    title: "Job verification receipt",
    matches: (payload) => payload.schema === JOB_VERIFICATION_RECEIPT_SCHEMA,
    summarize: (payload) => ({
      ...pick(payload, [
        "job_id",
        "milestone_id",
        "terms_digest",
        "execution_receipt_digest",
        "decision",
        "verifier_principal_id",
        "verified_at",
      ]),
      ...(Array.isArray(payload.reasons) ? { reason_count: payload.reasons.length } : {}),
    }),
  },
  {
    kind: "verify.attempt",
    title: "Verify acceptance evidence",
    matches: (payload) => payload.source_schema === VERIFY_EVIDENCE_SCHEMA,
    summarize: (payload) => ({
      ...pick(payload, [
        "goal",
        "accept_command",
        "outcome",
        "verified",
        "reason",
      ]),
      ...(Array.isArray(payload.attempts)
        ? { attempt_count: payload.attempts.length }
        : {}),
    }),
  },
  {
    kind: "pr.review",
    title: "PR review receipt",
    matches: (payload) => payload.schema === PR_REVIEW_RECEIPT_SCHEMA,
    summarize: (payload) => ({
      ...pick(payload, ["repo", "base", "head", "head_sha", "diff_sha256", "artifact_sha256", "cost_usd"]),
      ...(isRecord(payload.findings)
        ? { findings_total: payload.findings.total, open_high: payload.findings.open_high }
        : {}),
      ...(isRecord(payload.reviewer)
        ? { reviewer: payload.reviewer.name, model: payload.reviewer.model }
        : {}),
    }),
  },
  {
    kind: "pr.merge.decision",
    title: "PR merge decision",
    matches: (payload) => payload.schema === PR_MERGE_DECISION_SCHEMA,
    summarize: (payload) => ({
      ...pick(payload, ["repo", "pr", "head_sha", "base", "verdict", "approver"]),
      ...(Array.isArray(payload.gates)
        ? {
            gates: payload.gates.length,
            failed_gates: payload.gates.filter((gate) => isRecord(gate) && gate.status === "fail").length,
          }
        : {}),
      ...(Array.isArray(payload.reasons) ? { reason_count: payload.reasons.length } : {}),
    }),
  },
  {
    kind: "pr.dossier",
    title: "PR dossier",
    matches: (payload) => payload.schema === PR_DOSSIER_SCHEMA,
    summarize: (payload) => ({
      ...pick(payload, [
        "repo",
        "pr",
        "head_sha",
        "verdict",
        "review_receipt_sha256",
        "merge_decision_receipt_sha256",
        "plan_sha256",
      ]),
      ...(Array.isArray(payload.evidence) ? { evidence_count: payload.evidence.length } : {}),
    }),
  },
  {
    kind: "db.migration",
    title: "Store migration (sqlite→postgres)",
    matches: (payload) => payload.schema === DB_MIGRATION_SCHEMA,
    summarize: (payload) => pick(payload, ["migration", "dry_run", "diff", "verification"]),
  },
  {
    kind: "serve.benchmark",
    title: "Serving throughput and cost benchmark",
    matches: (payload) => payload.schema === SERVING_BENCHMARK_SCHEMA,
    summarize: (payload) => ({
      ...pick(payload, [
        "benchmark_id",
        "model",
        "quantisation",
        "config_digest",
        "endpoint",
      ]),
      ...(isRecord(payload.batching)
        ? {
            concurrency: payload.batching.concurrency,
            max_num_seqs: payload.batching.max_num_seqs,
          }
        : {}),
      ...(isRecord(payload.hardware) && isRecord(payload.hardware.gpu)
        ? { gpu: payload.hardware.gpu.model, gpu_count: payload.hardware.gpu.count }
        : {}),
      ...(isRecord(payload.metrics) && isRecord(payload.metrics.throughput)
        ? {
            output_tokens_per_second: payload.metrics.throughput.output_tokens_per_second,
            requests_per_second: payload.metrics.throughput.requests_per_second,
          }
        : {}),
    }),
  },
  {
    kind: "inference.generation",
    title: "Inference generation receipt",
    matches: (payload) => payload.schema === INFERENCE_RECEIPT_SCHEMA,
    summarize: (payload) =>
      pick(payload, [
        "request_id",
        "output_digest",
        "determinism_hash",
        "finish_reason",
        "output_tokens",
      ]),
  },
  {
    kind: GUARD_DECISION_LOG_HEAD_KIND,
    title: "Guard decision-log head pin",
    summarize: (payload) => pick(payload, ["count", "head", "issued_at"]),
  },
  {
    kind: "decision",
    title: "Decision",
    summarize: (payload) => pick(payload, ["action_id", "decision", "reason_code", "issuer"]),
  },
  {
    kind: "audit",
    title: "Audit entry",
    summarize: (payload) => pick(payload, ["audit_id", "audit_kind", "ts", "session_id"]),
  },
  {
    kind: "run-record",
    title: "Run record",
    summarize: (payload) => pick(payload, ["run_id", "task_id", "score", "head_hash"]),
  },
];

const SPECS_BY_KIND = new Map(KIND_SPECS.map((spec) => [spec.kind, spec]));

/** Every receipt kind this tree emits plus the head-pin artifact kind. */
export const CANONICAL_RECEIPT_KINDS: readonly string[] = KIND_SPECS.map(
  (spec) => spec.kind,
);

/**
 * Fail-closed kind/payload binding check for a canonical receipt or head pin.
 * Returns `null` when the kind is unknown or summary-only, and
 * `kind_payload_mismatch` when a registered kind's payload lacks its marker.
 */
export function receiptKindBindingError(
  kind: unknown,
  payload: unknown,
): string | null {
  if (typeof kind !== "string" || !isRecord(payload)) return null;
  const spec = SPECS_BY_KIND.get(kind);
  if (!spec || spec.matches === undefined) return null;
  return spec.matches(payload) ? null : "kind_payload_mismatch";
}

/** Kind-specific, non-secret summary. `null` for unregistered kinds. */
export function summarizeReceiptKind(
  kind: unknown,
  payload: unknown,
): ReceiptKindSummary | null {
  if (typeof kind !== "string" || !isRecord(payload)) return null;
  const spec = SPECS_BY_KIND.get(kind);
  if (!spec) return null;
  return { kind: spec.kind, title: spec.title, summary: spec.summarize(payload) };
}

/** True when `kind` is a kind this tree knows how to describe. */
export function isKnownReceiptKind(kind: unknown): boolean {
  return typeof kind === "string" && SPECS_BY_KIND.has(kind);
}
