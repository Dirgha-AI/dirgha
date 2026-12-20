/**
 * Tiny typed client for the approval endpoints, used by `dirgha approve` and
 * the gateway bridge. Bearer `drg_...` token only, Node builtins only.
 */

import type { ApprovalDto } from "./service.ts";

export interface ApprovalClientOptions {
  baseUrl: string;
  /** Workspace API token (`drg_...`) carrying approver (or higher) role. */
  token: string;
  fetchImpl?: typeof fetch;
}

export class ApprovalClientError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApprovalClientError";
    this.status = status;
    this.code = code;
  }
}

export interface RequestApprovalInput {
  workspaceId: string;
  tool: string;
  action: string;
  target: string;
  input: unknown;
  hostDigest: string;
  ruleId?: string;
  ttlSeconds?: number;
  kind?: string;
  riskLevel?: string;
  resourceSummary?: string;
  diffRef?: string | null;
  contextRef?: string | null;
  requesterKind?: string;
  requesterLabel?: string | null;
  stepUp?: boolean | { required?: boolean; methods?: string[] };
}

export interface DecideOptions {
  idempotencyKey?: string;
  stepUp?: { method: string; proof: string } | null;
}

export class ApprovalClient {
  readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ApprovalClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  async requestApproval(input: RequestApprovalInput): Promise<ApprovalDto> {
    const body = await this.post<{ approval: ApprovalDto }>("/api/v1/approvals", input);
    return body.approval;
  }

  async get(approvalId: string): Promise<ApprovalDto> {
    const body = await this.getJson<{ approval: ApprovalDto }>(`/api/v1/approvals/${encodeURIComponent(approvalId)}`);
    return body.approval;
  }

  async list(workspaceId: string, status?: string): Promise<ApprovalDto[]> {
    const params = new URLSearchParams({ workspaceId });
    if (status) params.set("status", status);
    const body = await this.getJson<{ approvals: ApprovalDto[] }>(`/api/v1/approvals?${params.toString()}`);
    return body.approvals;
  }

  async verify(workspaceId: string): Promise<{ valid: boolean; [key: string]: unknown }> {
    const params = new URLSearchParams({ workspaceId });
    return this.getJson<{ valid: boolean; [key: string]: unknown }>(`/api/v1/approvals/verify?${params.toString()}`);
  }

  async approve(approvalId: string, note?: string, options: DecideOptions = {}): Promise<ApprovalDto> {
    return this.decide(approvalId, "approve", note, options);
  }

  async refuse(approvalId: string, note?: string, options: DecideOptions = {}): Promise<ApprovalDto> {
    return this.decide(approvalId, "refuse", note, options);
  }

  async deny(approvalId: string, note?: string, options: DecideOptions = {}): Promise<ApprovalDto> {
    return this.decide(approvalId, "deny", note, options);
  }

  async decide(
    approvalId: string,
    decision: "approve" | "refuse" | "deny",
    note?: string,
    options: DecideOptions = {},
  ): Promise<ApprovalDto> {
    const payload: Record<string, unknown> = { decision };
    if (note !== undefined) {
      payload.note = note;
      payload.reason = note;
    }
    if (options.idempotencyKey) payload.idempotencyKey = options.idempotencyKey;
    if (options.stepUp) payload.stepUp = options.stepUp;
    const body = await this.post<{ approval: ApprovalDto }>(
      `/api/v1/approvals/${encodeURIComponent(approvalId)}/decide`,
      payload,
    );
    return body.approval;
  }

  async cancel(approvalId: string, reason?: string, idempotencyKey?: string): Promise<ApprovalDto> {
    const payload: Record<string, unknown> = {};
    if (reason !== undefined) payload.reason = reason;
    if (idempotencyKey !== undefined) payload.idempotencyKey = idempotencyKey;
    const body = await this.post<{ approval: ApprovalDto }>(
      `/api/v1/approvals/${encodeURIComponent(approvalId)}/cancel`,
      payload,
    );
    return body.approval;
  }

  private async getJson<T>(path: string): Promise<T> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: "GET",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${this.token}`,
      },
    });
    const text = await response.text();
    const parsed = text.length > 0 ? (JSON.parse(text) as unknown) : undefined;
    if (!response.ok) {
      const error = (parsed as { error?: { code?: string; message?: string } } | undefined)?.error;
      throw new ApprovalClientError(
        response.status,
        error?.code ?? "http_error",
        error?.message ?? `Request failed with ${response.status}`,
      );
    }
    return parsed as T;
  }

  private async post<T>(path: string, payload: unknown): Promise<T> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        authorization: `Bearer ${this.token}`,
      },
      body: JSON.stringify(payload),
    });
    const text = await response.text();
    const parsed = text.length > 0 ? (JSON.parse(text) as unknown) : undefined;
    if (!response.ok) {
      const error = (parsed as { error?: { code?: string; message?: string } } | undefined)?.error;
      throw new ApprovalClientError(
        response.status,
        error?.code ?? "http_error",
        error?.message ?? `Request failed with ${response.status}`,
      );
    }
    return parsed as T;
  }
}
