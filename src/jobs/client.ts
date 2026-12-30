/**
 * jobs/client.ts — thin HTTP client for the Abundance order/payment service
 * contract (ARCHITECTURE §2.4).
 *
 * Routes:
 *   POST /api/v1/jobs
 *   POST /api/v1/jobs/{jobId}/publish
 *   POST /api/v1/jobs/{jobId}/bids
 *   POST /api/v1/jobs/{jobId}/bids/{bidId}/accept
 *   POST /api/v1/jobs/{jobId}/fund
 *   POST /api/v1/jobs/{jobId}/deliveries
 *   POST /api/v1/jobs/{jobId}/milestones/{milestoneId}/verify
 *   POST /api/v1/jobs/{jobId}/milestones/{milestoneId}/release
 *   POST /api/v1/jobs/{jobId}/milestones/{milestoneId}/dispute
 *   POST /api/v1/jobs/{jobId}/milestones/{milestoneId}/refund
 *   GET  /api/v1/jobs, /api/v1/public/jobs, /api/v1/jobs/{jobId}
 *   GET  /api/v1/jobs/{jobId}/receipts
 *   GET  /api/v1/workers, /api/v1/workers/{workerId},
 *        /api/v1/workers/{workerId}/reputation
 *   GET/POST /api/v1/wallet/{balance,caps,approvals}
 *
 * Every mutation sends `Idempotency-Key`, the actor principal and (when
 * known) the expected revision. No secret is ever placed in a URL or logged.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type {
  ActorRef,
  ApprovalDecisionResponse,
  ApprovalsResponse,
  DisputeInput,
  JobListResponse,
  JobReceiptsResponse,
  JobServiceResponse,
  JobsService,
  ListJobsFilter,
  MutationContext,
  ReputationSummary,
  SubmitBidInput,
  SubmitDeliveryInput,
  VerifyMilestoneInput,
  WalletBalance,
  WalletCapsInput,
  WalletCapsResponse,
  WorkerDirectoryResponse,
  WorkerProfileResponse,
} from "./service.js";
import type { WorkerFilter } from "./matching.js";

export class AbundanceServiceError extends Error {
  constructor(
    readonly code: string,
    readonly httpStatus: number,
    message: string,
    readonly response?: unknown,
  ) {
    super(message);
    this.name = "AbundanceServiceError";
  }
}

export interface AbundanceHttpClientOptions {
  baseUrl: string;
  fetchImpl?: typeof fetch;
  token?: string;
  actor?: ActorRef;
  timeoutMs?: number;
}

interface RequestOptions {
  ctx?: MutationContext;
  body?: unknown;
  query?: Record<string, string | undefined>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorFromBody(body: unknown, status: number): { code: string; message: string } {
  if (isRecord(body)) {
    const code =
      typeof body.code === "string"
        ? body.code
        : isRecord(body.error) && typeof body.error.code === "string"
          ? body.error.code
          : `http_${status}`;
    const message =
      typeof body.message === "string"
        ? body.message
        : isRecord(body.error) && typeof body.error.message === "string"
          ? body.error.message
          : `Abundance service returned HTTP ${status}`;
    return { code, message };
  }
  return { code: `http_${status}`, message: `Abundance service returned HTTP ${status}` };
}

export class AbundanceHttpClient implements JobsService {
  readonly id = "abundance-http";
  readonly simulated = false;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly token?: string;
  private readonly actor: ActorRef;
  private readonly timeoutMs: number;

  constructor(options: AbundanceHttpClientOptions) {
    if (typeof options.baseUrl !== "string" || options.baseUrl.trim().length === 0) {
      throw new Error("AbundanceHttpClient requires a baseUrl");
    }
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.token = options.token;
    this.actor = options.actor ?? { principal_id: "principal_local_cli" };
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  private async request<T>(
    method: "GET" | "POST",
    path: string,
    options: RequestOptions = {},
  ): Promise<T> {
    const url = new URL(`${this.baseUrl}${path}`);
    if (options.query) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value !== undefined && value !== "") url.searchParams.set(key, value);
      }
    }
    const headers: Record<string, string> = { Accept: "application/json" };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    if (options.ctx) {
      headers["Idempotency-Key"] = options.ctx.idempotencyKey;
      headers["X-Dirgha-Actor"] = options.ctx.actor.principal_id;
      if (options.ctx.expectedRevision !== undefined) {
        headers["X-Dirgha-Expected-Revision"] = String(options.ctx.expectedRevision);
      }
    }
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(url.toString(), {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: controller.signal,
      });
    } catch (error) {
      throw new AbundanceServiceError(
        "service_unavailable",
        0,
        `Abundance service request failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      clearTimeout(timer);
    }
    const text = await response.text();
    let parsed: unknown = null;
    if (text.trim().length > 0) {
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        if (response.ok) {
          throw new AbundanceServiceError(
            "invalid_response",
            response.status,
            "Abundance service returned non-JSON output",
          );
        }
      }
    }
    if (!response.ok) {
      const { code, message } = errorFromBody(parsed, response.status);
      throw new AbundanceServiceError(code, response.status, message, parsed);
    }
    if (response.status === 202 && isRecord(parsed) && parsed.operation_status === undefined) {
      return { ...parsed, operation_status: "pending" } as T;
    }
    return parsed as T;
  }

  private mutationBody(ctx: MutationContext): Record<string, unknown> {
    return ctx.expectedRevision !== undefined
      ? { expected_revision: ctx.expectedRevision }
      : {};
  }

  async createJob(
    input: { job: import("./schema.js").JobDocument } & MutationContext,
  ): Promise<JobServiceResponse> {
    return this.request<JobServiceResponse>("POST", "/api/v1/jobs", {
      ctx: input,
      body: input.job,
    });
  }

  async publishJob(jobId: string, input: MutationContext): Promise<JobServiceResponse> {
    return this.request<JobServiceResponse>(
      "POST",
      `/api/v1/jobs/${encodeURIComponent(jobId)}/publish`,
      { ctx: input, body: this.mutationBody(input) },
    );
  }

  async submitBid(
    jobId: string,
    input: SubmitBidInput & MutationContext,
  ): Promise<JobServiceResponse> {
    const { idempotencyKey, actor, expectedRevision, ...bid } = input;
    return this.request<JobServiceResponse>(
      "POST",
      `/api/v1/jobs/${encodeURIComponent(jobId)}/bids`,
      { ctx: { idempotencyKey, actor, ...(expectedRevision !== undefined ? { expectedRevision } : {}) }, body: bid },
    );
  }

  async acceptBid(
    jobId: string,
    bidId: string,
    input: MutationContext,
  ): Promise<JobServiceResponse> {
    return this.request<JobServiceResponse>(
      "POST",
      `/api/v1/jobs/${encodeURIComponent(jobId)}/bids/${encodeURIComponent(bidId)}/accept`,
      { ctx: input, body: this.mutationBody(input) },
    );
  }

  async fundJob(jobId: string, input: MutationContext): Promise<JobServiceResponse> {
    return this.request<JobServiceResponse>(
      "POST",
      `/api/v1/jobs/${encodeURIComponent(jobId)}/fund`,
      { ctx: input, body: this.mutationBody(input) },
    );
  }

  async submitDelivery(
    jobId: string,
    input: SubmitDeliveryInput & MutationContext,
  ): Promise<JobServiceResponse> {
    const { idempotencyKey, actor, expectedRevision, ...delivery } = input;
    return this.request<JobServiceResponse>(
      "POST",
      `/api/v1/jobs/${encodeURIComponent(jobId)}/deliveries`,
      { ctx: { idempotencyKey, actor, ...(expectedRevision !== undefined ? { expectedRevision } : {}) }, body: delivery },
    );
  }

  async verifyMilestone(
    jobId: string,
    milestoneId: string,
    input: VerifyMilestoneInput & MutationContext,
  ): Promise<JobServiceResponse> {
    const { idempotencyKey, actor, expectedRevision, ...verification } = input;
    return this.request<JobServiceResponse>(
      "POST",
      `/api/v1/jobs/${encodeURIComponent(jobId)}/milestones/${encodeURIComponent(milestoneId)}/verify`,
      { ctx: { idempotencyKey, actor, ...(expectedRevision !== undefined ? { expectedRevision } : {}) }, body: verification },
    );
  }

  async releaseMilestone(
    jobId: string,
    milestoneId: string,
    input: MutationContext,
  ): Promise<JobServiceResponse> {
    return this.request<JobServiceResponse>(
      "POST",
      `/api/v1/jobs/${encodeURIComponent(jobId)}/milestones/${encodeURIComponent(milestoneId)}/release`,
      { ctx: input, body: this.mutationBody(input) },
    );
  }

  async disputeMilestone(
    jobId: string,
    milestoneId: string,
    input: DisputeInput & MutationContext,
  ): Promise<JobServiceResponse> {
    const { idempotencyKey, actor, expectedRevision, ...dispute } = input;
    return this.request<JobServiceResponse>(
      "POST",
      `/api/v1/jobs/${encodeURIComponent(jobId)}/milestones/${encodeURIComponent(milestoneId)}/dispute`,
      { ctx: { idempotencyKey, actor, ...(expectedRevision !== undefined ? { expectedRevision } : {}) }, body: dispute },
    );
  }

  async refundMilestone(
    jobId: string,
    milestoneId: string,
    input: MutationContext,
  ): Promise<JobServiceResponse> {
    return this.request<JobServiceResponse>(
      "POST",
      `/api/v1/jobs/${encodeURIComponent(jobId)}/milestones/${encodeURIComponent(milestoneId)}/refund`,
      { ctx: input, body: this.mutationBody(input) },
    );
  }

  async listJobs(filter: ListJobsFilter = {}): Promise<JobListResponse> {
    const path = filter.public ? "/api/v1/public/jobs" : "/api/v1/jobs";
    const parsed = await this.request<JobListResponse | JobServiceResponse[]>("GET", path, {
      query: {
        state: filter.state,
        role: filter.role,
        wallet_id: filter.wallet_id,
        principal_id: filter.principal_id,
      },
    });
    if (Array.isArray(parsed)) {
      return { jobs: parsed, count: parsed.length, simulated: false };
    }
    return {
      jobs: Array.isArray(parsed.jobs) ? parsed.jobs : [],
      count: typeof parsed.count === "number" ? parsed.count : (parsed.jobs?.length ?? 0),
      simulated: Boolean(parsed.simulated),
    };
  }

  async getJob(jobId: string): Promise<JobServiceResponse> {
    return this.request<JobServiceResponse>("GET", `/api/v1/jobs/${encodeURIComponent(jobId)}`);
  }

  async listWorkers(filter: WorkerFilter = {}): Promise<WorkerDirectoryResponse> {
    return this.request<WorkerDirectoryResponse>("GET", "/api/v1/workers", {
      query: {
        party: filter.party,
        capability: filter.capability,
        jurisdiction: filter.jurisdiction,
        max_price_minor: filter.maxPriceMinor,
        currency: filter.currency,
      },
    });
  }

  async getWorker(workerId: string): Promise<WorkerProfileResponse> {
    return this.request<WorkerProfileResponse>(
      "GET",
      `/api/v1/workers/${encodeURIComponent(workerId)}`,
    );
  }

  async getReputation(workerId: string): Promise<ReputationSummary> {
    return this.request<ReputationSummary>(
      "GET",
      `/api/v1/workers/${encodeURIComponent(workerId)}/reputation`,
    );
  }

  async getReceipts(jobId: string): Promise<JobReceiptsResponse> {
    return this.request<JobReceiptsResponse>(
      "GET",
      `/api/v1/jobs/${encodeURIComponent(jobId)}/receipts`,
    );
  }

  async getWalletBalance(walletId?: string): Promise<WalletBalance> {
    return this.request<WalletBalance>("GET", "/api/v1/wallet/balance", {
      query: { wallet_id: walletId },
    });
  }

  async getWalletCaps(walletId?: string): Promise<WalletCapsResponse> {
    return this.request<WalletCapsResponse>("GET", "/api/v1/wallet/caps", {
      query: { wallet_id: walletId },
    });
  }

  async setWalletCaps(
    walletId: string,
    caps: WalletCapsInput,
    input: MutationContext,
  ): Promise<WalletCapsResponse> {
    return this.request<WalletCapsResponse>("POST", "/api/v1/wallet/caps", {
      ctx: input,
      body: { wallet_id: walletId, caps },
    });
  }

  async listApprovals(walletId?: string): Promise<ApprovalsResponse> {
    return this.request<ApprovalsResponse>("GET", "/api/v1/wallet/approvals", {
      query: { wallet_id: walletId },
    });
  }

  async approve(
    approvalId: string,
    input: MutationContext,
  ): Promise<ApprovalDecisionResponse> {
    return this.request<ApprovalDecisionResponse>(
      "POST",
      `/api/v1/wallet/approvals/${encodeURIComponent(approvalId)}/approve`,
      { ctx: input, body: this.mutationBody(input) },
    );
  }

  async deny(
    approvalId: string,
    input: MutationContext,
  ): Promise<ApprovalDecisionResponse> {
    return this.request<ApprovalDecisionResponse>(
      "POST",
      `/api/v1/wallet/approvals/${encodeURIComponent(approvalId)}/deny`,
      { ctx: input, body: this.mutationBody(input) },
    );
  }
}
