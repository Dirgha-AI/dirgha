/**
 * Typed client for the marketplace RPC surface.
 *
 * Every call goes through one place so the screens share one error vocabulary:
 * a missing service is `not-configured`, a dropped connection is `unreachable`
 * (retryable), a refused role is `denied` (never retryable), and a stale
 * revision is `conflict` (refresh, do not repeat). The client never invents a
 * result: a failed call rejects with a `MarketplaceError`.
 */

import type { MethodParams, MethodResults } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";

export type MarketplaceStatus = MethodResults["marketplace/status"];
export type MarketplaceWallet = MethodResults["marketplace/wallet"];
export type MarketplaceJobList = MethodResults["marketplace/jobs"];
export type MarketplaceJobDetailResult = MethodResults["marketplace/job"];
export type MarketplaceWorkers = MethodResults["marketplace/workers"];
export type MarketplaceReceipts = MethodResults["marketplace/receipts"];
export type MarketplaceDisputes = MethodResults["marketplace/disputes"];
export type MarketplaceReputation = MethodResults["marketplace/reputation"];
export type MarketplaceCommandResult = MethodResults["marketplace/command"];
export type MarketplaceCommandParams = MethodParams["marketplace/command"];
export type MarketplaceJobSummary = MarketplaceJobList["items"][number];
export type MarketplaceJobDetail = MarketplaceJobDetailResult["job"];
export type MarketplaceMilestone = MarketplaceJobDetail["milestones"][number];
export type MarketplaceBid = MarketplaceJobDetail["bids"][number];
export type MarketplaceReceipt = MarketplaceReceipts["receipts"][number];
export type MarketplaceDisputeCase = MarketplaceDisputes["disputes"][number];
export type MarketplaceWorkerProfile = MarketplaceWorkers["workers"][number];
export type MarketplaceOpenRequest = MarketplaceWorkers["openRequests"][number];
export type MarketplaceReputationProfile = MarketplaceReputation["profiles"][number];
export type MarketplaceApproval = MarketplaceWallet["approvals"][number];
export type MarketplaceWalletCap = MarketplaceWallet["caps"][number];
export type MarketplaceFreshness = MarketplaceJobList["freshness"];
export type MarketplacePermissions = MarketplaceJobList["permissions"];

export type MarketplaceErrorKind =
  | "not-configured"
  | "unreachable"
  | "timeout"
  | "denied"
  | "conflict"
  | "invalid"
  | "not-found"
  | "unavailable"
  | "invalid-response"
  | "unknown";

const CODE_TO_KIND: Record<string, MarketplaceErrorKind> = {
  MARKETPLACE_NOT_CONFIGURED: "not-configured",
  MARKETPLACE_UNREACHABLE: "unreachable",
  MARKETPLACE_TIMEOUT: "timeout",
  MARKETPLACE_DENIED: "denied",
  MARKETPLACE_CONFLICT: "conflict",
  MARKETPLACE_INVALID: "invalid",
  MARKETPLACE_NOT_FOUND: "not-found",
  MARKETPLACE_UNAVAILABLE: "unavailable",
  MARKETPLACE_INVALID_RESPONSE: "invalid-response",
  NOT_CONNECTED: "unreachable",
  DISCONNECTED: "unreachable",
  CONNECTION_LOST: "unreachable",
  RESPONSE_TIMEOUT: "timeout",
  AUTH_REQUIRED: "denied",
};

const RETRYABLE_KINDS = new Set<MarketplaceErrorKind>([
  "unreachable",
  "timeout",
  "unavailable",
]);

export class MarketplaceError extends Error {
  readonly kind: MarketplaceErrorKind;
  readonly code: string;
  readonly retryable: boolean;
  readonly correlationId: string;
  readonly details: Record<string, unknown> | null;

  constructor(
    kind: MarketplaceErrorKind,
    message: string,
    options: {
      code?: string;
      retryable?: boolean;
      correlationId?: string;
      details?: Record<string, unknown> | null;
    } = {},
  ) {
    super(message);
    this.name = "MarketplaceError";
    this.kind = kind;
    this.code = options.code ?? kind;
    this.retryable = options.retryable ?? RETRYABLE_KINDS.has(kind);
    this.correlationId = options.correlationId ?? "";
    this.details = options.details ?? null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

export function toMarketplaceError(error: unknown): MarketplaceError {
  if (error instanceof MarketplaceError) return error;
  const record = asRecord(error);
  const data = asRecord(record?.data);
  const dataCode = typeof data?.code === "string" ? data.code : null;
  const errorCode = typeof record?.code === "string" ? record.code : null;
  const message =
    typeof record?.message === "string"
      ? record.message
      : error instanceof Error
        ? error.message
        : String(error);
  let kind: MarketplaceErrorKind = "unknown";
  if (dataCode && CODE_TO_KIND[dataCode]) kind = CODE_TO_KIND[dataCode];
  else if (errorCode && CODE_TO_KIND[errorCode]) kind = CODE_TO_KIND[errorCode];
  else if (/not configured/i.test(message)) kind = "not-configured";
  else if (/timed? out|timeout/i.test(message)) kind = "timeout";
  else if (/could not be reached|not connected|disconnected/i.test(message)) {
    kind = "unreachable";
  }
  const retryable =
    typeof data?.retryable === "boolean"
      ? data.retryable
      : typeof record?.retryable === "boolean"
        ? record.retryable
        : RETRYABLE_KINDS.has(kind);
  return new MarketplaceError(kind, message, {
    code: dataCode ?? errorCode ?? kind,
    retryable,
    correlationId:
      typeof data?.correlationId === "string" ? data.correlationId : "",
    details: asRecord(data?.details),
  });
}

export interface MarketplaceClient {
  status(): Promise<MarketplaceStatus>;
  wallet(params?: MethodParams["marketplace/wallet"]): Promise<MarketplaceWallet>;
  jobs(params?: MethodParams["marketplace/jobs"]): Promise<MarketplaceJobList>;
  job(jobId: string): Promise<MarketplaceJobDetailResult>;
  workers(params?: MethodParams["marketplace/workers"]): Promise<MarketplaceWorkers>;
  receipts(params?: MethodParams["marketplace/receipts"]): Promise<MarketplaceReceipts>;
  disputes(params?: MethodParams["marketplace/disputes"]): Promise<MarketplaceDisputes>;
  reputation(params?: MethodParams["marketplace/reputation"]): Promise<MarketplaceReputation>;
  command(params: MarketplaceCommandParams): Promise<MarketplaceCommandResult>;
}

export function newIdempotencyKey(): string {
  const cryptoApi = globalThis.crypto as Crypto | undefined;
  if (cryptoApi && typeof cryptoApi.randomUUID === "function") {
    return `desktop-${cryptoApi.randomUUID()}`;
  }
  return `desktop-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export function createMarketplaceClient(runtime: ClientRuntime): MarketplaceClient {
  const call = async <M extends keyof MethodParams & keyof MethodResults>(
    method: M,
    params: MethodParams[M],
  ): Promise<MethodResults[M]> => {
    try {
      return await runtime.request(method, params);
    } catch (error) {
      throw toMarketplaceError(error);
    }
  };
  return {
    status: () => call("marketplace/status", {}),
    wallet: (params = {}) => call("marketplace/wallet", params),
    jobs: (params = {}) => call("marketplace/jobs", params),
    job: (jobId) => call("marketplace/job", { jobId }),
    workers: (params = {}) => call("marketplace/workers", params),
    receipts: (params = {}) => call("marketplace/receipts", params),
    disputes: (params = {}) => call("marketplace/disputes", params),
    reputation: (params = {}) => call("marketplace/reputation", params),
    command: (params) => call("marketplace/command", params),
  };
}
