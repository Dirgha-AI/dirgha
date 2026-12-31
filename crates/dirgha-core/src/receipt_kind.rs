//! Canonical receipt kind registry: payload-marker binding in Rust.
//!
//! Rust mirror of `src/receipts/kinds.ts`. `dirgha.receipt/v1` keeps `kind`
//! open (`^[a-z][a-z0-9._-]*$`), so a receipt signed as `pay.spend.decision`
//! whose payload is actually a Guard decision would pass a signature-only
//! check and be reported as verified with the wrong meaning.
//!
//! This module names every kind Dirgha's security plane emits in this tree and
//! records the payload marker each kind commits to. A registered kind whose
//! payload lacks its marker is rejected with [`KIND_PAYLOAD_MISMATCH`]; an
//! unregistered kind keeps signature-only verification, so third-party kinds
//! are not broken. Summary-only kinds (`decision`, `audit`, `run-record`,
//! `guard.decision-log.head`) carry no marker because their historic payloads
//! are free-form.
//!
//! Marker strings are literals here (not imports) so this module stays free of
//! cycles with the emitters, exactly as in TS. Tests assert the literals match
//! the TS registry in `src/receipts/kinds.ts` and that the two implementations
//! agree on the shared frozen corpus.

use serde_json::{Map, Value};

/// Stable failure reason when a registered kind's payload lacks its marker.
pub const KIND_PAYLOAD_MISMATCH: &str = "kind_payload_mismatch";

/// `src/safety/guard/types.ts` — GUARD_DECISION_LOG_SCHEMA.
pub const GUARD_DECISION_LOG_SCHEMA: &str = "dirgha.guard.decision-log.v1";
/// `src/security/findings-to-rule.ts` — GUARD_RULE_PROPOSAL_SCHEMA.
pub const GUARD_RULE_PROPOSAL_SCHEMA: &str = "dirgha.guard.rule-proposal.v1";
/// `src/pay/types.ts` — SPEND_RECEIPT_PAYLOAD_SCHEMA.
pub const SPEND_RECEIPT_PAYLOAD_SCHEMA: &str = "dirgha.pay.spend-receipt-payload/v1";
/// `src/appsec/heal.ts` — APPSEC_HEAL_PROPOSAL_SCHEMA.
pub const APPSEC_HEAL_PROPOSAL_SCHEMA: &str = "dirgha.appsec.heal-proposal.v1";
/// `src/redteam/campaign.ts` — CAMPAIGN_RECEIPT_SCHEMA.
pub const CAMPAIGN_RECEIPT_SCHEMA: &str = "dirgha.redteam.campaign-receipt/1";
/// `src/redteam/scope.ts` — REDTEAM_SCOPE_SCHEMA.
pub const REDTEAM_SCOPE_SCHEMA: &str = "dirgha.redteam.scope/1";
/// `src/redteam/archive.ts` — ARCHIVE_ENTRY_SCHEMA.
pub const ARCHIVE_ENTRY_SCHEMA: &str = "dirgha.redteam.archive-entry/1";
/// `src/mail/types.ts` — MAIL_RECEIPT_PAYLOAD_SCHEMA.
pub const MAIL_RECEIPT_PAYLOAD_SCHEMA: &str = "dirgha.mail.send-receipt-payload/v1";
/// `src/jobs/schema.ts` — JOB_EXECUTION_RECEIPT_SCHEMA.
pub const JOB_EXECUTION_RECEIPT_SCHEMA: &str = "dirgha.job.execution-receipt/v1";
/// `src/jobs/schema.ts` — JOB_VERIFICATION_RECEIPT_SCHEMA.
pub const JOB_VERIFICATION_RECEIPT_SCHEMA: &str = "dirgha.job.verification-receipt/v1";
/// `src/verify/evidence.ts` — VERIFY_EVIDENCE_SCHEMA.
pub const VERIFY_EVIDENCE_SCHEMA: &str = "dirgha.verify-evidence/1";
/// `crates/dirgha-run/src/receipt.rs` — INFERENCE_RECEIPT_SCHEMA.
pub const INFERENCE_RECEIPT_SCHEMA: &str = "dirgha.inference/v1";
/// `src/pr/receipt.ts` — PR_REVIEW_RECEIPT_SCHEMA.
pub const PR_REVIEW_RECEIPT_SCHEMA: &str = "dirgha.pr.review-receipt/v1";
/// `src/pr/receipt.ts` — PR_MERGE_DECISION_SCHEMA.
pub const PR_MERGE_DECISION_SCHEMA: &str = "dirgha.pr.merge-decision/v1";
/// `src/pr/receipt.ts` — PR_DOSSIER_SCHEMA.
pub const PR_DOSSIER_SCHEMA: &str = "dirgha.pr.dossier/v1";
/// `src/db/receipt.ts` — DB_MIGRATION_SCHEMA.
pub const DB_MIGRATION_SCHEMA: &str = "dirgha.db.migration/v1";
/// `src/serving/receipt.ts` — SERVING_BENCHMARK_SCHEMA.
pub const SERVING_BENCHMARK_SCHEMA: &str = "dirgha.serve.benchmark/v1";

/// Kind used for the signed `dirgha.guard.decision-log.head.v1` pin file.
pub const GUARD_DECISION_LOG_HEAD_KIND: &str = "guard.decision-log.head";

/// Kind-specific, non-secret summary. `None` for unregistered kinds.
#[derive(Debug, Clone, PartialEq)]
pub struct ReceiptKindSummary {
    pub kind: &'static str,
    pub title: &'static str,
    pub summary: Map<String, Value>,
}

/// One registry entry. `matches` is absent on summary-only kinds.
struct ReceiptKindSpec {
    kind: &'static str,
    title: &'static str,
    matches: Option<fn(&Map<String, Value>) -> bool>,
    pick_fields: &'static [&'static str],
    counts: &'static [(&'static str, &'static str)],
}

impl ReceiptKindSpec {
    fn summarize(&self, payload: &Map<String, Value>) -> Map<String, Value> {
        let mut out = pick(payload, self.pick_fields);
        for (field, count_of) in self.counts {
            if let Some(items) = payload.get(*count_of).and_then(Value::as_array) {
                out.insert((*field).to_owned(), Value::from(items.len()));
            }
        }
        out
    }
}

fn pick(payload: &Map<String, Value>, fields: &[&str]) -> Map<String, Value> {
    let mut out = Map::new();
    for field in fields {
        if let Some(value) = payload.get(*field) {
            out.insert((*field).to_owned(), value.clone());
        }
    }
    out
}

fn string_is(payload: &Map<String, Value>, field: &str, expected: &str) -> bool {
    payload.get(field).and_then(Value::as_str) == Some(expected)
}

fn guard_decision(payload: &Map<String, Value>) -> bool {
    string_is(payload, "source_schema", GUARD_DECISION_LOG_SCHEMA)
}

fn guard_rule_approved(payload: &Map<String, Value>) -> bool {
    string_is(payload, "source_schema", GUARD_RULE_PROPOSAL_SCHEMA)
        && string_is(payload, "event", "approved")
}

fn guard_rule_applied(payload: &Map<String, Value>) -> bool {
    string_is(payload, "source_schema", GUARD_RULE_PROPOSAL_SCHEMA)
        && string_is(payload, "event", "applied")
}

fn pay_spend_decision(payload: &Map<String, Value>) -> bool {
    string_is(payload, "source_schema", SPEND_RECEIPT_PAYLOAD_SCHEMA)
        && !payload.contains_key("outcome")
}

fn pay_spend_outcome(payload: &Map<String, Value>) -> bool {
    string_is(payload, "source_schema", SPEND_RECEIPT_PAYLOAD_SCHEMA)
        && payload.contains_key("outcome")
}

fn heal_proposed(payload: &Map<String, Value>) -> bool {
    string_is(payload, "source_schema", APPSEC_HEAL_PROPOSAL_SCHEMA)
        && string_is(payload, "event", "proposed")
}

fn heal_applied(payload: &Map<String, Value>) -> bool {
    string_is(payload, "source_schema", APPSEC_HEAL_PROPOSAL_SCHEMA)
        && string_is(payload, "event", "applied")
}

fn redteam_campaign(payload: &Map<String, Value>) -> bool {
    string_is(payload, "schema", CAMPAIGN_RECEIPT_SCHEMA)
}

fn redteam_scope(payload: &Map<String, Value>) -> bool {
    string_is(payload, "schema", REDTEAM_SCOPE_SCHEMA)
}

fn redteam_archive(payload: &Map<String, Value>) -> bool {
    string_is(payload, "schema", ARCHIVE_ENTRY_SCHEMA)
}

fn mail_send_decision(payload: &Map<String, Value>) -> bool {
    string_is(payload, "source_schema", MAIL_RECEIPT_PAYLOAD_SCHEMA)
        && !payload.contains_key("outcome")
}

fn mail_send_outcome(payload: &Map<String, Value>) -> bool {
    string_is(payload, "source_schema", MAIL_RECEIPT_PAYLOAD_SCHEMA)
        && payload.contains_key("outcome")
}

fn job_execution(payload: &Map<String, Value>) -> bool {
    string_is(payload, "schema", JOB_EXECUTION_RECEIPT_SCHEMA)
}

fn job_verification(payload: &Map<String, Value>) -> bool {
    string_is(payload, "schema", JOB_VERIFICATION_RECEIPT_SCHEMA)
}

fn pr_review(payload: &Map<String, Value>) -> bool {
    string_is(payload, "schema", PR_REVIEW_RECEIPT_SCHEMA)
}

fn pr_merge_decision(payload: &Map<String, Value>) -> bool {
    string_is(payload, "schema", PR_MERGE_DECISION_SCHEMA)
}

fn pr_dossier(payload: &Map<String, Value>) -> bool {
    string_is(payload, "schema", PR_DOSSIER_SCHEMA)
}

fn db_migration(payload: &Map<String, Value>) -> bool {
    string_is(payload, "schema", DB_MIGRATION_SCHEMA)
}

fn verify_attempt(payload: &Map<String, Value>) -> bool {
    string_is(payload, "source_schema", VERIFY_EVIDENCE_SCHEMA)
}

fn inference_generation(payload: &Map<String, Value>) -> bool {
    string_is(payload, "schema", INFERENCE_RECEIPT_SCHEMA)
}

fn serve_benchmark(payload: &Map<String, Value>) -> bool {
    string_is(payload, "schema", SERVING_BENCHMARK_SCHEMA)
}

/// The registry, in the same order as `KIND_SPECS` in `src/receipts/kinds.ts`.
static KIND_SPECS: &[ReceiptKindSpec] = &[
    ReceiptKindSpec {
        kind: "guard.decision",
        title: "Guard policy decision",
        matches: Some(guard_decision),
        pick_fields: &[
            "module",
            "verdict",
            "requires_approval",
            "decisive_rule_id",
            "policy_version",
            "action_digest",
        ],
        counts: &[("rule_count", "rule_ids")],
    },
    ReceiptKindSpec {
        kind: "guard.rule-approved",
        title: "Guard rule approved",
        matches: Some(guard_rule_approved),
        pick_fields: &[
            "proposal_id",
            "rule_id",
            "effect",
            "approval_id",
            "approval_receipt_ref",
        ],
        counts: &[],
    },
    ReceiptKindSpec {
        kind: "guard.rule-applied",
        title: "Guard rule applied",
        matches: Some(guard_rule_applied),
        pick_fields: &[
            "proposal_id",
            "rule_id",
            "effect",
            "approval_id",
            "approval_receipt_ref",
            "applied",
            "rules_file_sha256_before",
            "rules_file_sha256_after",
        ],
        counts: &[],
    },
    ReceiptKindSpec {
        kind: "pay.spend.decision",
        title: "Pay spend decision (pre-settlement)",
        matches: Some(pay_spend_decision),
        pick_fields: &[
            "module",
            "intent_digest",
            "amount",
            "currency",
            "counterparty",
            "verdict",
            "requires_approval",
            "approval_status",
        ],
        counts: &[],
    },
    ReceiptKindSpec {
        kind: "pay.spend.outcome",
        title: "Pay spend outcome (post-settlement)",
        matches: Some(pay_spend_outcome),
        pick_fields: &[
            "module",
            "intent_digest",
            "amount",
            "currency",
            "counterparty",
            "verdict",
            "approval_status",
            "outcome",
        ],
        counts: &[],
    },
    ReceiptKindSpec {
        kind: "heal.proposed",
        title: "AppSec heal proposal",
        matches: Some(heal_proposed),
        pick_fields: &[
            "proposal_id",
            "finding_id",
            "probe",
            "rule_id",
            "patch_sha256",
            "base_commit",
            "verification",
        ],
        counts: &[],
    },
    ReceiptKindSpec {
        kind: "heal.applied",
        title: "AppSec heal applied",
        matches: Some(heal_applied),
        pick_fields: &[
            "proposal_id",
            "finding_id",
            "probe",
            "rule_id",
            "patch_sha256",
            "base_commit",
            "applied",
            "approval_id",
            "approval_receipt_ref",
        ],
        counts: &[],
    },
    ReceiptKindSpec {
        kind: "redteam.campaign",
        title: "Red-team campaign stage",
        matches: Some(redteam_campaign),
        pick_fields: &[
            "campaign_id",
            "scope_id",
            "stage",
            "seq",
            "status",
            "summary",
            "reason",
            "started_at",
            "finished_at",
        ],
        counts: &[],
    },
    ReceiptKindSpec {
        kind: "redteam.scope",
        title: "Red-team signed scope",
        matches: Some(redteam_scope),
        pick_fields: &["scope_id", "issued_at", "expires_at"],
        counts: &[("target_count", "targets")],
    },
    ReceiptKindSpec {
        kind: "redteam.archive",
        title: "Red-team self-modification archive entry",
        matches: Some(redteam_archive),
        pick_fields: &[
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
        ],
        counts: &[],
    },
    ReceiptKindSpec {
        kind: "mail.send.decision",
        title: "Mail send decision (pre-delivery)",
        matches: Some(mail_send_decision),
        pick_fields: &[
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
        ],
        counts: &[("attachment_count", "attachment_digests")],
    },
    ReceiptKindSpec {
        kind: "mail.send.outcome",
        title: "Mail send outcome (post-delivery)",
        matches: Some(mail_send_outcome),
        pick_fields: &[
            "module",
            "intent_digest",
            "workspace_id",
            "recipient",
            "subject",
            "verdict",
            "approval_status",
            "outcome",
        ],
        counts: &[],
    },
    ReceiptKindSpec {
        kind: "job.execution",
        title: "Job execution receipt",
        matches: Some(job_execution),
        pick_fields: &[
            "job_id",
            "milestone_id",
            "terms_digest",
            "worker_principal_id",
            "worker_party_type",
            "artifact_digest",
            "result",
            "started_at",
            "ended_at",
        ],
        counts: &[("authorized_tool_count", "authorized_tools")],
    },
    ReceiptKindSpec {
        kind: "job.verification",
        title: "Job verification receipt",
        matches: Some(job_verification),
        pick_fields: &[
            "job_id",
            "milestone_id",
            "terms_digest",
            "execution_receipt_digest",
            "decision",
            "verifier_principal_id",
            "verified_at",
        ],
        counts: &[("reason_count", "reasons")],
    },
    ReceiptKindSpec {
        kind: "verify.attempt",
        title: "Verify acceptance evidence",
        matches: Some(verify_attempt),
        pick_fields: &["goal", "accept_command", "outcome", "verified", "reason"],
        counts: &[("attempt_count", "attempts")],
    },
    ReceiptKindSpec {
        kind: "pr.review",
        title: "PR review receipt",
        matches: Some(pr_review),
        pick_fields: &[
            "repo",
            "base",
            "head",
            "head_sha",
            "diff_sha256",
            "artifact_sha256",
            "cost_usd",
        ],
        counts: &[],
    },
    ReceiptKindSpec {
        kind: "pr.merge.decision",
        title: "PR merge decision",
        matches: Some(pr_merge_decision),
        pick_fields: &["repo", "pr", "head_sha", "base", "verdict", "approver"],
        counts: &[("gates", "gates"), ("reason_count", "reasons")],
    },
    ReceiptKindSpec {
        kind: "pr.dossier",
        title: "PR dossier",
        matches: Some(pr_dossier),
        pick_fields: &[
            "repo",
            "pr",
            "head_sha",
            "verdict",
            "review_receipt_sha256",
            "merge_decision_receipt_sha256",
            "plan_sha256",
        ],
        counts: &[("evidence_count", "evidence")],
    },
    ReceiptKindSpec {
        kind: "db.migration",
        title: "Store migration (sqlite→postgres)",
        matches: Some(db_migration),
        pick_fields: &["migration", "dry_run", "diff", "verification"],
        counts: &[],
    },
    ReceiptKindSpec {
        kind: "serve.benchmark",
        title: "Serving throughput and cost benchmark",
        matches: Some(serve_benchmark),
        pick_fields: &[
            "benchmark_id",
            "model",
            "quantisation",
            "config_digest",
            "endpoint",
        ],
        counts: &[],
    },
    ReceiptKindSpec {
        kind: "inference.generation",
        title: "Inference generation receipt",
        matches: Some(inference_generation),
        pick_fields: &[
            "request_id",
            "output_digest",
            "determinism_hash",
            "finish_reason",
            "output_tokens",
        ],
        counts: &[],
    },
    ReceiptKindSpec {
        kind: GUARD_DECISION_LOG_HEAD_KIND,
        title: "Guard decision-log head pin",
        matches: None,
        pick_fields: &["count", "head", "issued_at"],
        counts: &[],
    },
    ReceiptKindSpec {
        kind: "decision",
        title: "Decision",
        matches: None,
        pick_fields: &["action_id", "decision", "reason_code", "issuer"],
        counts: &[],
    },
    ReceiptKindSpec {
        kind: "audit",
        title: "Audit entry",
        matches: None,
        pick_fields: &["audit_id", "audit_kind", "ts", "session_id"],
        counts: &[],
    },
    ReceiptKindSpec {
        kind: "run-record",
        title: "Run record",
        matches: None,
        pick_fields: &["run_id", "task_id", "score", "head_hash"],
        counts: &[],
    },
];

fn spec_for(kind: &str) -> Option<&'static ReceiptKindSpec> {
    KIND_SPECS.iter().find(|spec| spec.kind == kind)
}

/// Every receipt kind this tree emits plus the head-pin artifact kind.
pub fn canonical_receipt_kinds() -> impl Iterator<Item = &'static str> {
    KIND_SPECS.iter().map(|spec| spec.kind)
}

/// Fail-closed kind/payload binding check for a canonical receipt or head pin.
///
/// Returns `None` when the kind is unknown or summary-only, and
/// `Some(KIND_PAYLOAD_MISMATCH)` when a registered kind's payload lacks its
/// marker. Mirrors `receiptKindBindingError` in TS.
pub fn receipt_kind_binding_error(kind: &str, payload: &Value) -> Option<&'static str> {
    let payload = payload.as_object()?;
    let spec = spec_for(kind)?;
    let matches = spec.matches?;
    if matches(payload) {
        None
    } else {
        Some(KIND_PAYLOAD_MISMATCH)
    }
}

/// Kind-specific, non-secret summary. `None` for unregistered kinds.
pub fn summarize_receipt_kind(kind: &str, payload: &Value) -> Option<ReceiptKindSummary> {
    let payload = payload.as_object()?;
    let spec = spec_for(kind)?;
    Some(ReceiptKindSummary {
        kind: spec.kind,
        title: spec.title,
        summary: spec.summarize(payload),
    })
}

/// True when `kind` is a kind this tree knows how to describe.
pub fn is_known_receipt_kind(kind: &str) -> bool {
    spec_for(kind).is_some()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn registry_names_every_kind_the_ts_registry_names() {
        // These literals are the contract with `src/receipts/kinds.ts`; the
        // shared corpus test proves both registries agree at runtime. This
        // test catches accidental renames and reordering here.
        assert_eq!(
            canonical_receipt_kinds().collect::<Vec<_>>(),
            vec![
                "guard.decision",
                "guard.rule-approved",
                "guard.rule-applied",
                "pay.spend.decision",
                "pay.spend.outcome",
                "heal.proposed",
                "heal.applied",
                "redteam.campaign",
                "redteam.scope",
                "redteam.archive",
                "mail.send.decision",
                "mail.send.outcome",
                "job.execution",
                "job.verification",
                "verify.attempt",
                "pr.review",
                "pr.merge.decision",
                "pr.dossier",
                "db.migration",
                "serve.benchmark",
                "inference.generation",
                "guard.decision-log.head",
                "decision",
                "audit",
                "run-record",
            ]
        );
    }

    #[test]
    fn each_registered_kind_binds_its_marker() {
        let cases = [
            (
                "guard.decision",
                json!({"source_schema": GUARD_DECISION_LOG_SCHEMA}),
            ),
            (
                "guard.rule-approved",
                json!({"source_schema": GUARD_RULE_PROPOSAL_SCHEMA, "event": "approved"}),
            ),
            (
                "guard.rule-applied",
                json!({"source_schema": GUARD_RULE_PROPOSAL_SCHEMA, "event": "applied"}),
            ),
            (
                "pay.spend.decision",
                json!({"source_schema": SPEND_RECEIPT_PAYLOAD_SCHEMA}),
            ),
            (
                "pay.spend.outcome",
                json!({"source_schema": SPEND_RECEIPT_PAYLOAD_SCHEMA, "outcome": "settled"}),
            ),
            (
                "heal.proposed",
                json!({"source_schema": APPSEC_HEAL_PROPOSAL_SCHEMA, "event": "proposed"}),
            ),
            (
                "heal.applied",
                json!({"source_schema": APPSEC_HEAL_PROPOSAL_SCHEMA, "event": "applied"}),
            ),
            (
                "redteam.campaign",
                json!({"schema": CAMPAIGN_RECEIPT_SCHEMA}),
            ),
            ("redteam.scope", json!({"schema": REDTEAM_SCOPE_SCHEMA})),
            ("redteam.archive", json!({"schema": ARCHIVE_ENTRY_SCHEMA})),
            (
                "mail.send.decision",
                json!({"source_schema": MAIL_RECEIPT_PAYLOAD_SCHEMA}),
            ),
            (
                "mail.send.outcome",
                json!({"source_schema": MAIL_RECEIPT_PAYLOAD_SCHEMA, "outcome": "sent"}),
            ),
            (
                "job.execution",
                json!({"schema": JOB_EXECUTION_RECEIPT_SCHEMA}),
            ),
            (
                "job.verification",
                json!({"schema": JOB_VERIFICATION_RECEIPT_SCHEMA}),
            ),
            (
                "verify.attempt",
                json!({"source_schema": VERIFY_EVIDENCE_SCHEMA}),
            ),
            ("pr.review", json!({"schema": PR_REVIEW_RECEIPT_SCHEMA})),
            ("pr.merge.decision", json!({"schema": PR_MERGE_DECISION_SCHEMA})),
            ("pr.dossier", json!({"schema": PR_DOSSIER_SCHEMA})),
            ("db.migration", json!({"schema": DB_MIGRATION_SCHEMA})),
            ("serve.benchmark", json!({"schema": SERVING_BENCHMARK_SCHEMA})),
            (
                "inference.generation",
                json!({"schema": INFERENCE_RECEIPT_SCHEMA}),
            ),
        ];
        for (kind, payload) in cases {
            assert_eq!(receipt_kind_binding_error(kind, &payload), None, "{kind}");
            assert!(is_known_receipt_kind(kind), "{kind}");
        }
    }

    #[test]
    fn registered_kinds_reject_payloads_without_their_marker() {
        for kind in [
            "guard.decision",
            "guard.rule-approved",
            "guard.rule-applied",
            "pay.spend.decision",
            "pay.spend.outcome",
            "heal.proposed",
            "heal.applied",
            "redteam.campaign",
            "redteam.scope",
            "redteam.archive",
            "mail.send.decision",
            "mail.send.outcome",
            "job.execution",
            "job.verification",
            "verify.attempt",
            "pr.review",
            "pr.merge.decision",
            "pr.dossier",
            "db.migration",
            "serve.benchmark",
            "inference.generation",
        ] {
            assert_eq!(
                receipt_kind_binding_error(kind, &json!({"unrelated": true})),
                Some(KIND_PAYLOAD_MISMATCH),
                "{kind}"
            );
        }
        // The pay decision/outcome split is the marker, not the kind alone.
        let settled = json!({"source_schema": SPEND_RECEIPT_PAYLOAD_SCHEMA, "outcome": "settled"});
        assert_eq!(
            receipt_kind_binding_error("pay.spend.decision", &settled),
            Some(KIND_PAYLOAD_MISMATCH)
        );
        let pre_settlement = json!({"source_schema": SPEND_RECEIPT_PAYLOAD_SCHEMA});
        assert_eq!(
            receipt_kind_binding_error("pay.spend.outcome", &pre_settlement),
            Some(KIND_PAYLOAD_MISMATCH)
        );
        // A matching source schema with the wrong event is still a mismatch.
        assert_eq!(
            receipt_kind_binding_error(
                "guard.rule-approved",
                &json!({"source_schema": GUARD_RULE_PROPOSAL_SCHEMA, "event": "applied"})
            ),
            Some(KIND_PAYLOAD_MISMATCH)
        );
        // The mail decision/outcome split is the marker too.
        let sent = json!({"source_schema": MAIL_RECEIPT_PAYLOAD_SCHEMA, "outcome": "sent"});
        assert_eq!(
            receipt_kind_binding_error("mail.send.decision", &sent),
            Some(KIND_PAYLOAD_MISMATCH)
        );
        let pre_delivery = json!({"source_schema": MAIL_RECEIPT_PAYLOAD_SCHEMA});
        assert_eq!(
            receipt_kind_binding_error("mail.send.outcome", &pre_delivery),
            Some(KIND_PAYLOAD_MISMATCH)
        );
    }

    #[test]
    fn summary_only_and_unknown_kinds_keep_signature_only_semantics() {
        for kind in [
            "decision",
            "audit",
            "run-record",
            GUARD_DECISION_LOG_HEAD_KIND,
        ] {
            assert!(is_known_receipt_kind(kind), "{kind}");
            assert_eq!(
                receipt_kind_binding_error(kind, &json!({"free": "form"})),
                None,
                "{kind}"
            );
            assert!(
                summarize_receipt_kind(kind, &json!({"free": "form"})).is_some(),
                "{kind}"
            );
        }
        assert!(!is_known_receipt_kind("thirdparty.custom"));
        assert_eq!(
            receipt_kind_binding_error("thirdparty.custom", &json!({"a": 1})),
            None
        );
        assert_eq!(
            summarize_receipt_kind("thirdparty.custom", &json!({"a": 1})),
            None
        );
    }

    #[test]
    fn summaries_pick_only_non_secret_fields() {
        let guard = json!({
            "source_schema": GUARD_DECISION_LOG_SCHEMA,
            "module": "guard",
            "verdict": "deny",
            "rule_ids": ["r1", "r2", "r3"],
            "secret": "must-not-appear",
        });
        let summary = summarize_receipt_kind("guard.decision", &guard).unwrap();
        assert_eq!(summary.title, "Guard policy decision");
        assert_eq!(summary.summary["module"], json!("guard"));
        assert_eq!(summary.summary["verdict"], json!("deny"));
        assert_eq!(summary.summary["rule_count"], json!(3));
        assert!(summary.summary.get("secret").is_none());

        let scope = json!({"schema": REDTEAM_SCOPE_SCHEMA, "scope_id": "s1", "targets": [1, 2]});
        let summary = summarize_receipt_kind("redteam.scope", &scope).unwrap();
        assert_eq!(summary.summary["target_count"], json!(2));
        assert_eq!(summary.summary["scope_id"], json!("s1"));
    }

    #[test]
    fn non_object_payloads_never_pass_a_binding() {
        // The verifier rejects non-object payloads before this point; the
        // helper itself must not panic on them either.
        for payload in [json!(null), json!([1]), json!("x")] {
            assert_eq!(receipt_kind_binding_error("guard.decision", &payload), None);
            assert_eq!(summarize_receipt_kind("guard.decision", &payload), None);
        }
    }
}
