/**
 * Local simulated Abundance service tests: full order → escrow → delivery →
 * verification → release → receipt flow, approvals, caps, idempotency,
 * pending rail reconciliation, disputes/refunds and persistence.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  InMemoryJobsService,
  PendingRail,
  ServiceRefusal,
  SimulatedRail,
  acceptedTermsDigest,
  buildJobExecutionReceipt,
  buildJobVerificationReceipt,
  createFileBackedMockService,
  isJobPaid,
  isMilestonePaid,
  jobDocumentDigest,
  jobReceiptDigest,
  jobTermsDigest,
  validateJobDocument,
  type JobDocument,
  type JobExecutionPayload,
  type JobVerificationPayload,
  type MutationContext,
} from "../index.js";
import { toPrivateKeyObject } from "../../receipts/index.js";

const vectors = JSON.parse(
  readFileSync(new URL("../vectors/job-v1-vectors.json", import.meta.url), "utf8"),
) as { valid_job: Record<string, unknown> };

const REQUESTER = "principal_requester_01";
const WORKER = "principal_worker_01";
const APPROVER = "principal_approver_01";
const APPROVER_2 = "principal_approver_02";
const workerKey = toPrivateKeyObject(Buffer.alloc(32, 0x33));
const requesterKey = toPrivateKeyObject(Buffer.alloc(32, 0x44));

let counter = 0;
let jobCounter = 0;
function key(prefix = "test"): string {
  counter += 1;
  return `${prefix}-key-${String(counter).padStart(8, "0")}`;
}

function ctx(
  actor: string,
  expectedRevision?: number,
  idempotencyKey = key("idem"),
): MutationContext {
  return {
    idempotencyKey,
    actor: { principal_id: actor },
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
  };
}

function makeJob(overrides: {
  jobId?: string;
  totalMinor?: string;
  firstMinor?: string;
  secondMinor?: string;
  visibility?: "private" | "public";
  publicSummaryRef?: string | null;
  excluded?: string[];
  requiredCapabilities?: string[];
} = {}): JobDocument {
  const total = overrides.totalMinor ?? "100000";
  const first = overrides.firstMinor ?? "70000";
  const second = overrides.secondMinor ?? "30000";
  const raw = JSON.parse(JSON.stringify(vectors.valid_job)) as Record<string, any>;
  jobCounter += 1;
  raw.job_id = overrides.jobId ?? `job_${String(jobCounter).padStart(8, "0")}a`;
  raw.worker_constraints.max_price.amount_minor = total;
  raw.milestones[0].amount.amount_minor = first;
  raw.milestones[1].amount.amount_minor = second;
  raw.worker_constraints.excluded_principal_ids = overrides.excluded ?? [];
  if (overrides.requiredCapabilities) {
    raw.worker_constraints.required_capabilities = overrides.requiredCapabilities;
  }
  if (overrides.visibility === "public") {
    raw.discovery = {
      visibility: "public",
      public_summary_ref: overrides.publicSummaryRef ?? "summary_approved_01",
    };
  }
  const validated = validateJobDocument(raw, { now: new Date("2026-12-27T10:05:00Z") });
  if (!validated.valid || !validated.job) throw new Error(validated.errors.join("; "));
  return validated.job;
}

function makeService(options: {
  now?: () => Date;
  rail?: SimulatedRail | PendingRail;
  wallet?: { available_minor?: string; caps?: Record<string, unknown> };
  statePath?: string;
} = {}): InMemoryJobsService {
  return new InMemoryJobsService({
    now: options.now ?? (() => new Date("2026-12-27T10:05:00Z")),
    ...(options.rail ? { rail: options.rail } : {}),
    ...(options.wallet ? { wallet: options.wallet } : {}),
    ...(options.statePath ? { statePath: options.statePath } : {}),
    verifyExecutionReceipt: (receipt) => {
      // The mock verifies the receipt structure; signature verification is
      // exercised by the CLI/evidence tests with the public key.
      return receipt.kind === "job.execution";
    },
  });
}

async function publishAndAccept(
  service: InMemoryJobsService,
  job: JobDocument,
  options: { bidAmountMinor?: string; worker?: string } = {},
): Promise<{ bidId: string; acceptedTerms: string; revision: number }> {
  const created = await service.createJob({ job, ...ctx(REQUESTER) });
  const published = await service.publishJob(job.job_id, ctx(REQUESTER, created.revision));
  const bid = await service.submitBid(job.job_id, {
    worker_principal_id: options.worker ?? WORKER,
    party_type: "agent",
    capabilities: job.worker_constraints.required_capabilities,
    jurisdictions: job.worker_constraints.jurisdictions,
    amount: {
      amount_minor: options.bidAmountMinor ?? job.worker_constraints.max_price.amount_minor,
      currency: job.worker_constraints.max_price.currency,
    },
    delivery_deadline: job.fulfillment.delivery_deadline,
    validity_until: job.expires_at,
    ...ctx(options.worker ?? WORKER, published.revision),
  });
  const accepted = await service.acceptBid(
    job.job_id,
    bid.bid!.bid_id,
    ctx(REQUESTER, bid.revision),
  );
  return {
    bidId: bid.bid!.bid_id,
    acceptedTerms: accepted.order!.accepted_terms_digest!,
    revision: accepted.revision,
  };
}

function executionPayload(
  job: JobDocument,
  termsDigest: string,
  milestoneId: string,
  artifactDigest: string,
): JobExecutionPayload {
  const milestone = job.milestones.find((item) => item.milestone_id === milestoneId)!;
  return {
    schema: "dirgha.job.execution-receipt/v1",
    job_id: job.job_id,
    milestone_id: milestoneId,
    terms_digest: termsDigest,
    worker_principal_id: WORKER,
    worker_party_type: "agent",
    authorized_tools: ["artifact.hash"],
    limits: {
      max_tokens: 0,
      max_cost_minor: milestone.amount.amount_minor,
      currency: milestone.amount.currency,
      max_time_seconds: 3600,
    },
    artifact_digest: artifactDigest,
    artifact_bytes: 42,
    artifact_files: 1,
    result: "completed",
    started_at: "2026-12-27T10:10:00Z",
    ended_at: "2026-12-27T10:20:00Z",
  };
}

function verificationPayload(
  job: JobDocument,
  termsDigest: string,
  milestoneId: string,
  executionDigest: string,
  decision: JobVerificationPayload["decision"] = "accepted",
): JobVerificationPayload {
  return {
    schema: "dirgha.job.verification-receipt/v1",
    job_id: job.job_id,
    milestone_id: milestoneId,
    terms_digest: termsDigest,
    execution_receipt_digest: executionDigest,
    decision,
    verifier_principal_id: REQUESTER,
    reasons: ["matches the agreed deliverable"],
    evidence_refs: [],
    verified_at: "2026-12-27T10:30:00Z",
  };
}

async function deliverAndVerify(
  service: InMemoryJobsService,
  job: JobDocument,
  termsDigest: string,
  milestoneId: string,
  revision: number,
): Promise<{ revision: number; executionDigest: string }> {
  const artifactDigest = `sha256:${"9".repeat(64)}`;
  const execution = buildJobExecutionReceipt(
    executionPayload(job, termsDigest, milestoneId, artifactDigest),
    { privateKey: workerKey, keyId: "worker-key-01", issuedAt: "2026-12-27T10:20:00Z", nonce: `nonce-${key()}` },
  );
  const executionDigest = jobReceiptDigest(execution);
  const delivered = await service.submitDelivery(job.job_id, {
    milestone_id: milestoneId,
    artifact_digest: artifactDigest,
    artifact_bytes: 42,
    artifact_files: 1,
    execution_receipt: execution,
    execution_receipt_digest: executionDigest,
    submitted_by: WORKER,
    ...ctx(WORKER, revision),
  });
  const verification = buildJobVerificationReceipt(
    verificationPayload(job, termsDigest, milestoneId, executionDigest),
    { privateKey: requesterKey, keyId: "requester-key-01", issuedAt: "2026-12-27T10:30:00Z", nonce: `nonce-${key()}` },
  );
  const verified = await service.verifyMilestone(job.job_id, milestoneId, {
    decision: "accepted",
    verifier_principal_id: REQUESTER,
    reasons: ["matches the agreed deliverable"],
    evidence_refs: [],
    verification_receipt: verification,
    ...ctx(REQUESTER, delivered.revision),
  });
  return { revision: verified.revision, executionDigest };
}

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("InMemoryJobsService full flow", () => {
  it("runs draft → publish → bid → accept → approval → fund → deliver → verify → release → receipts", async () => {
    const service = makeService();
    const job = makeJob();
    const created = await service.createJob({ job, ...ctx(REQUESTER) });
    expect(created).toMatchObject({
      job_id: job.job_id,
      revision: 1,
      job_state: "draft",
      funds_state: "unfunded",
      execution_state: "not_started",
      operation_status: "completed",
      simulated: true,
    });
    expect(created.next_allowed_actions).toEqual(["publish", "cancel"]);

    const published = await service.publishJob(job.job_id, ctx(REQUESTER, created.revision));
    expect(published.job_state).toBe("published");
    expect(published.revision).toBe(2);

    const bid = await service.submitBid(job.job_id, {
      worker_principal_id: WORKER,
      party_type: "agent",
      capabilities: ["digital.research"],
      jurisdictions: ["NL"],
      amount: { amount_minor: "100000", currency: "usd_cents" },
      delivery_deadline: job.fulfillment.delivery_deadline,
      validity_until: job.expires_at,
      ...ctx(WORKER, published.revision),
    });
    expect(bid.bid?.status).toBe("submitted");
    expect(bid.bid?.terms_digest).toBe(jobTermsDigest(job));
    expect(bid.bid?.signature).toMatch(/^simulated:/);

    const accepted = await service.acceptBid(
      job.job_id,
      bid.bid!.bid_id,
      ctx(REQUESTER, bid.revision),
    );
    expect(accepted).toMatchObject({
      job_state: "accepted",
      funds_state: "unfunded",
      execution_state: "not_started",
      accepted: true,
      funding_required: true,
    });
    expect(accepted.order?.accepted_terms_digest).toBe(
      acceptedTermsDigest(jobDocumentDigest(job), bid.bid!.bid_digest),
    );

    const funded = await service.fundJob(job.job_id, ctx(REQUESTER, accepted.revision));
    expect(funded).toMatchObject({
      job_state: "funding_pending",
      funds_state: "funding_pending",
      operation_status: "pending",
      external_state: "not_applicable",
    });
    expect(funded.approval).toBeDefined();
    expect(funded.approval).toMatchObject({
      kind: "funding",
      status: "pending",
      required_approvals: 1,
      beneficiary_principal_id: WORKER,
      accepted_terms_digest: accepted.order?.accepted_terms_digest,
      amount: { amount_minor: "100000", currency: "usd_cents" },
    });
    const beforeApproval = await service.getWalletBalance();
    expect(beforeApproval).toMatchObject({
      available_minor: "500000",
      reserved_minor: "0",
      pending_minor: "0",
    });

    const approved = await service.approve(
      funded.approval!.approval_id,
      ctx(APPROVER, funded.revision),
    );
    expect(approved.applied).toBe(true);
    expect(approved.approval.status).toBe("approved");
    expect(approved.job).toMatchObject({
      job_state: "active",
      funds_state: "reserved",
      execution_state: "not_started",
      external_state: "simulated_confirmed",
      operation_status: "completed",
    });
    const afterApproval = await service.getWalletBalance();
    expect(afterApproval).toMatchObject({
      available_minor: "400000",
      reserved_minor: "100000",
      pending_minor: "0",
    });

    const termsDigest = accepted.order!.accepted_terms_digest!;
    const first = await deliverAndVerify(
      service,
      job,
      termsDigest,
      "ms_1",
      approved.job!.revision,
    );
    expect(first.executionDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    const afterFirstVerify = await service.getJob(job.job_id);
    expect(afterFirstVerify).toMatchObject({
      job_state: "review",
      execution_state: "verified",
      funds_state: "reserved",
    });

    const releasedFirst = await service.releaseMilestone(
      job.job_id,
      "ms_1",
      ctx(REQUESTER, first.revision),
    );
    expect(releasedFirst.job_state).toBe("active");
    expect(releasedFirst.funds_state).toBe("reserved");
    expect(releasedFirst.external_state).toBe("simulated_confirmed");
    expect(releasedFirst.payment_receipt?.kind).toBe("payment.release");
    expect(releasedFirst.payment_receipt?.rail_state).toBe("simulated_confirmed");
    expect(releasedFirst.paid).toBe(false);
    expect(isJobPaid(releasedFirst.order!)).toBe(false);
    const ms1 = releasedFirst.order!.milestones.find((item) => item.milestone_id === "ms_1")!;
    expect(isMilestonePaid(ms1)).toBe(true);
    expect(ms1.payment_receipt?.receipt_digest).not.toBe(first.executionDigest);
    expect((await service.getWalletBalance()).reserved_minor).toBe("30000");

    const second = await deliverAndVerify(
      service,
      job,
      termsDigest,
      "ms_2",
      releasedFirst.revision,
    );
    const releasedSecond = await service.releaseMilestone(
      job.job_id,
      "ms_2",
      ctx(REQUESTER, second.revision),
    );
    expect(releasedSecond).toMatchObject({
      job_state: "completed",
      funds_state: "released",
      execution_state: "completed",
      external_state: "simulated_confirmed",
      operation_status: "completed",
      paid: true,
      payment_status: "paid",
    });
    expect(isJobPaid(releasedSecond.order!)).toBe(true);
    const finalWallet = await service.getWalletBalance();
    expect(finalWallet).toMatchObject({
      available_minor: "400000",
      reserved_minor: "0",
      pending_minor: "0",
    });

    const receipts = await service.getReceipts(job.job_id);
    const kinds = receipts.receipts.map((receipt) => receipt.kind);
    expect(kinds).toContain("order");
    expect(kinds.filter((kind) => kind === "execution")).toHaveLength(2);
    expect(kinds.filter((kind) => kind === "verification")).toHaveLength(2);
    expect(kinds.filter((kind) => kind === "payment")).toHaveLength(2);
    expect(kinds.filter((kind) => kind === "external")).toHaveLength(2);
    expect(kinds).toContain("spend");
    const paymentRefs = receipts.receipts.filter((receipt) => receipt.kind === "payment");
    expect(paymentRefs.every((receipt) => receipt.state === "simulated_confirmed")).toBe(true);
    const executionRefs = receipts.receipts.filter((receipt) => receipt.kind === "execution");
    expect(
      paymentRefs.some((payment) =>
        executionRefs.some((execution) => execution.digest === payment.digest),
      ),
    ).toBe(false);
  });

  it("enforces idempotency keys and rejects key reuse with a different payload", async () => {
    const service = makeService();
    const job = makeJob();
    const idem = "idem-create-0001";
    const first = await service.createJob({ job, ...ctx(REQUESTER, undefined, idem) });
    const replay = await service.createJob({ job, ...ctx(REQUESTER, undefined, idem) });
    expect(replay).toEqual(first);
    await expect(
      service.createJob({
        job: { ...job, revision: 1, expires_at: "2027-01-04T10:00:00Z" },
        ...ctx(REQUESTER, undefined, idem),
      }),
    ).rejects.toMatchObject({ code: "idempotency_key_reuse", httpStatus: 409 });
    await expect(
      service.createJob({ job, ...ctx(REQUESTER, undefined, "short") }),
    ).rejects.toMatchObject({ code: "idempotency_key_required", httpStatus: 422 });
  });

  it("rejects stale revisions and unauthorized actors", async () => {
    const service = makeService();
    const job = makeJob();
    const created = await service.createJob({ job, ...ctx(REQUESTER) });
    await expect(
      service.publishJob(job.job_id, ctx(REQUESTER, 99)),
    ).rejects.toMatchObject({ code: "stale_revision", httpStatus: 409 });
    await expect(
      service.publishJob(job.job_id, ctx("principal_other_01", created.revision)),
    ).rejects.toMatchObject({ code: "requester_only", httpStatus: 403 });
    const published = await service.publishJob(job.job_id, ctx(REQUESTER, created.revision));
    await expect(
      service.submitBid(job.job_id, {
        worker_principal_id: WORKER,
        party_type: "agent",
        capabilities: ["digital.research"],
        jurisdictions: ["NL"],
        amount: { amount_minor: "100000", currency: "usd_cents" },
        delivery_deadline: job.fulfillment.delivery_deadline,
        validity_until: job.expires_at,
        ...ctx("principal_other_02", published.revision),
      }),
    ).rejects.toMatchObject({ code: "worker_actor_mismatch", httpStatus: 403 });
  });

  it("refuses bids that break price, milestone, capability, exclusion or expiry rules", async () => {
    const service = makeService();
    const job = makeJob({ excluded: ["principal_excluded_01"] });
    const created = await service.createJob({ job, ...ctx(REQUESTER) });
    const published = await service.publishJob(job.job_id, ctx(REQUESTER, created.revision));
    const baseBid = {
      worker_principal_id: WORKER,
      party_type: "agent" as const,
      capabilities: ["digital.research"],
      jurisdictions: ["NL"],
      amount: { amount_minor: "100000", currency: "usd_cents" as const },
      delivery_deadline: job.fulfillment.delivery_deadline,
      validity_until: job.expires_at,
    };
    await expect(
      service.submitBid(job.job_id, {
        ...baseBid,
        amount: { amount_minor: "90000", currency: "usd_cents" },
        ...ctx(WORKER, published.revision),
      }),
    ).rejects.toMatchObject({ code: "bid_amount_must_equal_milestone_sum", httpStatus: 422 });
    await expect(
      service.submitBid(job.job_id, {
        ...baseBid,
        amount: { amount_minor: "120000", currency: "usd_cents" },
        ...ctx(WORKER, published.revision),
      }),
    ).rejects.toMatchObject({ code: "bid_above_max_price", httpStatus: 422 });
    await expect(
      service.submitBid(job.job_id, {
        ...baseBid,
        capabilities: ["digital.other"],
        ...ctx(WORKER, published.revision),
      }),
    ).rejects.toMatchObject({ code: "missing_required_capability", httpStatus: 422 });
    await expect(
      service.submitBid(job.job_id, {
        ...baseBid,
        worker_principal_id: "principal_excluded_01",
        ...ctx("principal_excluded_01", published.revision),
      }),
    ).rejects.toMatchObject({ code: "worker_excluded", httpStatus: 403 });
    await expect(
      service.submitBid(job.job_id, {
        ...baseBid,
        validity_until: "2026-12-27T09:00:00Z",
        ...ctx(WORKER, published.revision),
      }),
    ).rejects.toMatchObject({ code: "bid_expired", httpStatus: 422 });
  });

  it("refuses a bid whose validity window closes before acceptance", async () => {
    let nowMs = Date.parse("2026-12-27T10:05:00Z");
    const service = makeService({ now: () => new Date(nowMs) });
    const job = makeJob();
    const created = await service.createJob({ job, ...ctx(REQUESTER) });
    const published = await service.publishJob(job.job_id, ctx(REQUESTER, created.revision));
    const bid = await service.submitBid(job.job_id, {
      worker_principal_id: WORKER,
      party_type: "agent",
      capabilities: ["digital.research"],
      jurisdictions: ["NL"],
      amount: { amount_minor: "100000", currency: "usd_cents" },
      delivery_deadline: job.fulfillment.delivery_deadline,
      validity_until: "2026-12-27T11:00:00Z",
      ...ctx(WORKER, published.revision),
    });
    nowMs = Date.parse("2026-12-27T12:00:00Z");
    await expect(
      service.acceptBid(job.job_id, bid.bid!.bid_id, ctx(REQUESTER, bid.revision)),
    ).rejects.toMatchObject({ code: "bid_expired", httpStatus: 409 });
  });
});

describe("caps, approvals and funding failures", () => {
  it("refuses funding above a wallet cap without moving funds", async () => {
    const service = makeService({
      wallet: {
        caps: {
          per_transaction_max_minor: "50000",
          approval_threshold_minor: "200000",
        },
      },
    });
    const job = makeJob();
    const { revision } = await publishAndAccept(service, job);
    const funded = await service.fundJob(job.job_id, ctx(REQUESTER, revision));
    expect(funded).toMatchObject({
      job_state: "accepted",
      funds_state: "unfunded",
      operation_status: "refused",
      code: "cap_exceeded:per_transaction",
    });
    expect(await service.getWalletBalance()).toMatchObject({
      available_minor: "500000",
      reserved_minor: "0",
    });
  });

  it("marks the order funding_failed when the wallet balance is insufficient", async () => {
    const service = makeService({
      wallet: { available_minor: "1000", caps: { approval_threshold_minor: "200000" } },
    });
    const job = makeJob();
    const { revision } = await publishAndAccept(service, job);
    const funded = await service.fundJob(job.job_id, ctx(REQUESTER, revision));
    expect(funded).toMatchObject({
      job_state: "funding_failed",
      funds_state: "funding_failed",
      external_state: "failed",
      operation_status: "failed",
      code: "insufficient_funds",
    });
    expect((await service.getWalletBalance()).available_minor).toBe("1000");
  });

  it("requires two distinct approvers when the policy demands dual approval", async () => {
    const service = makeService({
      wallet: { caps: { min_approvals: 2, approval_threshold_minor: "0" } },
    });
    const job = makeJob({ totalMinor: "40000", firstMinor: "30000", secondMinor: "10000" });
    const { revision } = await publishAndAccept(service, job);
    const funded = await service.fundJob(job.job_id, ctx(REQUESTER, revision));
    expect(funded.operation_status).toBe("pending");
    expect(funded.approval?.required_approvals).toBe(2);
    const first = await service.approve(
      funded.approval!.approval_id,
      ctx(APPROVER, funded.revision),
    );
    expect(first.applied).toBe(false);
    expect(first.approval.status).toBe("pending");
    await expect(
      service.approve(funded.approval!.approval_id, ctx(APPROVER, funded.revision)),
    ).rejects.toMatchObject({ code: "duplicate_approver", httpStatus: 409 });
    await expect(
      service.approve(funded.approval!.approval_id, ctx(WORKER, funded.revision)),
    ).rejects.toMatchObject({ code: "beneficiary_cannot_approve", httpStatus: 403 });
    const second = await service.approve(
      funded.approval!.approval_id,
      ctx(APPROVER_2, funded.revision),
    );
    expect(second.applied).toBe(true);
    expect(second.approval.status).toBe("approved");
    expect(second.job).toMatchObject({
      job_state: "active",
      funds_state: "reserved",
      operation_status: "completed",
    });
  });

  it("returns the order to accepted when a funding approval is denied", async () => {
    const service = makeService();
    const job = makeJob();
    const { revision } = await publishAndAccept(service, job);
    const funded = await service.fundJob(job.job_id, ctx(REQUESTER, revision));
    const denied = await service.deny(
      funded.approval!.approval_id,
      ctx(APPROVER, funded.revision),
    );
    expect(denied.approval.status).toBe("denied");
    expect(denied.applied).toBe(false);
    expect(denied.job).toMatchObject({
      job_state: "accepted",
      funds_state: "unfunded",
      operation_status: "refused",
    });
    expect((await service.getWalletBalance()).reserved_minor).toBe("0");
  });
});

describe("pending rail reconciliation", () => {
  it("never reports paid while the rail is pending, and settles only on reconcile", async () => {
    const service = makeService({
      rail: new PendingRail(),
      wallet: { caps: { approval_threshold_minor: "200000" } },
    });
    const job = makeJob({ totalMinor: "40000", firstMinor: "30000", secondMinor: "10000" });
    const { revision, acceptedTerms } = await publishAndAccept(service, job);
    const funded = await service.fundJob(job.job_id, ctx(REQUESTER, revision));
    expect(funded).toMatchObject({
      job_state: "funding_pending",
      funds_state: "funding_pending",
      external_state: "pending",
      operation_status: "pending",
      paid: false,
    });
    expect(await service.getWalletBalance()).toMatchObject({
      available_minor: "460000",
      reserved_minor: "0",
      pending_minor: "40000",
    });
    const reconciledFund = service.reconcileOperation(
      funded.operation_id,
      "simulated_confirmed",
    );
    expect(reconciledFund).toMatchObject({
      job_state: "active",
      funds_state: "reserved",
      external_state: "simulated_confirmed",
      operation_status: "completed",
    });
    expect(await service.getWalletBalance()).toMatchObject({
      available_minor: "460000",
      reserved_minor: "40000",
      pending_minor: "0",
    });
    const delivered = await deliverAndVerify(
      service,
      job,
      acceptedTerms,
      "ms_1",
      reconciledFund.revision,
    );
    const released = await service.releaseMilestone(
      job.job_id,
      "ms_1",
      ctx(REQUESTER, delivered.revision),
    );
    expect(released).toMatchObject({
      job_state: "release_pending",
      funds_state: "release_pending",
      external_state: "pending",
      operation_status: "pending",
      paid: false,
      payment_status: "pending",
    });
    const ms1 = released.order!.milestones.find((item) => item.milestone_id === "ms_1")!;
    expect(ms1.state).toBe("release_pending");
    expect(isMilestonePaid(ms1)).toBe(false);
    expect(isJobPaid(released.order!)).toBe(false);
    const reconciledRelease = service.reconcileOperation(
      released.operation_id,
      "simulated_confirmed",
    );
    expect(reconciledRelease).toMatchObject({
      job_state: "active",
      funds_state: "reserved",
      external_state: "simulated_confirmed",
      operation_status: "completed",
    });
    const ms1After = reconciledRelease.order!.milestones.find(
      (item) => item.milestone_id === "ms_1",
    )!;
    expect(isMilestonePaid(ms1After)).toBe(true);
    expect(ms1After.payment_receipt?.rail_state).toBe("simulated_confirmed");
  });

  it("restores available funds when a pending reservation fails", async () => {
    const service = makeService({
      rail: new PendingRail(),
      wallet: { caps: { approval_threshold_minor: "200000" } },
    });
    const job = makeJob({ totalMinor: "40000", firstMinor: "30000", secondMinor: "10000" });
    const { revision } = await publishAndAccept(service, job);
    const funded = await service.fundJob(job.job_id, ctx(REQUESTER, revision));
    expect(funded.operation_status).toBe("pending");
    const failed = service.reconcileOperation(funded.operation_id, "failed");
    expect(failed).toMatchObject({
      job_state: "funding_failed",
      funds_state: "funding_failed",
      external_state: "failed",
      operation_status: "failed",
    });
    expect(await service.getWalletBalance()).toMatchObject({
      available_minor: "500000",
      reserved_minor: "0",
      pending_minor: "0",
    });
  });
});

describe("disputes and refunds", () => {
  it("freezes only the disputed milestone and refunds it on authorization", async () => {
    const service = makeService({
      wallet: { caps: { approval_threshold_minor: "200000" } },
    });
    const job = makeJob({ totalMinor: "40000", firstMinor: "30000", secondMinor: "10000" });
    const { revision, acceptedTerms } = await publishAndAccept(service, job);
    const funded = await service.fundJob(job.job_id, ctx(REQUESTER, revision));
    const delivered = await deliverAndVerify(
      service,
      job,
      acceptedTerms,
      "ms_1",
      funded.revision,
    );
    const disputed = await service.disputeMilestone(job.job_id, "ms_1", {
      opened_by: REQUESTER,
      reason: "deliverable does not match the agreed scope",
      evidence_refs: [`sha256:${"f".repeat(64)}`],
      ...ctx(REQUESTER, delivered.revision),
    });
    expect(disputed).toMatchObject({
      job_state: "disputed",
      execution_state: "disputed",
      funds_state: "reserved",
    });
    expect(disputed.dispute).toMatchObject({
      milestone_id: "ms_1",
      status: "open",
      amount: { amount_minor: "30000", currency: "usd_cents" },
    });
    const order = disputed.order!;
    expect(order.milestones.find((item) => item.milestone_id === "ms_1")?.state).toBe("disputed");
    expect(order.milestones.find((item) => item.milestone_id === "ms_2")?.state).toBe("pending");
    expect((await service.getWalletBalance()).reserved_minor).toBe("40000");

    const refunded = await service.refundMilestone(
      job.job_id,
      "ms_1",
      ctx(REQUESTER, disputed.revision),
    );
    expect(refunded.payment_receipt?.kind).toBe("payment.refund");
    expect(refunded.payment_receipt?.rail_state).toBe("simulated_confirmed");
    expect(refunded.paid).toBe(false);
    expect(refunded.order?.milestones.find((item) => item.milestone_id === "ms_1")?.state).toBe(
      "refunded",
    );
    expect(refunded.order?.dispute?.status).toBe("resolved");
    expect(refunded.order?.dispute?.resolution).toBe("refund");
    expect(await service.getWalletBalance()).toMatchObject({
      available_minor: "490000",
      reserved_minor: "10000",
    });
  });

  it("refuses to dispute a settled milestone", async () => {
    const service = makeService({
      wallet: { caps: { approval_threshold_minor: "200000" } },
    });
    const job = makeJob({ totalMinor: "40000", firstMinor: "30000", secondMinor: "10000" });
    const { revision, acceptedTerms } = await publishAndAccept(service, job);
    const funded = await service.fundJob(job.job_id, ctx(REQUESTER, revision));
    const delivered = await deliverAndVerify(
      service,
      job,
      acceptedTerms,
      "ms_1",
      funded.revision,
    );
    const released = await service.releaseMilestone(
      job.job_id,
      "ms_1",
      ctx(REQUESTER, delivered.revision),
    );
    await expect(
      service.disputeMilestone(job.job_id, "ms_1", {
        opened_by: REQUESTER,
        reason: "late complaint",
        ...ctx(REQUESTER, released.revision),
      }),
    ).rejects.toMatchObject({ code: "milestone_already_settled", httpStatus: 409 });
  });
});

describe("wallet caps and approvals", () => {
  it("requires approval for cap changes and applies them only after approval", async () => {
    const service = makeService();
    const before = await service.getWalletCaps();
    expect(before.caps.policy_revision).toBe(1);
    const proposed = {
      per_transaction_max_minor: "150000",
      daily_max_minor: "300000",
      job_max_minor: "250000",
      allowed_jurisdictions: ["NL", "EU"],
      allowed_categories: ["digital", "compute"] as const,
      min_approvals: 1,
      approval_threshold_minor: "60000",
    };
    const requested = await service.setWalletCaps(
      "wal_workshop_coop",
      { ...proposed, allowed_categories: [...proposed.allowed_categories] },
      ctx(REQUESTER),
    );
    expect(requested.caps.policy_revision).toBe(1);
    expect(requested.pending_change).toMatchObject({
      kind: "cap_change",
      status: "pending",
    });
    const approved = await service.approve(
      requested.pending_change!.approval_id,
      ctx(APPROVER),
    );
    expect(approved.applied).toBe(true);
    expect(approved.caps).toMatchObject({
      policy_revision: 2,
      per_transaction_max_minor: "150000",
      daily_max_minor: "300000",
      job_max_minor: "250000",
      approval_threshold_minor: "60000",
    });
    const after = await service.getWalletCaps();
    expect(after.caps.policy_revision).toBe(2);
    expect(after.pending_change).toBeNull();
  });

  it("rejects malformed caps documents", async () => {
    const service = makeService();
    await expect(
      service.setWalletCaps(
        "wal_workshop_coop",
        {
          per_transaction_max_minor: "0",
          daily_max_minor: "100",
          job_max_minor: "100",
          allowed_jurisdictions: ["nl"],
          allowed_categories: ["digital"],
          min_approvals: 1,
          approval_threshold_minor: "0",
        },
        ctx(REQUESTER),
      ),
    ).rejects.toMatchObject({ code: "invalid_caps", httpStatus: 422 });
  });
});

describe("worker directory, reputation and persistence", () => {
  it("lists workers with hard-filter reasons and contextual reputation", async () => {
    const service = makeService();
    const directory = await service.listWorkers({
      capability: "compute.gpu.batch-inference",
      jurisdiction: "NL",
      now: new Date("2026-12-26T12:00:00Z"),
    });
    expect(directory.eligible_count).toBe(1);
    expect(directory.workers[0]?.worker.worker_id).toBe("worker_agent_nl_01");
    const profile = await service.getWorker("worker_agent_nl_01");
    expect(profile.responsible_principal_id).toBe("principal_agent_operator_01");
    expect(profile.credentials.every((credential) => credential.status === "active")).toBe(true);
    const reputation = await service.getReputation("worker_agent_nl_01");
    expect(reputation.note).toContain("no universal trust score");
    expect(reputation.capabilities[0]).toMatchObject({
      capability: "compute.gpu.batch-inference",
      completed: 3,
      disputed: 1,
    });
    await expect(service.getWorker("worker_missing")).rejects.toMatchObject({
      code: "worker_not_found",
      httpStatus: 404,
    });
  });

  it("persists state across file-backed instances and fails closed on corrupt state", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-jobs-service-"));
    tempDirs.push(dir);
    const statePath = join(dir, "state.json");
    const service = createFileBackedMockService(statePath, {
      now: () => new Date("2026-12-27T10:05:00Z"),
    });
    const job = makeJob();
    const created = await service.createJob({ job, ...ctx(REQUESTER) });
    await service.publishJob(job.job_id, ctx(REQUESTER, created.revision));
    const reloaded = createFileBackedMockService(statePath, {
      now: () => new Date("2026-12-27T10:06:00Z"),
    });
    const loaded = await reloaded.getJob(job.job_id);
    expect(loaded.job_state).toBe("published");
    expect(loaded.revision).toBe(2);
    expect(loaded.simulated).toBe(true);

    writeFileSync(statePath, "{not json", "utf8");
    expect(() => createFileBackedMockService(statePath)).toThrow(/mock_state_invalid/);
  });

  it("lists public jobs only when published with public visibility", async () => {
    const service = makeService();
    const publicJob = makeJob({ visibility: "public" });
    const privateJob = makeJob();
    const createdPublic = await service.createJob({ job: publicJob, ...ctx(REQUESTER) });
    const createdPrivate = await service.createJob({ job: privateJob, ...ctx(REQUESTER) });
    expect((await service.listJobs({ public: true })).count).toBe(0);
    await service.publishJob(publicJob.job_id, ctx(REQUESTER, createdPublic.revision));
    await service.publishJob(privateJob.job_id, ctx(REQUESTER, createdPrivate.revision));
    const publicList = await service.listJobs({ public: true });
    expect(publicList.count).toBe(1);
    expect(publicList.jobs[0]?.job_id).toBe(publicJob.job_id);
    const buying = await service.listJobs({ role: "buying", principal_id: REQUESTER });
    expect(buying.count).toBe(2);
    const selling = await service.listJobs({ role: "selling", principal_id: WORKER });
    expect(selling.count).toBe(0);
  });

  it("rejects invalid job documents and duplicate job ids with different terms", async () => {
    const service = makeService();
    const job = makeJob();
    await service.createJob({ job, ...ctx(REQUESTER) });
    await expect(service.createJob({ job, ...ctx(REQUESTER) })).resolves.toMatchObject({
      job_id: job.job_id,
    });
    const changed = makeJob({ jobId: job.job_id, totalMinor: "90000", firstMinor: "60000", secondMinor: "30000" });
    await expect(service.createJob({ job: changed, ...ctx(REQUESTER) })).rejects.toMatchObject({
      code: "job_exists",
      httpStatus: 409,
    });
    const invalid = { ...job, job_id: "job_invalid_0001", schema: "dirgha.job.v2" };
    await expect(
      service.createJob({ job: invalid as unknown as JobDocument, ...ctx(REQUESTER) }),
    ).rejects.toBeInstanceOf(ServiceRefusal);
  });
});
