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

  async approve(approvalId: string, note?: string): Promise<ApprovalDto> {
    return this.decide(approvalId, "approve", note);
  }

  async refuse(approvalId: string, note?: string): Promise<ApprovalDto> {
    return this.decide(approvalId, "refuse", note);
  }

  async decide(approvalId: string, decision: "approve" | "refuse", note?: string): Promise<ApprovalDto> {
    const body = await this.post<{ approval: ApprovalDto }>(
      `/api/v1/approvals/${encodeURIComponent(approvalId)}/decide`,
      note === undefined ? { decision } : { decision, note },
    );
    return body.approval;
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
