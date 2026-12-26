/**
 * GPU v1 adapter tests: lossless round-trip with `dirgha.gpu-job.v1`,
 * legacy digest binding, fail-closed conversions and historical readability.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  canonicalJobToGpuJob,
  gpuJobToCanonicalJob,
  jobDocumentDigest,
  validateJobDocument,
  type JobDocument,
} from "../index.js";
import {
  gpuJobIdFromDigest,
  gpuJobSpecDigest,
  validateGpuJobSpec,
  type GpuJobSpec,
} from "../../gpu/job-spec.js";

const vectors = JSON.parse(
  readFileSync(new URL("../vectors/job-v1-vectors.json", import.meta.url), "utf8"),
) as {
  gpu_job_document: GpuJobSpec;
  gpu_job_digest: string;
  gpu_adapter_context: {
    requester: { principal_id: string; wallet_id: string; approval_policy_id: string };
    createdAt: string;
    expiresAt: string;
  };
  adapted_job: JobDocument;
  adapted_job_digest: string;
};

const NOW = new Date("2026-12-05T12:00:00Z");

describe("GPU v1 adapter", () => {
  it("adapts the docs/gpu-routing.md job document into a compute fulfillment profile", () => {
    const result = gpuJobToCanonicalJob(
      vectors.gpu_job_document,
      vectors.gpu_adapter_context,
      { now: NOW },
    );
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
    const job = result.job!;
    expect(job.schema).toBe("dirgha.job.v1");
    expect(job.job_id).toBe(gpuJobIdFromDigest(vectors.gpu_job_digest));
    expect(job.legacy).toEqual({
      schema: "dirgha.gpu-job.v1",
      job_digest: vectors.gpu_job_digest,
    });
    expect(job.fulfillment.kind).toBe("compute");
    expect(job.fulfillment.compute).toEqual({
      model: vectors.gpu_job_document.model,
      task_class: vectors.gpu_job_document.taskClass,
      estimated_gpu_seconds: vectors.gpu_job_document.estimatedGpuSeconds,
      idempotency_key: vectors.gpu_job_document.idempotencyKey,
    });
    expect(job.fulfillment.instruction_refs).toEqual([vectors.gpu_job_document.inputRef]);
    expect(job.fulfillment.delivery_deadline).toBe(vectors.gpu_job_document.deadline);
    expect(job.worker_constraints.jurisdictions).toEqual([vectors.gpu_job_document.region]);
    expect(job.worker_constraints.max_price).toEqual({
      amount_minor: "1000",
      currency: "usd_cents",
    });
    expect(job.milestones).toHaveLength(1);
    expect(job.milestones[0]!.amount).toEqual({
      amount_minor: "1000",
      currency: "usd_cents",
    });
    expect(job.payment.zero_rake).toBe(true);
    expect(job.payment.platform_fee_minor).toBe("0");
    expect(jobDocumentDigest(job)).toBe(vectors.adapted_job_digest);
    expect(jobDocumentDigest(job)).toBe(jobDocumentDigest(vectors.adapted_job));
  });

  it("round-trips back to the exact same GPU document and digest", () => {
    const adapted = gpuJobToCanonicalJob(
      vectors.gpu_job_document,
      vectors.gpu_adapter_context,
      { now: NOW },
    );
    expect(adapted.valid).toBe(true);
    const back = canonicalJobToGpuJob(adapted.job!);
    expect(back.errors).toEqual([]);
    expect(back.valid).toBe(true);
    expect(back.gpu).toEqual(vectors.gpu_job_document);
    expect(back.legacyDigest).toBe(vectors.gpu_job_digest);
    expect(gpuJobSpecDigest(back.gpu!)).toBe(vectors.gpu_job_digest);
    expect(validateGpuJobSpec(back.gpu!, { now: new Date(0) }).valid).toBe(true);
  });

  it("does not mutate the input GPU document or context", () => {
    const gpuCopy = JSON.parse(JSON.stringify(vectors.gpu_job_document)) as GpuJobSpec;
    const contextCopy = JSON.parse(JSON.stringify(vectors.gpu_adapter_context));
    gpuJobToCanonicalJob(gpuCopy, contextCopy, { now: NOW });
    expect(gpuCopy).toEqual(vectors.gpu_job_document);
    expect(contextCopy).toEqual(vectors.gpu_adapter_context);
  });

  it("keeps historical GPU documents readable without a clock and rejects expired ones with a clock", () => {
    const historical = gpuJobToCanonicalJob(
      vectors.gpu_job_document,
      vectors.gpu_adapter_context,
    );
    expect(historical.valid).toBe(true);
    const expired = gpuJobToCanonicalJob(
      vectors.gpu_job_document,
      vectors.gpu_adapter_context,
      { now: new Date("2026-12-07T00:00:00Z") },
    );
    expect(expired.valid).toBe(false);
    expect(expired.errors).toContain("gpu_deadline_not_in_future");
  });

  it("round-trips a fine-tuning GPU document", () => {
    const gpu: GpuJobSpec = {
      schemaVersion: "dirgha.gpu-job.v1",
      model: "org/tiny-model@rev1",
      taskClass: "fine-tuning",
      inputRef: `sha256:${"b".repeat(64)}`,
      maxSpendUsd: 0.79,
      deadline: "2027-02-01T00:00:00.000Z",
      region: "EU",
      idempotencyKey: "ft-job-0001",
      estimatedGpuSeconds: 7200,
    };
    const adapted = gpuJobToCanonicalJob(gpu, {
      requester: vectors.gpu_adapter_context.requester,
      createdAt: "2027-01-01T00:00:00Z",
    });
    expect(adapted.valid).toBe(true);
    expect(adapted.job!.worker_constraints.max_price.amount_minor).toBe("79");
    expect(adapted.job!.worker_constraints.required_capabilities).toEqual([
      "compute.gpu.fine-tuning",
    ]);
    const back = canonicalJobToGpuJob(adapted.job!);
    expect(back.valid).toBe(true);
    expect(back.gpu).toEqual(gpu);
  });

  it("fails closed on unknown GPU fields and non-cent-representable spend", () => {
    const unknown = gpuJobToCanonicalJob(
      { ...vectors.gpu_job_document, command: "rm -rf /" },
      vectors.gpu_adapter_context,
    );
    expect(unknown.valid).toBe(false);
    expect(unknown.errors).toContain("unknown_field:command");

    const tooPrecise = gpuJobToCanonicalJob(
      { ...vectors.gpu_job_document, maxSpendUsd: 0.001 },
      vectors.gpu_adapter_context,
    );
    expect(tooPrecise.valid).toBe(false);
    expect(tooPrecise.errors.some((error) => error.startsWith("price_too_precise"))).toBe(true);

    const exponent = gpuJobToCanonicalJob(
      { ...vectors.gpu_job_document, maxSpendUsd: 1e-7 },
      vectors.gpu_adapter_context,
    );
    expect(exponent.valid).toBe(false);
    expect(exponent.errors).toContain("usd_amount_not_representable_in_cents");
  });

  it("refuses to convert a non-legacy job or a tampered legacy digest", () => {
    const plain = validateJobDocument(
      JSON.parse(
        readFileSync(new URL("../vectors/job-v1-vectors.json", import.meta.url), "utf8"),
      ).valid_job,
    ).job!;
    const notLegacy = canonicalJobToGpuJob(plain);
    expect(notLegacy.valid).toBe(false);
    expect(notLegacy.errors).toContain("legacy_binding_missing");

    const adapted = gpuJobToCanonicalJob(
      vectors.gpu_job_document,
      vectors.gpu_adapter_context,
      { now: NOW },
    ).job!;
    const tampered = JSON.parse(JSON.stringify(adapted)) as JobDocument;
    tampered.legacy!.job_digest = "0".repeat(64);
    const result = canonicalJobToGpuJob(tampered);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain("legacy_digest_mismatch");
  });
});
