import { describe, expect, it } from "vitest";

import {
  marketplaceRouteHash,
  parseMarketplaceRoute,
  sameMarketplaceRoute,
} from "./routes";

describe("marketplace routes", () => {
  it("parses the canonical Marketplace routes", () => {
    expect(parseMarketplaceRoute("#/marketplace")).toEqual({ section: "hub" });
    expect(parseMarketplaceRoute("#/marketplace/jobs")).toEqual({ section: "jobs" });
    expect(parseMarketplaceRoute("#/marketplace/jobs/job_9")).toEqual({
      section: "jobs",
      jobId: "job_9",
    });
    expect(parseMarketplaceRoute("#/marketplace/wallet")).toEqual({
      section: "wallet",
      walletTab: "overview",
    });
    expect(parseMarketplaceRoute("#/marketplace/wallet/approvals")).toEqual({
      section: "wallet",
      walletTab: "approvals",
    });
    expect(parseMarketplaceRoute("#/marketplace/receipts")).toEqual({ section: "receipts" });
    expect(parseMarketplaceRoute("#/marketplace/disputes/dsp_1")).toEqual({
      section: "disputes",
      disputeId: "dsp_1",
    });
    expect(parseMarketplaceRoute("#/marketplace/reputation/p1")).toEqual({
      section: "reputation",
      principalId: "p1",
    });
  });

  it("keeps the six top-level aliases resolving to the same sub-views", () => {
    expect(parseMarketplaceRoute("#/wallet")).toEqual({
      section: "wallet",
      walletTab: "overview",
    });
    expect(parseMarketplaceRoute("#/wallet/caps")).toEqual({
      section: "wallet",
      walletTab: "caps",
    });
    expect(parseMarketplaceRoute("#/jobs/job_1")).toEqual({ section: "jobs", jobId: "job_1" });
    expect(parseMarketplaceRoute("#/orders")).toEqual({ section: "jobs" });
    expect(parseMarketplaceRoute("#/receipts")).toEqual({ section: "receipts" });
    expect(parseMarketplaceRoute("#/disputes/dsp_2")).toEqual({
      section: "disputes",
      disputeId: "dsp_2",
    });
    expect(parseMarketplaceRoute("#/reputation/p2")).toEqual({
      section: "reputation",
      principalId: "p2",
    });
    expect(parseMarketplaceRoute("#/marketplace/workers")).toEqual({ section: "hub" });
  });

  it("ignores unrelated hashes and query strings", () => {
    expect(parseMarketplaceRoute("")).toBeNull();
    expect(parseMarketplaceRoute("#")).toBeNull();
    expect(parseMarketplaceRoute("#settings/agent-config")).toBeNull();
    expect(parseMarketplaceRoute("#ticket=abc")).toBeNull();
    expect(parseMarketplaceRoute("#/unknown")).toBeNull();
    expect(parseMarketplaceRoute("#/marketplace/jobs?tab=buying")).toEqual({ section: "jobs" });
  });

  it("builds canonical copyable hashes", () => {
    expect(marketplaceRouteHash({ section: "hub" })).toBe("#/marketplace");
    expect(marketplaceRouteHash({ section: "jobs" })).toBe("#/marketplace/jobs");
    expect(marketplaceRouteHash({ section: "jobs", jobId: "job 1" })).toBe(
      "#/marketplace/jobs/job%201",
    );
    expect(marketplaceRouteHash({ section: "wallet", walletTab: "overview" })).toBe(
      "#/marketplace/wallet",
    );
    expect(marketplaceRouteHash({ section: "wallet", walletTab: "caps" })).toBe(
      "#/marketplace/wallet/caps",
    );
    expect(marketplaceRouteHash({ section: "disputes", disputeId: "dsp_1" })).toBe(
      "#/marketplace/disputes/dsp_1",
    );
    expect(marketplaceRouteHash({ section: "reputation", principalId: "p1" })).toBe(
      "#/marketplace/reputation/p1",
    );
  });

  it("round-trips every canonical route", () => {
    const routes = [
      { section: "hub" as const },
      { section: "jobs" as const, jobId: "job_1" },
      { section: "wallet" as const, walletTab: "approvals" as const },
      { section: "receipts" as const },
      { section: "disputes" as const, disputeId: "dsp_1" },
      { section: "reputation" as const, principalId: "p1" },
    ];
    for (const route of routes) {
      expect(parseMarketplaceRoute(marketplaceRouteHash(route))).toEqual(route);
    }
  });

  it("compares routes including detail targets", () => {
    expect(sameMarketplaceRoute({ section: "jobs" }, { section: "jobs" })).toBe(true);
    expect(sameMarketplaceRoute({ section: "jobs", jobId: "a" }, { section: "jobs", jobId: "b" })).toBe(
      false,
    );
    expect(
      sameMarketplaceRoute(
        { section: "wallet", walletTab: "overview" },
        { section: "wallet" },
      ),
    ).toBe(true);
  });
});
