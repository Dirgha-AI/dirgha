/**
 * Public/private projection tests: strict allowlist, redaction and no leaks.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  assertPublicProjectionSafe,
  canPublishPublicly,
  gpuJobToCanonicalJob,
  privateJobProjection,
  publicJobId,
  publicJobProjection,
  validateJobDocument,
  type JobDocument,
} from "../index.js";

const vectors = JSON.parse(
  readFileSync(new URL("../vectors/job-v1-vectors.json", import.meta.url), "utf8"),
) as {
  valid_job: Record<string, unknown>;
  valid_job_public_projection: Record<string, unknown>;
  gpu_job_document: Record<string, unknown>;
  gpu_adapter_context: {
    requester: { principal_id: string; wallet_id: string; approval_policy_id: string };
    createdAt: string;
    expiresAt: string;
  };
};

const NOW = new Date("2026-12-26T12:00:00Z");

function validJob(): JobDocument {
  const result = validateJobDocument(vectors.valid_job, { now: NOW });
  if (!result.valid || !result.job) throw new Error(result.errors.join("; "));
  return result.job;
}

describe("public/private projections", () => {
  it("matches the golden public projection", () => {
    const job = validJob();
    const projection = publicJobProjection(job);
    expect(projection).toEqual(vectors.valid_job_public_projection);
    expect(projection.public_job_id).toBe(publicJobId(job.job_id));
    expect(projection.public_job_id).not.toBe(job.job_id);
    expect(projection.terms_digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(projection.zero_rake).toBe(true);
    expect(projection.platform_fee_minor).toBe("0");
  });

  it("leaks no private values or private field names", () => {
    const job = validJob();
    const projection = publicJobProjection(job);
    expect(assertPublicProjectionSafe(projection, job)).toEqual([]);
    const serialized = JSON.stringify(projection);
    expect(serialized).not.toContain(job.job_id);
    expect(serialized).not.toContain(job.requester.principal_id);
    expect(serialized).not.toContain(job.requester.wallet_id);
    expect(serialized).not.toContain(job.requester.approval_policy_id);
    expect(serialized).not.toContain(job.fulfillment.instruction_refs[0]!);
    expect(serialized).not.toContain("Agreed deliverable");
    expect(serialized).not.toContain("input_schema");
    expect(serialized).not.toContain("instruction_refs");
    expect(serialized).not.toContain('"requester":');
  });

  it("redacts legacy GPU binding and compute idempotency key", () => {
    const adapted = gpuJobToCanonicalJob(
      vectors.gpu_job_document,
      vectors.gpu_adapter_context,
      { now: new Date("2026-12-05T12:00:00Z") },
    );
    expect(adapted.valid).toBe(true);
    const job = adapted.job!;
    const projection = publicJobProjection(job);
    expect(assertPublicProjectionSafe(projection, job)).toEqual([]);
    const serialized = JSON.stringify(projection);
    expect(serialized).not.toContain(job.legacy!.job_digest);
    expect(serialized).not.toContain(job.fulfillment.compute!.idempotency_key);
    expect(serialized).not.toContain(job.fulfillment.instruction_refs[0]!);
    expect(projection.fulfillment_kind).toBe("compute");
    expect(projection.required_capabilities).toEqual(["compute.gpu.batch-inference"]);
  });

  it("includes the public projection in the private view only when visibility is public", () => {
    const job = validJob();
    const privateView = privateJobProjection(job);
    expect(privateView.schema).toBe("dirgha.job-private.v1");
    expect(privateView.job).toEqual(job);
    expect(privateView.public_projection).toBeNull();
    expect(privateView.redacted_fields).toContain("requester");
    expect(privateView.redacted_fields).toContain("fulfillment.instruction_refs");
    expect(canPublishPublicly(job)).toBe(false);

    const publicJob: JobDocument = {
      ...job,
      discovery: { visibility: "public", public_summary_ref: "summary_approved_01" },
    };
    const publicPrivateView = privateJobProjection(publicJob);
    expect(publicPrivateView.public_projection).toEqual(publicJobProjection(publicJob));
    expect(canPublishPublicly(publicJob)).toBe(true);
  });
});
