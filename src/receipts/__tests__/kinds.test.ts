/**
 * Every canonical receipt kind introduced this week verifies offline with a
 * trust store, and fails closed on a tampered payload/signature or a wrong
 * kind/payload pairing.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import {
  CANONICAL_RECEIPT_KINDS,
  TrustStore,
  publicKeyRawBytes,
  receiptKindBindingError,
  signReceipt,
  summarizeReceiptKind,
  toPrivateKeyObject,
  toPublicKeyObject,
  verifyReceipt,
  type CanonicalReceipt,
} from "../index.js";
import {
  buildGuardDecisionReceiptPayload,
  emitGuardDecisionReceipt,
  GUARD_DECISION_RECEIPT_KIND,
  type GuardDecisionReceiptInput,
} from "../../safety/guard/decision-receipt.js";
import {
  GUARD_RULE_APPLIED_RECEIPT_KIND,
  GUARD_RULE_APPROVED_RECEIPT_KIND,
  buildRuleAppliedReceiptPayload,
  buildRuleApprovalReceiptPayload,
  emitRuleReceipt,
} from "../../security/findings-to-rule.js";
import { buildSpendReceiptPayload } from "../../pay/spend-adapter.js";
import {
  SPEND_DECISION_RECEIPT_KIND,
  SPEND_OUTCOME_RECEIPT_KIND,
} from "../../pay/types.js";
import {
  HEAL_APPLIED_RECEIPT_KIND,
  HEAL_PROPOSED_RECEIPT_KIND,
  buildHealAppliedReceiptPayload,
  buildHealProposedReceiptPayload,
  emitHealReceipt,
} from "../../appsec/heal.js";
import {
  CAMPAIGN_RECEIPT_KIND,
  CAMPAIGN_RECEIPT_SCHEMA,
} from "../../redteam/campaign.js";
import {
  REDTEAM_SCOPE_RECEIPT_KIND,
  createRedTeamScope,
  signRedTeamScope,
} from "../../redteam/scope.js";
import {
  ARCHIVE_ENTRY_SCHEMA,
  ARCHIVE_RECEIPT_KIND,
} from "../../redteam/archive.js";
import {
  createGuardDecisionLogHead,
  verifyGuardDecisionLogHead,
} from "../../safety/guard/decision-log.js";
import {
  buildMailReceiptPayload,
  computeMailBodyDigest,
} from "../../mail/mail-adapter.js";
import {
  MAIL_DECISION_RECEIPT_KIND,
  MAIL_OUTCOME_RECEIPT_KIND,
  type MailIntent,
} from "../../mail/types.js";

const SEED = Buffer.alloc(32, 0x33);
const OTHER_SEED = Buffer.alloc(32, 0x34);
const KEY_ID = "canonical-2026-01";
const privateKey = toPrivateKeyObject(SEED);
const publicKey = toPublicKeyObject(privateKey);
const issuedAt = "2026-12-22T00:00:00Z";
const NONCE = "00112233445566778899aabbccddeeff";

function trust(revoked = false): TrustStore {
  const store = new TrustStore();
  store.addKey(KEY_ID, publicKeyRawBytes(publicKey));
  if (revoked) store.revoke(KEY_ID, { reason: "test" });
  return store;
}

const signer = { keyId: KEY_ID, privateKey };

const guardDecision = {
  effect: "allow",
  requiresApproval: false,
  ruleIds: ["rule-a", "rule-b"],
  policyVersion: "policy-2026-01",
  trace: {
    decisiveRuleId: "rule-a",
    inputsDigest: `sha256:${"a".repeat(64)}`,
    traceHash: `sha256:${"b".repeat(64)}`,
    traceId: "trace-1",
    inputs: { tool: "pay", action: "spend", target: "acct-1" },
  },
} as unknown as GuardDecisionReceiptInput["decision"];

const proposal = {
  proposalId: "proposal-1",
  proposalDigest: `sha256:${"c".repeat(64)}`,
  rule: { id: "rule-a" },
  ruleDigest: `sha256:${"d".repeat(64)}`,
  effect: "deny",
} as unknown as Parameters<typeof buildRuleApprovalReceiptPayload>[0];

const approval = {
  id: "approval-1",
  receiptRef: "receipt-ref-1",
} as unknown as Parameters<typeof buildRuleApprovalReceiptPayload>[1];

const spendIntent = {
  workspaceId: "ws-1",
  requester: { id: "user-1" },
  amount: 2500,
  currency: "usd_cents",
  counterparty: "acct-1",
  reason: "test spend",
  walletRef: "wallet-1",
} as unknown as Parameters<typeof buildSpendReceiptPayload>[0]["intent"];

const spendDecision = guardDecision;
const spendApproval = {
  id: "approval-1",
  kind: "spend",
  status: "approved",
  action: { inputDigest: `sha256:${"e".repeat(64)}` },
} as unknown as Parameters<typeof buildSpendReceiptPayload>[0]["approval"];

const mailIntent: MailIntent = {
  workspaceId: "ws-mail-1",
  requester: { id: "user-1", kind: "human", label: "User One" },
  recipient: "ops@example.test",
  subject: "Release notice",
  bodyDigest: computeMailBodyDigest("The 2.2.8 release is out."),
  attachments: [computeMailBodyDigest("changelog")],
  purpose: "Notify the operations list about the release",
};

const mailApproval = {
  id: "approval-mail-1",
  kind: "mail_send",
  status: "approved",
  action: { inputDigest: `sha256:${"e".repeat(64)}` },
} as unknown as Parameters<typeof buildMailReceiptPayload>[0]["approval"];

const healProposal = {
  id: "heal-1",
  proposalDigest: `sha256:${"f".repeat(64)}`,
  findingId: "finding-1",
  findingDigest: `sha256:${"1".repeat(64)}`,
  probe: "sqli",
  ruleId: "rule-a",
  patchSha256: `sha256:${"2".repeat(64)}`,
  baseCommit: "0".repeat(40),
  changedFiles: ["src/x.ts"],
  verification: { status: "passed", before: { exitCode: 0 }, after: { exitCode: 0 } },
} as unknown as Parameters<typeof buildHealProposedReceiptPayload>[0];

function signCanonical(
  payload: Record<string, unknown>,
  kind: string,
): CanonicalReceipt {
  return signReceipt(payload, privateKey, {
    keyId: KEY_ID,
    kind,
    nonce: NONCE,
    issuedAt,
  });
}

const make: Record<string, () => unknown> = {
  [GUARD_DECISION_RECEIPT_KIND]: () =>
    emitGuardDecisionReceipt({
      decision: guardDecision,
      module: "dirgha-cli",
      signer,
      issuedAt,
      nonce: NONCE,
    }),
  [GUARD_RULE_APPROVED_RECEIPT_KIND]: () =>
    emitRuleReceipt(
      buildRuleApprovalReceiptPayload(proposal, approval),
      signer,
      GUARD_RULE_APPROVED_RECEIPT_KIND,
      { issuedAt, nonce: NONCE },
    ),
  [GUARD_RULE_APPLIED_RECEIPT_KIND]: () =>
    emitRuleReceipt(
      buildRuleAppliedReceiptPayload(proposal, approval, {
        applied: true,
        rulesFileSha256Before: null,
        rulesFileSha256After: `sha256:${"3".repeat(64)}`,
      }),
      signer,
      GUARD_RULE_APPLIED_RECEIPT_KIND,
      { issuedAt, nonce: NONCE },
    ),
  [SPEND_DECISION_RECEIPT_KIND]: () =>
    signCanonical(
      buildSpendReceiptPayload({
        intent: spendIntent,
        decision: spendDecision,
        approval: spendApproval,
        module: "pay",
      }),
      SPEND_DECISION_RECEIPT_KIND,
    ),
  [SPEND_OUTCOME_RECEIPT_KIND]: () =>
    signCanonical(
      buildSpendReceiptPayload({
        intent: spendIntent,
        decision: spendDecision,
        approval: spendApproval,
        module: "pay",
        outcome: "settled",
      }),
      SPEND_OUTCOME_RECEIPT_KIND,
    ),
  [HEAL_PROPOSED_RECEIPT_KIND]: () =>
    emitHealReceipt(
      buildHealProposedReceiptPayload(healProposal),
      signer,
      HEAL_PROPOSED_RECEIPT_KIND,
      { issuedAt, nonce: NONCE },
    ),
  [HEAL_APPLIED_RECEIPT_KIND]: () =>
    emitHealReceipt(
      buildHealAppliedReceiptPayload(healProposal, approval),
      signer,
      HEAL_APPLIED_RECEIPT_KIND,
      { issuedAt, nonce: NONCE },
    ),
  [CAMPAIGN_RECEIPT_KIND]: () =>
    signCanonical(
      {
        schema: CAMPAIGN_RECEIPT_SCHEMA,
        campaign_id: "campaign-1",
        scope_id: "redteam-scope:1",
        scope_receipt_sha256: `sha256:${"4".repeat(64)}`,
        stage: "recon",
        seq: 0,
        status: "completed",
        started_at: issuedAt,
        finished_at: issuedAt,
        prev_receipt_sha256: null,
      },
      CAMPAIGN_RECEIPT_KIND,
    ),
  [REDTEAM_SCOPE_RECEIPT_KIND]: () =>
    signRedTeamScope(
      createRedTeamScope({
        issuedAt,
        expiresAt: "2027-01-01T00:00:00Z",
        caps: { iterations: 10, spend_usd: 0 },
        targets: [{ kind: "loopback_url", origin: "http://127.0.0.1:8080" }],
      }),
      privateKey,
      { keyId: KEY_ID, nonce: NONCE, issuedAt },
    ).receipt,
  [ARCHIVE_RECEIPT_KIND]: () =>
    signCanonical(
      {
        schema: ARCHIVE_ENTRY_SCHEMA,
        entryId: "redteam-archive:test",
        sequence: 0,
        event: "accepted_upgrade",
        kind: "guard_rule",
        patchSha256: "a".repeat(64),
        status: "accepted",
      },
      ARCHIVE_RECEIPT_KIND,
    ),
  [MAIL_DECISION_RECEIPT_KIND]: () =>
    signCanonical(
      buildMailReceiptPayload({
        intent: mailIntent,
        decision: guardDecision,
        approval: mailApproval,
        module: "mail",
      }),
      MAIL_DECISION_RECEIPT_KIND,
    ),
  [MAIL_OUTCOME_RECEIPT_KIND]: () =>
    signCanonical(
      buildMailReceiptPayload({
        intent: mailIntent,
        decision: guardDecision,
        approval: mailApproval,
        module: "mail",
        outcome: "sent",
      }),
      MAIL_OUTCOME_RECEIPT_KIND,
    ),
  ["db.migration"]: () =>
    signCanonical(
      {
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
        issued_at: issuedAt,
      },
      "db.migration",
    ),
  ["inference.generation"]: () =>
    signCanonical(
      {
        schema: "dirgha.inference/v1",
        request_id: "req-1",
        output_digest: `sha256:${"a".repeat(64)}`,
        determinism_hash: `sha256:${"b".repeat(64)}`,
        finish_reason: "stop",
        output_tokens: 3,
      },
      "inference.generation",
    ),
  ["serve.benchmark"]: () =>
    signCanonical(
      {
        schema: "dirgha.serve.benchmark/v1",
        benchmark_id: "loopback-fixture",
        model: "Qwen/Qwen3-8B",
        quantisation: "bf16",
        config_digest: `sha256:${"e".repeat(64)}`,
        endpoint: "http://127.0.0.1:8000/v1",
      },
      "serve.benchmark",
    ),
};

describe("canonical receipt kinds verify offline", () => {
  it("registry names every kind exercised here", () => {
    for (const kind of Object.keys(make)) {
      expect(CANONICAL_RECEIPT_KINDS).toContain(kind);
    }
  });

  for (const [kind, produce] of Object.entries(make)) {
    it(`${kind}: fresh receipt verifies, tampered receipt fails`, () => {
      const receipt = produce() as CanonicalReceipt;
      expect(receiptKindBindingError(kind, receipt.payload)).toBeNull();

      const verified = verifyReceipt(receipt, { keyResolver: trust().resolver() });
      expect(verified).toMatchObject({
        ok: true,
        reason: "ok",
        format: "canonical",
        trust: "ed25519-verified",
        state: "verified",
        kind,
      });
      expect(verified.kind).toBe(kind);
      expect(summarizeReceiptKind(kind, receipt.payload)).toMatchObject({ kind });

      const tamperedPayload = JSON.parse(JSON.stringify(receipt)) as CanonicalReceipt;
      const firstKey = Object.keys(tamperedPayload.payload)[0]!;
      tamperedPayload.payload[firstKey] = { tampered: true };
      expect(verifyReceipt(tamperedPayload, { keyResolver: trust().resolver() })).toMatchObject({
        ok: false,
        state: "failed",
        reason: "payload_hash_mismatch",
      });

      const tamperedSignature = {
        ...receipt,
        signature: signReceipt({}, privateKey, {
          keyId: KEY_ID,
          kind,
          nonce: NONCE,
          issuedAt,
        }).signature,
      };
      expect(verifyReceipt(tamperedSignature, { keyResolver: trust().resolver() })).toMatchObject({
        ok: false,
        state: "failed",
        reason: "signature_invalid",
      });

      expect(verifyReceipt(receipt, { keyResolver: trust(true).resolver() })).toMatchObject({
        ok: false,
        state: "failed",
        reason: "key_revoked",
      });
    });
  }

  it("rejects a registered kind signed over another kind's payload", () => {
    const guardPayload = buildGuardDecisionReceiptPayload(guardDecision, "dirgha-cli");
    const mislabelled = signCanonical(guardPayload, SPEND_DECISION_RECEIPT_KIND);
    expect(verifyReceipt(mislabelled, { keyResolver: trust().resolver() })).toMatchObject({
      ok: false,
      state: "failed",
      reason: "kind_payload_mismatch",
    });
  });

  it("rejects a mail.send.outcome payload labelled as mail.send.decision and vice versa", () => {
    const decisionPayload = buildMailReceiptPayload({
      intent: mailIntent,
      decision: guardDecision,
      approval: mailApproval,
      module: "mail",
    });
    const outcomePayload = buildMailReceiptPayload({
      intent: mailIntent,
      decision: guardDecision,
      approval: mailApproval,
      module: "mail",
      outcome: "sent",
    });

    const outcomeAsDecision = signCanonical(
      outcomePayload,
      MAIL_DECISION_RECEIPT_KIND,
    );
    expect(
      verifyReceipt(outcomeAsDecision, { keyResolver: trust().resolver() }),
    ).toMatchObject({
      ok: false,
      state: "failed",
      reason: "kind_payload_mismatch",
    });

    const decisionAsOutcome = signCanonical(
      decisionPayload,
      MAIL_OUTCOME_RECEIPT_KIND,
    );
    expect(
      verifyReceipt(decisionAsOutcome, { keyResolver: trust().resolver() }),
    ).toMatchObject({
      ok: false,
      state: "failed",
      reason: "kind_payload_mismatch",
    });
  });

  it("rejects a receipt signed with an unrelated key", () => {
    const receipt = signReceipt(
      buildGuardDecisionReceiptPayload(guardDecision, "dirgha-cli"),
      toPrivateKeyObject(OTHER_SEED),
      { keyId: KEY_ID, kind: GUARD_DECISION_RECEIPT_KIND, nonce: NONCE, issuedAt },
    );
    expect(verifyReceipt(receipt, { keyResolver: trust().resolver() })).toMatchObject({
      ok: false,
      state: "failed",
      reason: "signature_invalid",
    });
  });

  it("verifies the signed decision-log head pin offline and fails closed", () => {
    const head = createGuardDecisionLogHead([], privateKey, { keyId: KEY_ID, issuedAt });
    expect(verifyGuardDecisionLogHead(head, { keyResolver: trust().resolver() })).toMatchObject({
      ok: true,
      trust: "ed25519-verified",
      key_id: KEY_ID,
      count: 0,
      head: "GENESIS",
    });
    expect(
      verifyGuardDecisionLogHead({ ...head, count: 1 }, { keyResolver: trust().resolver() }),
    ).toMatchObject({ ok: false, reason: "signature_invalid" });
  });
});
