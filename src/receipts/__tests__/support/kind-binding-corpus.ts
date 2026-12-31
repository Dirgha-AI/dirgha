/**
 * Deterministic cross-language kind-binding corpus.
 *
 * `src/receipts/vectors/receipt-kind-binding-v1.json` is signed by the
 * TypeScript signer with fixed test-only seed material (0x33) and consumed by
 * both `src/receipts/__tests__/kind-binding-vectors.test.ts` and
 * `crates/dirgha-core/tests/receipt_kind_vectors.rs`. The seed is a public test
 * vector (`Buffer.alloc(32, 0x33)`), never a secret, and never leaves tests.
 *
 * Regenerate the committed corpus with `DIRGHA_UPDATE_KIND_BINDING_VECTORS=1`;
 * without that flag the test only compares and never writes.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  publicKeyRawBytes,
  signReceipt,
  toPrivateKeyObject,
  toPublicKeyObject,
  type CanonicalReceipt,
} from "../../index.js";

export interface KindBindingExpected {
  ok: boolean;
  reason: string;
  kind: string;
  kind_known: boolean;
}

export interface KindBindingCorpus {
  schema: string;
  note: string;
  generated_at: string;
  trust_store: unknown;
  receipts: Record<string, CanonicalReceipt>;
  expected: Record<string, KindBindingExpected>;
}

const CORPUS_SCHEMA = "dirgha.receipt-kind-binding-vectors/v1";
const NOTE =
  "Every registered receipt kind verifies against its payload marker; a kind signed over another kind's payload fails with kind_payload_mismatch; an unregistered kind still verifies signature-only. Signed by the TypeScript signer with test-only seed material (0x33), consumed by both src/receipts/__tests__/kind-binding-vectors.test.ts and crates/dirgha-core/tests/receipt_kind_vectors.rs.";
const GENERATED_AT = "2026-12-22T00:00:00Z";
const SEED = 0x33;
const KEY_ID = "contextdesk-2026-01";
const NONCE = "00112233445566778899aabbccddeeff";

const privateKey = toPrivateKeyObject(Buffer.alloc(32, SEED));
const publicKey = toPublicKeyObject(privateKey);

function makeReceipt(kind: string, payload: Record<string, unknown>): CanonicalReceipt {
  return signReceipt(payload, privateKey, {
    keyId: KEY_ID,
    kind,
    nonce: NONCE,
    issuedAt: GENERATED_AT,
  });
}

function verified(kind: string, kindKnown = true): KindBindingExpected {
  return { ok: true, reason: "ok", kind, kind_known: kindKnown };
}

export function buildKindBindingCorpus(): KindBindingCorpus {
  const receipts: Record<string, CanonicalReceipt> = {};
  const expected: Record<string, KindBindingExpected> = {};
  const add = (
    name: string,
    kind: string,
    payload: Record<string, unknown>,
    expectation: KindBindingExpected = verified(kind),
  ): void => {
    receipts[name] = makeReceipt(kind, payload);
    expected[name] = expectation;
  };

  const guardPayload = {
    source_schema: "dirgha.guard.decision-log.v1",
    module: "guard",
    verdict: "allow",
    requires_approval: false,
    rule_ids: ["rule.a", "rule.b"],
  };
  add("guard_decision", "guard.decision", guardPayload);
  add("guard_rule_approved", "guard.rule-approved", {
    source_schema: "dirgha.guard.rule-proposal.v1",
    event: "approved",
    proposal_id: "proposal-1",
    rule_id: "rule.a",
  });
  add("guard_rule_applied", "guard.rule-applied", {
    source_schema: "dirgha.guard.rule-proposal.v1",
    event: "applied",
    proposal_id: "proposal-1",
    rule_id: "rule.a",
    applied: true,
  });
  add("pay_spend_decision", "pay.spend.decision", {
    source_schema: "dirgha.pay.spend-receipt-payload/v1",
    module: "pay",
    amount: 1200,
    currency: "USD",
    verdict: "allow",
  });
  add("pay_spend_outcome", "pay.spend.outcome", {
    source_schema: "dirgha.pay.spend-receipt-payload/v1",
    module: "pay",
    amount: 1200,
    currency: "USD",
    outcome: "settled",
  });
  add("heal_proposed", "heal.proposed", {
    source_schema: "dirgha.appsec.heal-proposal.v1",
    event: "proposed",
    proposal_id: "heal-1",
  });
  add("heal_applied", "heal.applied", {
    source_schema: "dirgha.appsec.heal-proposal.v1",
    event: "applied",
    proposal_id: "heal-1",
    applied: true,
  });
  add("redteam_campaign", "redteam.campaign", {
    schema: "dirgha.redteam.campaign-receipt/1",
    campaign_id: "campaign-1",
    stage: "plan",
    seq: 1,
  });
  add("redteam_scope", "redteam.scope", {
    schema: "dirgha.redteam.scope/1",
    scope_id: "scope-1",
    targets: ["example.test"],
  });
  add("redteam_archive", "redteam.archive", {
    schema: "dirgha.redteam.archive-entry/1",
    entryId: "redteam-archive:example",
    sequence: 0,
    event: "accepted_upgrade",
    kind: "guard_rule",
    status: "accepted",
    patchSha256: "a".repeat(64),
  });
  add("mail_send_decision", "mail.send.decision", {
    source_schema: "dirgha.mail.send-receipt-payload/v1",
    module: "mail",
    recipient: "ops@example.test",
    subject: "Release notice",
    verdict: "allow",
  });
  add("mail_send_outcome", "mail.send.outcome", {
    source_schema: "dirgha.mail.send-receipt-payload/v1",
    module: "mail",
    recipient: "ops@example.test",
    subject: "Release notice",
    outcome: "sent",
  });
  add("job_execution", "job.execution", {
    schema: "dirgha.job.execution-receipt/v1",
    job_id: "job_9f2a7c1e4b6d8f0a2c4e6b8d",
    milestone_id: "ms_1",
    terms_digest: `sha256:${"a".repeat(64)}`,
    worker_principal_id: "principal_worker_01",
    worker_party_type: "agent",
    authorized_tools: ["artifact.hash"],
    limits: {
      max_tokens: 0,
      max_cost_minor: "70000",
      currency: "usd_cents",
      max_time_seconds: 3600,
    },
    artifact_digest: `sha256:${"b".repeat(64)}`,
    artifact_bytes: 10,
    artifact_files: 1,
    result: "completed",
    started_at: "2026-12-27T10:00:00Z",
    ended_at: "2026-12-27T10:05:00Z",
  });
  add("job_verification", "job.verification", {
    schema: "dirgha.job.verification-receipt/v1",
    job_id: "job_9f2a7c1e4b6d8f0a2c4e6b8d",
    milestone_id: "ms_1",
    terms_digest: `sha256:${"a".repeat(64)}`,
    execution_receipt_digest: `sha256:${"c".repeat(64)}`,
    decision: "accepted",
    verifier_principal_id: "principal_verifier_01",
    reasons: ["artifact_digest_matches"],
    evidence_refs: [`sha256:${"d".repeat(64)}`],
    verified_at: "2026-12-27T10:06:00Z",
  });
  add("verify_attempt", "verify.attempt", {
    source_schema: "dirgha.verify-evidence/1",
    goal: "Fix the bug in math.mjs",
    accept_command: "node math.test.mjs",
    cwd: "/workspace",
    outcome: "passed",
    verified: true,
    attempts: [
      {
        schema: "dirgha.verify-attempt/1",
        attempt: 1,
        accept_exit: 0,
        ran: true,
        timed_out: false,
        passed: true,
        verdict: "passed",
      },
    ],
  });
  add("pr_review", "pr.review", {
    schema: "dirgha.pr.review-receipt/v1",
    repo: "Dirgha-AI/dirgha",
    base: "main",
    head: "feat/x",
    head_sha: "b".repeat(40),
    diff_sha256: "a".repeat(64),
    artifact_sha256: "c".repeat(64),
    findings: { total: 1, open_high: 0 },
    reviewer: { kind: "model", name: "reviewer", model: "m" },
  });
  add("pr_merge_decision", "pr.merge.decision", {
    schema: "dirgha.pr.merge-decision/v1",
    repo: "Dirgha-AI/dirgha",
    pr: 500,
    head_sha: "b".repeat(40),
    base: "main",
    verdict: "allow",
    gates: [{ id: "head_sha", status: "pass", detail: "ok" }],
    reasons: [],
  });
  add("pr_dossier", "pr.dossier", {
    schema: "dirgha.pr.dossier/v1",
    repo: "Dirgha-AI/dirgha",
    pr: 500,
    head_sha: "b".repeat(40),
    verdict: "allow",
    review_receipt_sha256: "a".repeat(64),
    merge_decision_receipt_sha256: "b".repeat(64),
    evidence: [],
  });
  add("inference_generation", "inference.generation", {
    schema: "dirgha.inference/v1",
    request_id: "req-1",
    output_digest: `sha256:${"a".repeat(64)}`,
    determinism_hash: `sha256:${"b".repeat(64)}`,
    finish_reason: "stop",
    output_tokens: 3,
  });
  add("db_migration", "db.migration", {
    schema: "dirgha.db.migration/v1",
    migration: "sqlite_to_postgres",
    source: { tables: 1, rows: 2, digest: "a".repeat(64) },
    target: { label: "localhost:5432/dirgha", tables: 1, rows: 2 },
    dry_run: false,
    diff: { tables: 1, up_to_date: false, changes: 1 },
    verification: {
      ok: true,
      tables: 1,
      rows: 2,
      digests_equal: true,
      foreign_keys: { source: 0, target: 0, ok: true },
    },
  });
  add("serve_benchmark", "serve.benchmark", {
    schema: "dirgha.serve.benchmark/v1",
    benchmark_id: "loopback-fixture",
    model: "Qwen/Qwen3-8B",
    quantisation: "bf16",
    config_digest: `sha256:${"e".repeat(64)}`,
    endpoint: "http://127.0.0.1:8000/v1",
    batching: { concurrency: 8, max_num_seqs: 16, max_num_batched_tokens: 8192 },
    hardware: { gpu: { model: "L4", count: 1, vram_mib: 24576 } },
    metrics: {
      throughput: { output_tokens_per_second: 1200, requests_per_second: 12 },
    },
  });
  add("guard_decision_log_head", "guard.decision-log.head", {
    count: 3,
    head: "a".repeat(64),
    issued_at: GENERATED_AT,
  });
  add("decision", "decision", { action_id: "action-1", decision: "allow" });
  add("audit", "audit", { audit_id: "audit-1", audit_kind: "policy" });
  add("run_record", "run-record", { run_id: "run-1", score: 0.9 });
  add("unknown_kind", "thirdparty.custom-event", { any: "payload" }, verified("thirdparty.custom-event", false));
  add("mismatched_kind", "pay.spend.decision", guardPayload, {
    ok: false,
    reason: "kind_payload_mismatch",
    kind: "pay.spend.decision",
    kind_known: true,
  });

  return {
    schema: CORPUS_SCHEMA,
    note: NOTE,
    generated_at: GENERATED_AT,
    trust_store: {
      schema: "dirgha.trust-store/v1",
      keys: [
        {
          algorithm: "Ed25519",
          key_id: KEY_ID,
          public_key: publicKeyRawBytes(publicKey).toString("base64"),
          status: "active",
        },
      ],
    },
    receipts,
    expected,
  };
}

/** Stable serialization used by the committed corpus file. */
export function serializeKindBindingCorpus(corpus: KindBindingCorpus): string {
  return `${JSON.stringify(corpus, null, 2)}\n`;
}

export const KIND_BINDING_VECTORS_PATH = "src/receipts/vectors/receipt-kind-binding-v1.json";
