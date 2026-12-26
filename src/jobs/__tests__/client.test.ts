/**
 * Abundance HTTP client contract tests with a stub fetch (no network).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import {
  AbundanceHttpClient,
  AbundanceServiceError,
  type JobDocument,
  type JobServiceResponse,
} from "../index.js";

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function stubFetch(
  responder: (request: RecordedRequest) => { status: number; body: unknown },
): { fetchImpl: typeof fetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
      headers[key.toLowerCase()] = value;
    }
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const request: RecordedRequest = {
      url,
      method: init?.method ?? "GET",
      headers,
      body,
    };
    requests.push(request);
    const response = responder(request);
    const text = typeof response.body === "string" ? response.body : JSON.stringify(response.body);
    return new Response(text, {
      status: response.status,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return { fetchImpl, requests };
}

const JOB = { schema: "dirgha.job.v1", job_id: "job_9f2a7c1e4b6d8f0a2c4e6b8d" } as unknown as JobDocument;
const CTX = {
  idempotencyKey: "idem-key-00000001",
  actor: { principal_id: "principal_requester_01" },
  expectedRevision: 2,
};

function response(overrides: Partial<JobServiceResponse> = {}): JobServiceResponse {
  return {
    job_id: "job_9f2a7c1e4b6d8f0a2c4e6b8d",
    revision: 3,
    job_state: "published",
    funds_state: "unfunded",
    execution_state: "not_started",
    operation_id: "op_0001",
    operation_status: "completed",
    external_state: "not_applicable",
    receipt_refs: [],
    next_allowed_actions: ["bid"],
    simulated: false,
    ...overrides,
  };
}

describe("AbundanceHttpClient", () => {
  it("sends the §2.4 mutation routes with idempotency, actor and revision headers", async () => {
    const { fetchImpl, requests } = stubFetch(() => ({ status: 200, body: response() }));
    const client = new AbundanceHttpClient({
      baseUrl: "https://abundance.example.test/prefix/",
      fetchImpl,
      token: "test-token-not-a-secret",
      actor: CTX.actor,
    });
    await client.createJob({ job: JOB, ...CTX });
    await client.publishJob(JOB.job_id, CTX);
    await client.submitBid(JOB.job_id, {
      worker_principal_id: "principal_worker_01",
      party_type: "agent",
      capabilities: ["digital.research"],
      jurisdictions: ["NL"],
      amount: { amount_minor: "100000", currency: "usd_cents" },
      delivery_deadline: "2027-01-04T10:00:00Z",
      validity_until: "2027-01-05T10:00:00Z",
      ...CTX,
    });
    await client.acceptBid(JOB.job_id, "bid_0001", CTX);
    await client.fundJob(JOB.job_id, CTX);
    await client.releaseMilestone(JOB.job_id, "ms_1", CTX);
    await client.refundMilestone(JOB.job_id, "ms_1", CTX);

    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual([
      "POST /prefix/api/v1/jobs",
      `POST /prefix/api/v1/jobs/${JOB.job_id}/publish`,
      `POST /prefix/api/v1/jobs/${JOB.job_id}/bids`,
      `POST /prefix/api/v1/jobs/${JOB.job_id}/bids/bid_0001/accept`,
      `POST /prefix/api/v1/jobs/${JOB.job_id}/fund`,
      `POST /prefix/api/v1/jobs/${JOB.job_id}/milestones/ms_1/release`,
      `POST /prefix/api/v1/jobs/${JOB.job_id}/milestones/ms_1/refund`,
    ]);
    for (const request of requests) {
      expect(request.headers["idempotency-key"]).toBe(CTX.idempotencyKey);
      expect(request.headers["x-dirgha-actor"]).toBe("principal_requester_01");
      expect(request.headers["x-dirgha-expected-revision"]).toBe("2");
      expect(request.headers.authorization).toBe("Bearer test-token-not-a-secret");
      expect(request.url).not.toContain("test-token-not-a-secret");
    }
    expect(requests[0]!.body).toEqual(JOB);
    expect(requests[1]!.body).toEqual({ expected_revision: 2 });
    expect(requests[2]!.body).not.toHaveProperty("idempotencyKey");
    expect(requests[2]!.body).not.toHaveProperty("actor");
    expect(requests[2]!.body).toMatchObject({
      worker_principal_id: "principal_worker_01",
      amount: { amount_minor: "100000", currency: "usd_cents" },
    });
  });

  it("sends delivery, verification and dispute bodies without context fields", async () => {
    const { fetchImpl, requests } = stubFetch(() => ({ status: 200, body: response() }));
    const client = new AbundanceHttpClient({ baseUrl: "https://abundance.example.test", fetchImpl });
    await client.submitDelivery(JOB.job_id, {
      milestone_id: "ms_1",
      artifact_digest: `sha256:${"a".repeat(64)}`,
      artifact_bytes: 10,
      artifact_files: 1,
      execution_receipt: { kind: "job.execution" } as never,
      submitted_by: "principal_worker_01",
      ...CTX,
    });
    await client.verifyMilestone(JOB.job_id, "ms_1", {
      decision: "accepted",
      verifier_principal_id: "principal_requester_01",
      reasons: ["ok"],
      evidence_refs: [],
      ...CTX,
    });
    await client.disputeMilestone(JOB.job_id, "ms_1", {
      opened_by: "principal_requester_01",
      reason: "scope mismatch",
      evidence_refs: [],
      ...CTX,
    });
    expect(requests.map((request) => new URL(request.url).pathname)).toEqual([
      `/api/v1/jobs/${JOB.job_id}/deliveries`,
      `/api/v1/jobs/${JOB.job_id}/milestones/ms_1/verify`,
      `/api/v1/jobs/${JOB.job_id}/milestones/ms_1/dispute`,
    ]);
    expect(requests[0]!.body).toMatchObject({ milestone_id: "ms_1", submitted_by: "principal_worker_01" });
    expect(requests[0]!.body).not.toHaveProperty("idempotencyKey");
    expect(requests[1]!.body).toMatchObject({ decision: "accepted" });
    expect(requests[2]!.body).toMatchObject({ reason: "scope mismatch" });
  });

  it("maps read routes and query parameters", async () => {
    const { fetchImpl, requests } = stubFetch((request) => {
      if (request.url.includes("/public/jobs")) {
        return { status: 200, body: [response({ job_id: "job_public_0001" })] };
      }
      if (request.url.includes("/api/v1/jobs?")) {
        return { status: 200, body: { jobs: [response()], count: 1, simulated: false } };
      }
      if (request.url.includes("/api/v1/workers?")) {
        return {
          status: 200,
          body: { workers: [], count: 0, eligible_count: 0, filters: {}, simulated: false },
        };
      }
      if (request.url.includes("/reputation")) {
        return {
          status: 200,
          body: { worker_id: "worker_1", capabilities: [], note: "contextual", simulated: false },
        };
      }
      if (request.url.includes("/receipts")) {
        return {
          status: 200,
          body: { job_id: JOB.job_id, receipts: [], order: {}, simulated: false },
        };
      }
      if (request.url.includes("/wallet/balance")) {
        return {
          status: 200,
          body: {
            wallet_id: "wal_1",
            currency: "usd_cents",
            available_minor: "100",
            reserved_minor: "0",
            pending_minor: "0",
            as_of: "2026-12-27T00:00:00Z",
            external_state: "not_applicable",
            simulated: false,
          },
        };
      }
      if (request.url.includes("/wallet/caps")) {
        return {
          status: 200,
          body: { wallet_id: "wal_1", caps: { policy_revision: 1 }, pending_change: null, simulated: false },
        };
      }
      if (request.url.includes("/wallet/approvals")) {
        return { status: 200, body: { wallet_id: "wal_1", approvals: [], count: 0, simulated: false } };
      }
      return { status: 200, body: response() };
    });
    const client = new AbundanceHttpClient({ baseUrl: "https://abundance.example.test", fetchImpl });
    const list = await client.listJobs({ state: "active", role: "buying", principal_id: "principal_1" });
    expect(list.count).toBe(1);
    const publicList = await client.listJobs({ public: true });
    expect(publicList.jobs[0]?.job_id).toBe("job_public_0001");
    await client.getJob(JOB.job_id);
    await client.getReceipts(JOB.job_id);
    await client.listWorkers({
      party: "agent",
      capability: "digital.research",
      jurisdiction: "NL",
      maxPriceMinor: "100000",
      currency: "usd_cents",
    });
    await client.getWorker("worker_1");
    await client.getReputation("worker_1");
    await client.getWalletBalance("wal_1");
    await client.getWalletCaps("wal_1");
    await client.listApprovals("wal_1");
    const paths = requests.map((request) => request.url);
    expect(paths[0]).toContain("/api/v1/jobs?state=active&role=buying&principal_id=principal_1");
    expect(paths[1]).toContain("/api/v1/public/jobs");
    expect(paths[2]).toContain(`/api/v1/jobs/${JOB.job_id}`);
    expect(paths[3]).toContain(`/api/v1/jobs/${JOB.job_id}/receipts`);
    expect(paths[4]).toContain(
      "/api/v1/workers?party=agent&capability=digital.research&jurisdiction=NL&max_price_minor=100000&currency=usd_cents",
    );
    expect(paths[5]).toContain("/api/v1/workers/worker_1");
    expect(paths[6]).toContain("/api/v1/workers/worker_1/reputation");
    expect(paths[7]).toContain("/api/v1/wallet/balance?wallet_id=wal_1");
    expect(paths[8]).toContain("/api/v1/wallet/caps?wallet_id=wal_1");
    expect(paths[9]).toContain("/api/v1/wallet/approvals?wallet_id=wal_1");
  });

  it("sends wallet cap and approval mutations with context", async () => {
    const { fetchImpl, requests } = stubFetch(() => ({
      status: 200,
      body: { wallet_id: "wal_1", caps: { policy_revision: 1 }, pending_change: null, simulated: false },
    }));
    const client = new AbundanceHttpClient({ baseUrl: "https://abundance.example.test", fetchImpl });
    await client.setWalletCaps(
      "wal_1",
      {
        per_transaction_max_minor: "100",
        daily_max_minor: "200",
        job_max_minor: "100",
        allowed_jurisdictions: ["NL"],
        allowed_categories: ["digital"],
        min_approvals: 1,
        approval_threshold_minor: "0",
      },
      CTX,
    );
    await client.approve("apr_1", CTX);
    await client.deny("apr_2", CTX);
    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual([
      "POST /api/v1/wallet/caps",
      "POST /api/v1/wallet/approvals/apr_1/approve",
      "POST /api/v1/wallet/approvals/apr_2/deny",
    ]);
    expect(requests[0]!.body).toMatchObject({ wallet_id: "wal_1", caps: { min_approvals: 1 } });
    expect(requests[1]!.headers["idempotency-key"]).toBe(CTX.idempotencyKey);
  });

  it("maps HTTP errors to typed AbundanceServiceError and 202 to pending", async () => {
    let status = 409;
    let body: unknown = { code: "stale_revision", message: "revision is stale" };
    const { fetchImpl } = stubFetch(() => ({ status, body }));
    const client = new AbundanceHttpClient({ baseUrl: "https://abundance.example.test", fetchImpl });
    await expect(client.publishJob(JOB.job_id, CTX)).rejects.toMatchObject({
      name: "AbundanceServiceError",
      code: "stale_revision",
      httpStatus: 409,
      message: "revision is stale",
    });
    status = 403;
    body = { error: { code: "requester_only", message: "only the requester may publish" } };
    await expect(client.publishJob(JOB.job_id, CTX)).rejects.toMatchObject({
      code: "requester_only",
      httpStatus: 403,
    });
    status = 500;
    body = "not json";
    await expect(client.getJob(JOB.job_id)).rejects.toBeInstanceOf(AbundanceServiceError);
    status = 202;
    body = { ...response(), operation_status: undefined };
    const pending = await client.fundJob(JOB.job_id, CTX);
    expect(pending.operation_status).toBe("pending");
  });

  it("maps a network failure to service_unavailable", async () => {
    const fetchImpl = (async () => {
      throw new Error("connect ECONNREFUSED");
    }) as unknown as typeof fetch;
    const client = new AbundanceHttpClient({ baseUrl: "https://abundance.example.test", fetchImpl });
    await expect(client.getJob(JOB.job_id)).rejects.toMatchObject({
      code: "service_unavailable",
      httpStatus: 0,
    });
  });
});
