/**
 * Execution/verification receipt binding and payment-separation tests.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import {
  buildJobExecutionReceipt,
  buildJobVerificationReceipt,
  canonicalReceiptDigest,
  createPaymentReceiptRef,
  isJobPaid,
  isMilestonePaid,
  jobPaymentStatus,
  jobReceiptDigest,
  verifyJobExecutionReceipt,
  verifyJobVerificationReceipt,
  type JobExecutionPayload,
  type JobVerificationPayload,
  type PaymentReceiptRef,
} from "../index.js";
import {
  signReceipt,
  summarizeReceiptKind,
  toPrivateKeyObject,
  toPublicKeyObject,
  verifyReceipt,
} from "../../receipts/index.js";

const privateKey = toPrivateKeyObject(Buffer.alloc(32, 0x11));
const publicKey = toPublicKeyObject(privateKey);
const KEY_ID = "jobs-test-key-01";
const ISSUED_AT = "2026-12-27T12:00:00Z";
const TERMS_DIGEST = `sha256:${"a".repeat(64)}`;
const ARTIFACT_DIGEST = `sha256:${"b".repeat(64)}`;

function executionPayload(overrides: Partial<JobExecutionPayload> = {}): JobExecutionPayload {
  return {
    schema: "dirgha.job.execution-receipt/v1",
    job_id: "job_9f2a7c1e4b6d8f0a2c4e6b8d",
    milestone_id: "ms_1",
    terms_digest: TERMS_DIGEST,
    worker_principal_id: "principal_worker_01",
    worker_party_type: "agent",
    authorized_tools: ["artifact.hash"],
    limits: {
      max_tokens: 0,
      max_cost_minor: "70000",
      currency: "usd_cents",
      max_time_seconds: 3600,
    },
    artifact_digest: ARTIFACT_DIGEST,
    artifact_bytes: 1234,
    artifact_files: 2,
    result: "completed",
    started_at: "2026-12-27T11:00:00Z",
    ended_at: "2026-12-27T11:30:00Z",
    ...overrides,
  };
}

function verificationPayload(
  overrides: Partial<JobVerificationPayload> = {},
): JobVerificationPayload {
  return {
    schema: "dirgha.job.verification-receipt/v1",
    job_id: "job_9f2a7c1e4b6d8f0a2c4e6b8d",
    milestone_id: "ms_1",
    terms_digest: TERMS_DIGEST,
    execution_receipt_digest: `sha256:${"c".repeat(64)}`,
    decision: "accepted",
    verifier_principal_id: "principal_requester_01",
    reasons: ["deliverable matches the agreed scope"],
    evidence_refs: [`sha256:${"d".repeat(64)}`],
    verified_at: "2026-12-27T12:00:00Z",
    ...overrides,
  };
}

describe("job execution receipt", () => {
  it("builds a canonical job.execution receipt that verifies offline", () => {
    const receipt = buildJobExecutionReceipt(executionPayload(), {
      privateKey,
      keyId: KEY_ID,
      issuedAt: ISSUED_AT,
      nonce: "nonce-0000000000000001",
    });
    expect(receipt.schema).toBe("dirgha.receipt/v1");
    expect(receipt.kind).toBe("job.execution");
    expect(receipt.key_id).toBe(KEY_ID);
    const verified = verifyJobExecutionReceipt(receipt, { publicKey });
    expect(verified.ok).toBe(true);
    expect(verified.state).toBe("verified");
    expect(verified.payload_errors).toEqual([]);
    expect(verified.payload).toMatchObject({
      job_id: "job_9f2a7c1e4b6d8f0a2c4e6b8d",
      milestone_id: "ms_1",
      artifact_digest: ARTIFACT_DIGEST,
      result: "completed",
    });
    const summary = summarizeReceiptKind(receipt.kind, receipt.payload);
    expect(summary?.kind).toBe("job.execution");
    expect(summary?.summary).toMatchObject({
      job_id: "job_9f2a7c1e4b6d8f0a2c4e6b8d",
      milestone_id: "ms_1",
      result: "completed",
    });
  });

  it("fails closed on tampered payload, tampered signature and wrong key", () => {
    const receipt = buildJobExecutionReceipt(executionPayload(), {
      privateKey,
      keyId: KEY_ID,
      issuedAt: ISSUED_AT,
      nonce: "nonce-0000000000000002",
    });
    const tamperedPayload = {
      ...receipt,
      payload: { ...receipt.payload, artifact_digest: `sha256:${"e".repeat(64)}` },
    };
    expect(verifyJobExecutionReceipt(tamperedPayload, { publicKey }).ok).toBe(false);
    const tamperedSignature = { ...receipt, signature: `${receipt.signature.slice(0, -4)}AAAA` };
    expect(verifyJobExecutionReceipt(tamperedSignature, { publicKey }).ok).toBe(false);
    const otherKey = toPublicKeyObject(toPrivateKeyObject(Buffer.alloc(32, 0x22)));
    expect(verifyJobExecutionReceipt(receipt, { publicKey: otherKey }).ok).toBe(false);
    expect(verifyJobExecutionReceipt(receipt, {}).ok).toBe(false);
  });

  it("rejects malformed execution payloads before signing", () => {
    expect(() =>
      buildJobExecutionReceipt(
        executionPayload({ ended_at: "2026-12-27T10:00:00Z" }),
        { privateKey, keyId: KEY_ID },
      ),
    ).toThrow(/invalid_job_execution_payload/);
    expect(() =>
      buildJobExecutionReceipt(
        executionPayload({ artifact_digest: "not-a-digest" }),
        { privateKey, keyId: KEY_ID },
      ),
    ).toThrow(/invalid_job_execution_payload/);
    expect(() =>
      buildJobExecutionReceipt(
        { ...executionPayload(), extra: true } as unknown as JobExecutionPayload,
        { privateKey, keyId: KEY_ID },
      ),
    ).toThrow(/invalid_job_execution_payload/);
    expect(() =>
      buildJobExecutionReceipt(
        executionPayload({ result: "maybe" as never }),
        { privateKey, keyId: KEY_ID },
      ),
    ).toThrow(/invalid_job_execution_payload/);
  });

  it("rejects a receipt whose kind does not match the verifier", () => {
    const verification = buildJobVerificationReceipt(verificationPayload(), {
      privateKey,
      keyId: KEY_ID,
      issuedAt: ISSUED_AT,
      nonce: "nonce-0000000000000003",
    });
    const result = verifyJobExecutionReceipt(verification, { publicKey });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/^kind_mismatch/);
  });
});

describe("job verification receipt", () => {
  it("builds and verifies a canonical job.verification receipt", () => {
    const receipt = buildJobVerificationReceipt(verificationPayload(), {
      privateKey,
      keyId: KEY_ID,
      issuedAt: ISSUED_AT,
      nonce: "nonce-0000000000000004",
    });
    expect(receipt.kind).toBe("job.verification");
    const verified = verifyJobVerificationReceipt(receipt, { publicKey });
    expect(verified.ok).toBe(true);
    expect(verified.payload_errors).toEqual([]);
    expect(verified.payload).toMatchObject({
      decision: "accepted",
      verifier_principal_id: "principal_requester_01",
    });
    const summary = summarizeReceiptKind(receipt.kind, receipt.payload);
    expect(summary?.summary).toMatchObject({ decision: "accepted" });
  });

  it("rejects a registered kind whose payload lacks its marker", () => {
    const mismatched = signReceipt(
      {
        ...verificationPayload(),
        schema: "dirgha.job.execution-receipt/v1",
      } as unknown as Record<string, unknown>,
      privateKey,
      {
        keyId: KEY_ID,
        kind: "job.verification",
        issuedAt: ISSUED_AT,
        nonce: "nonce-0000000000000005",
      },
    );
    const result = verifyReceipt(mismatched, { publicKey });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("kind_payload_mismatch");
  });
});

describe("execution receipt and payment receipt are separate", () => {
  const executionReceipt = buildJobExecutionReceipt(executionPayload(), {
    privateKey,
    keyId: KEY_ID,
    issuedAt: ISSUED_AT,
    nonce: "nonce-0000000000000006",
  });
  const executionDigest = jobReceiptDigest(executionReceipt);

  function paymentReceipt(
    overrides: Partial<PaymentReceiptRef> = {},
  ): PaymentReceiptRef {
    return {
      ...createPaymentReceiptRef({
        kind: "payment.release",
        rail_state: "simulated_confirmed",
        rail_ref: "sim-release-0001",
        amount: { amount_minor: "70000", currency: "usd_cents" },
        issued_at: "2026-12-27T12:05:00Z",
        simulated: true,
      }),
      ...overrides,
    };
  }

  it("derives the execution receipt digest from the canonical envelope", () => {
    expect(executionDigest).toBe(canonicalReceiptDigest(executionReceipt));
    expect(executionDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  it("never treats an execution receipt, pending release or attempted spend as paid", () => {
    const base = {
      funds_state: "released",
      external_state: "simulated_confirmed",
      operation_status: "completed",
      payment_receipt: paymentReceipt(),
      execution_receipt_digest: executionDigest,
    };
    expect(isJobPaid(base)).toBe(true);
    expect(jobPaymentStatus(base)).toBe("paid");

    expect(isJobPaid({ ...base, funds_state: "reserved" })).toBe(false);
    expect(isJobPaid({ ...base, funds_state: "release_pending" })).toBe(false);
    expect(isJobPaid({ ...base, external_state: "pending" })).toBe(false);
    expect(isJobPaid({ ...base, external_state: "failed" })).toBe(false);
    expect(isJobPaid({ ...base, operation_status: "pending" })).toBe(false);
    expect(isJobPaid({ ...base, payment_receipt: null })).toBe(false);
    expect(
      isJobPaid({
        ...base,
        payment_receipt: paymentReceipt({ rail_state: "pending" }),
      }),
    ).toBe(false);
    expect(
      isJobPaid({
        ...base,
        payment_receipt: paymentReceipt({ rail_state: "failed" }),
      }),
    ).toBe(false);
    expect(
      isJobPaid({
        ...base,
        payment_receipt: paymentReceipt({ kind: "job.execution" }),
      }),
    ).toBe(false);
    expect(
      isJobPaid({
        ...base,
        payment_receipt: paymentReceipt({ receipt_digest: executionDigest }),
      }),
    ).toBe(false);
    expect(
      isJobPaid({
        funds_state: "reserved",
        external_state: "simulated_confirmed",
        operation_status: "completed",
        payment_receipt: null,
        execution_receipt_digest: executionDigest,
      }),
    ).toBe(false);
  });

  it("accepts a live-rail confirmed state and reports pending/failed/refunded honestly", () => {
    const confirmed = {
      funds_state: "released",
      external_state: "confirmed",
      operation_status: "completed",
      payment_receipt: paymentReceipt({ rail_state: "confirmed", simulated: false }),
    };
    expect(isJobPaid(confirmed)).toBe(true);
    expect(
      jobPaymentStatus({
        funds_state: "release_pending",
        external_state: "pending",
        operation_status: "pending",
      }),
    ).toBe("pending");
    expect(
      jobPaymentStatus({
        funds_state: "funding_failed",
        external_state: "failed",
        operation_status: "failed",
      }),
    ).toBe("failed");
    expect(
      jobPaymentStatus({
        funds_state: "refunded",
        external_state: "simulated_confirmed",
        operation_status: "completed",
      }),
    ).toBe("refunded");
    expect(
      jobPaymentStatus({
        funds_state: "reserved",
        external_state: "simulated_confirmed",
        operation_status: "completed",
      }),
    ).toBe("unpaid");
  });

  it("checks milestone payment against the rail state", () => {
    expect(
      isMilestonePaid({ state: "released", payment_receipt: paymentReceipt() }),
    ).toBe(true);
    expect(
      isMilestonePaid({ state: "release_pending", payment_receipt: paymentReceipt() }),
    ).toBe(false);
    expect(
      isMilestonePaid({
        state: "released",
        payment_receipt: paymentReceipt({ rail_state: "pending" }),
      }),
    ).toBe(false);
    expect(isMilestonePaid({ state: "released", payment_receipt: null })).toBe(false);
  });

  it("creates deterministic payment receipt refs distinct from execution receipts", () => {
    const a = paymentReceipt();
    const b = paymentReceipt();
    expect(a).toEqual(b);
    expect(a.receipt_id).toMatch(/^pay_[a-f0-9]{24}$/);
    expect(a.receipt_digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(a.receipt_digest).not.toBe(executionDigest);
    expect(a.kind).toBe("payment.release");
  });
});
