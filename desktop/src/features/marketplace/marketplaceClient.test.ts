import { describe, expect, it, vi } from "vitest";

import type { ClientRuntime } from "../../rpc/contracts";
import {
  createMarketplaceClient,
  MarketplaceError,
  toMarketplaceError,
} from "./marketplaceClient";
import { makeStatus } from "./__tests__/fixtures";

function runtimeWith(request: (method: string, params: unknown) => Promise<unknown>): ClientRuntime {
  return { request } as unknown as ClientRuntime;
}

describe("marketplace client", () => {
  it("calls each marketplace RPC method with its params", async () => {
    const request = vi.fn(async (method: string) => {
      switch (method) {
        case "marketplace/status":
          return makeStatus();
        case "marketplace/job":
          return { job: {}, freshness: {}, permissions: {} };
        case "marketplace/command":
          return { operationStatus: "pending" };
        default:
          return {};
      }
    });
    const client = createMarketplaceClient(runtimeWith(request));
    await client.status();
    await client.wallet({ walletId: "wal_1" });
    await client.jobs({ tab: "buying" });
    await client.job("job_1");
    await client.workers({ partyType: "agent" });
    await client.receipts({ jobId: "job_1" });
    await client.disputes({ status: "open" });
    await client.reputation({ principalId: "p1" });
    await client.command({
      command: "fund",
      jobId: "job_1",
      expectedRevision: 1,
      idempotencyKey: "k",
    });
    expect(request).toHaveBeenCalledWith("marketplace/status", {});
    expect(request).toHaveBeenCalledWith("marketplace/wallet", { walletId: "wal_1" });
    expect(request).toHaveBeenCalledWith("marketplace/jobs", { tab: "buying" });
    expect(request).toHaveBeenCalledWith("marketplace/job", { jobId: "job_1" });
    expect(request).toHaveBeenCalledWith("marketplace/workers", { partyType: "agent" });
    expect(request).toHaveBeenCalledWith("marketplace/receipts", { jobId: "job_1" });
    expect(request).toHaveBeenCalledWith("marketplace/disputes", { status: "open" });
    expect(request).toHaveBeenCalledWith("marketplace/reputation", { principalId: "p1" });
    expect(request).toHaveBeenCalledWith("marketplace/command", {
      command: "fund",
      jobId: "job_1",
      expectedRevision: 1,
      idempotencyKey: "k",
    });
  });

  it("maps typed RPC error codes to marketplace error kinds", () => {
    const cases: Array<[string, string, boolean]> = [
      ["MARKETPLACE_NOT_CONFIGURED", "not-configured", false],
      ["MARKETPLACE_UNREACHABLE", "unreachable", true],
      ["MARKETPLACE_TIMEOUT", "timeout", true],
      ["MARKETPLACE_DENIED", "denied", false],
      ["MARKETPLACE_CONFLICT", "conflict", false],
      ["MARKETPLACE_INVALID", "invalid", false],
      ["MARKETPLACE_NOT_FOUND", "not-found", false],
      ["MARKETPLACE_UNAVAILABLE", "unavailable", true],
      ["MARKETPLACE_INVALID_RESPONSE", "invalid-response", false],
    ];
    for (const [code, kind, retryable] of cases) {
      const error = toMarketplaceError({
        code: "RPC_ERROR",
        message: "failed",
        retryable: false,
        data: { code, retryable, correlationId: "corr-1" },
      });
      expect(error).toBeInstanceOf(MarketplaceError);
      expect(error.kind).toBe(kind);
      expect(error.retryable).toBe(retryable);
      expect(error.correlationId).toBe("corr-1");
    }
  });

  it("maps transport errors and preserves details", () => {
    const conflict = toMarketplaceError({
      code: "RPC_ERROR",
      message: "stale",
      data: {
        code: "MARKETPLACE_CONFLICT",
        retryable: false,
        correlationId: "c1",
        details: { currentRevision: 7 },
      },
    });
    expect(conflict.kind).toBe("conflict");
    expect(conflict.details).toEqual({ currentRevision: 7 });

    const disconnected = toMarketplaceError({
      code: "NOT_CONNECTED",
      message: "Not connected; the request was not sent",
      retryable: true,
    });
    expect(disconnected.kind).toBe("unreachable");
    expect(disconnected.retryable).toBe(true);

    const unknown = toMarketplaceError(new Error("something else"));
    expect(unknown.kind).toBe("unknown");
    expect(unknown.retryable).toBe(false);
  });

  it("rejects with a MarketplaceError when the runtime rejects", async () => {
    const client = createMarketplaceClient(
      runtimeWith(async () => {
        throw {
          code: "RPC_ERROR",
          message: "denied",
          data: { code: "MARKETPLACE_DENIED", retryable: false, correlationId: "c2" },
        };
      }),
    );
    await expect(client.jobs()).rejects.toMatchObject({
      kind: "denied",
      retryable: false,
      correlationId: "c2",
    });
  });
});
