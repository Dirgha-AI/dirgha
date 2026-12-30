/**
 * Golden-vector and schema-validation tests for `dirgha.job.v1`.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  JOB_MAX_DOCUMENT_BYTES,
  canonicalizeJob,
  checkZeroRakeAllocation,
  formatMinorUnits,
  jobDocumentDigest,
  jobTermsDigest,
  parsePriceToMinorUnits,
  prepareJobDraft,
  validateJobDocument,
  verifyRevisionChain,
  type Currency,
  type JobDocument,
} from "../index.js";

interface VectorFile {
  schema: string;
  valid_job: Record<string, unknown>;
  valid_job_canonical: string;
  valid_job_digest: string;
  valid_job_terms_digest: string;
  valid_job_public_projection: Record<string, unknown>;
  gpu_job_document: Record<string, unknown>;
  gpu_job_digest: string;
  gpu_adapter_context: Record<string, unknown>;
  adapted_job: Record<string, unknown>;
  adapted_job_digest: string;
  invalid_mutations: Array<{
    name: string;
    path: Array<string | number>;
    value: unknown;
    expected_error: string;
  }>;
  price_vectors: Array<{ input: string; currency: string; amount_minor: string }>;
  invalid_price_vectors: Array<{ input: string; currency: string; expected_error: string }>;
}

const vectors = JSON.parse(
  readFileSync(new URL("../vectors/job-v1-vectors.json", import.meta.url), "utf8"),
) as VectorFile;

const NOW = new Date("2026-12-26T12:00:00Z");

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function applyMutation(
  document: Record<string, unknown>,
  path: Array<string | number>,
  value: unknown,
): Record<string, unknown> {
  const copy = clone(document);
  let cursor: Record<string | number, unknown> = copy;
  for (let index = 0; index < path.length - 1; index += 1) {
    cursor = cursor[path[index]!] as Record<string | number, unknown>;
  }
  const last = path[path.length - 1]!;
  if (value === "__DELETE__") delete cursor[last];
  else cursor[last] = value;
  return copy;
}

describe("dirgha.job.v1 golden vectors", () => {
  it("validates the golden job and reproduces its canonical bytes and digests", () => {
    const result = validateJobDocument(vectors.valid_job, { now: NOW });
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
    expect(result.job).toBeDefined();
    const job = result.job as JobDocument;
    expect(canonicalizeJob(job)).toBe(vectors.valid_job_canonical);
    expect(jobDocumentDigest(job)).toBe(vectors.valid_job_digest);
    expect(jobTermsDigest(job)).toBe(vectors.valid_job_terms_digest);
    expect(jobDocumentDigest(job)).toMatch(/^[a-f0-9]{64}$/);
  });

  it("is byte-stable under harmless whitespace and key reordering", () => {
    const pretty = JSON.stringify(vectors.valid_job, null, 2);
    const compact = JSON.stringify(vectors.valid_job);
    const reordered = Object.fromEntries(
      Object.entries(vectors.valid_job).reverse(),
    );
    const a = validateJobDocument(JSON.parse(pretty), { now: NOW });
    const b = validateJobDocument(JSON.parse(compact), { now: NOW });
    const c = validateJobDocument(reordered, { now: NOW });
    expect(a.valid && b.valid && c.valid).toBe(true);
    expect(canonicalizeJob(a.job!)).toBe(canonicalizeJob(b.job!));
    expect(canonicalizeJob(a.job!)).toBe(canonicalizeJob(c.job!));
    expect(jobDocumentDigest(a.job!)).toBe(jobDocumentDigest(c.job!));
  });

  it("rejects every invalid mutation with its named error", () => {
    for (const mutation of vectors.invalid_mutations) {
      const mutated = applyMutation(vectors.valid_job, mutation.path, mutation.value);
      const result = validateJobDocument(mutated, { now: NOW });
      expect(result.valid, `${mutation.name} should be invalid`).toBe(false);
      expect(
        result.errors.some((error) => error.startsWith(mutation.expected_error)),
        `${mutation.name}: expected ${mutation.expected_error}, got ${result.errors.join(" | ")}`,
      ).toBe(true);
    }
  });

  it("rejects unknown fields at every level and never returns a partial job", () => {
    const top = validateJobDocument({ ...clone(vectors.valid_job), command: "rm -rf /" });
    expect(top.valid).toBe(false);
    expect(top.job).toBeUndefined();
    expect(top.errors).toContain("unknown_field:command");
    const nested = validateJobDocument(
      applyMutation(vectors.valid_job, ["requester", "role"], "admin"),
    );
    expect(nested.valid).toBe(false);
    expect(nested.errors).toContain("unknown_field:requester.role");
  });

  it("enforces freshness only when a clock is supplied", () => {
    const before = validateJobDocument(vectors.valid_job, { now: NOW });
    expect(before.valid).toBe(true);
    const after = validateJobDocument(vectors.valid_job, {
      now: new Date("2027-01-07T00:00:00Z"),
    });
    expect(after.valid).toBe(false);
    expect(after.errors).toContain("job_expired");
    expect(after.errors).toContain("delivery_deadline_not_in_future");
    expect(after.errors).toContain("review_deadline_not_in_future");
    const structural = validateJobDocument(vectors.valid_job);
    expect(structural.valid).toBe(true);
  });

  it("rejects oversized documents and control characters", () => {
    const huge = applyMutation(vectors.valid_job, ["milestones", 0, "title"], "x".repeat(300));
    const hugeResult = validateJobDocument(huge);
    expect(hugeResult.valid).toBe(false);
    expect(hugeResult.errors.some((error) => error.startsWith("milestone_title_invalid"))).toBe(true);

    const control = applyMutation(vectors.valid_job, ["milestones", 0, "title"], "bad\u0007title");
    const controlResult = validateJobDocument(control);
    expect(controlResult.valid).toBe(false);
    expect(controlResult.errors).toContain("control_character_in:milestones[0].title");

    const bigSchema = applyMutation(vectors.valid_job, ["fulfillment", "input_schema"], {
      description: "x".repeat(JOB_MAX_DOCUMENT_BYTES),
    });
    const bigResult = validateJobDocument(bigSchema);
    expect(bigResult.valid).toBe(false);
    expect(bigResult.errors.some((error) => error.startsWith("job_document_too_large"))).toBe(true);
  });

  it("validates a revision 2 document against the previous revision digest", () => {
    const revision2 = clone(vectors.valid_job);
    revision2.revision = 2;
    revision2.created_at = "2026-12-28T10:00:00Z";
    revision2.terms_integrity = {
      canonicalization: "RFC8785",
      previous_revision_digest: vectors.valid_job_terms_digest,
    };
    const result = validateJobDocument(revision2, { now: NOW });
    expect(result.valid).toBe(true);
    const first = validateJobDocument(vectors.valid_job, { now: NOW }).job!;
    const second = result.job!;
    expect(verifyRevisionChain(first, second)).toEqual([]);

    const wrong = clone(revision2);
    wrong.terms_integrity = {
      canonicalization: "RFC8785",
      previous_revision_digest: `sha256:${"0".repeat(64)}`,
    };
    const wrongResult = validateJobDocument(wrong, { now: NOW });
    expect(wrongResult.valid).toBe(true);
    expect(verifyRevisionChain(first, wrongResult.job!)).toContain(
      "previous_revision_digest_mismatch",
    );
  });

  it("enforces the zero-rake allocation invariant", () => {
    const job = validateJobDocument(vectors.valid_job, { now: NOW }).job!;
    expect(checkZeroRakeAllocation(job, "100000")).toEqual({ ok: true, errors: [] });
    const mismatch = checkZeroRakeAllocation(job, "90000");
    expect(mismatch.ok).toBe(false);
    expect(mismatch.errors).toContain("milestone_sum_not_equal_accepted_amount");
    const tampered = clone(job) as JobDocument;
    (tampered.payment as { platform_fee_minor: string }).platform_fee_minor = "100";
    expect(checkZeroRakeAllocation(tampered, "100000").errors).toContain(
      "platform_fee_must_be_zero",
    );
  });

  it("prepares a draft by filling job_id and created_at and emits preview warnings", () => {
    const draft = clone(vectors.valid_job);
    delete draft.job_id;
    delete draft.created_at;
    draft.milestones = [
      {
        milestone_id: "ms_1",
        title: "Partial allocation",
        amount: { amount_minor: "40000", currency: "usd_cents" },
        verification: { method: "requester" },
      },
    ];
    draft.payment = {
      rail: "bounded_stable_balance",
      escrow_policy: "full-reservation-before-start",
      zero_rake: true,
      third_party_cost_terms_ref: null,
      platform_fee_minor: "0",
    };
    draft.acceptance = {
      requester_release_required: true,
      review_deadline: "2027-01-06T10:00:00Z",
      dispute_policy_ref: "dsp_standard_v1",
      auto_release_on_review_expiry: true,
    };
    draft.discovery = {
      visibility: "public",
      public_summary_ref: "summary_approved_01",
    };
    const prepared = prepareJobDraft(draft, { now: NOW, jobId: "job_generated_0001" });
    expect(prepared.valid).toBe(true);
    expect(prepared.job?.job_id).toBe("job_generated_0001");
    expect(prepared.job?.created_at).toBe(NOW.toISOString());
    expect(prepared.warnings).toContain("milestone_sum_below_max_price");
    expect(prepared.warnings).toContain("third_party_cost_terms_not_disclosed");
    expect(prepared.warnings).toContain("auto_release_on_review_expiry_enabled");
    expect(prepared.warnings).toContain("public_listing_requires_approved_redacted_summary");
  });
});

describe("exact money parsing", () => {
  it("parses every golden price vector without floating point", () => {
    const formatted: Record<string, string> = {
      "250.00": "250.00",
      "0.79": "0.79",
      "10": "10.00",
      "1.5": "1.500000",
      "25000": "25000",
    };
    for (const vector of vectors.price_vectors) {
      const result = parsePriceToMinorUnits(vector.input, vector.currency as Currency);
      expect(result, `${vector.input} ${vector.currency}`).toEqual({
        ok: true,
        amount_minor: vector.amount_minor,
      });
      expect(formatMinorUnits(vector.amount_minor, vector.currency as Currency)).toBe(
        formatted[vector.input],
      );
    }
  });

  it("refuses over-precise, negative and exponent prices", () => {
    for (const vector of vectors.invalid_price_vectors) {
      const result = parsePriceToMinorUnits(vector.input, vector.currency as Currency);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.startsWith(vector.expected_error)).toBe(true);
    }
  });

  it("formats minor units back to decimal strings", () => {
    expect(formatMinorUnits("25000", "usd_cents")).toBe("250.00");
    expect(formatMinorUnits("79", "usd_cents")).toBe("0.79");
    expect(formatMinorUnits("1500000", "micro_usdc")).toBe("1.500000");
    expect(formatMinorUnits("25000", "sats")).toBe("25000");
  });
});
