import { describe, expect, it, vi } from "vitest";

import {
  MARKETPLACE_FAILED,
  MARKETPLACE_INVALID,
  MARKETPLACE_UNAVAILABLE,
  MarketplaceError,
  createTransportMarketplace,
  createUnavailableMarketplace,
  resolveMarketplace,
  type MarketplaceTransport,
} from "./marketplaceClient";

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "acme.review-tools",
    name: "Review tools",
    version: "1.2.0",
    description: "Review code changes",
    publisher: "Acme",
    capabilities: ["tools:provide"],
    ...overrides,
  };
}

function transport(overrides: Partial<MarketplaceTransport> = {}): MarketplaceTransport {
  return {
    list: async () => ({ entries: [entry()] }),
    detail: async (id: string) => ({
      ...entry(),
      manifest: JSON.stringify({
        schema: "dirgha.extension/1",
        id,
        name: "Review tools",
        version: "1.2.0",
        entry: "index.mjs",
        capabilities: ["tools:provide"],
      }),
    }),
    ...overrides,
  };
}

describe("unavailable marketplace", () => {
  it("reports why and rejects every operation with a named error", async () => {
    const client = createUnavailableMarketplace("no catalog configured");
    expect(client.availability).toEqual({ available: false, reason: "no catalog configured" });
    await expect(client.list()).rejects.toMatchObject({
      code: MARKETPLACE_UNAVAILABLE,
      name: "MarketplaceUnavailableError",
    });
    await expect(client.detail("acme.review-tools")).rejects.toMatchObject({
      code: MARKETPLACE_UNAVAILABLE,
    });
  });

  it("is what resolution returns when no transport exists", () => {
    const client = resolveMarketplace();
    expect(client.availability.available).toBe(false);
    if (client.availability.available) throw new Error("expected unavailable");
    expect(client.availability.reason).toMatch(/No marketplace catalog is configured/);
  });
});

describe("transport marketplace", () => {
  it("parses the catalog and the detail from raw transport payloads", async () => {
    const source = transport();
    const list = vi.spyOn(source, "list");
    const detail = vi.spyOn(source, "detail");
    const client = createTransportMarketplace(source);
    expect(client.availability).toEqual({ available: true });

    const entries = await client.list();
    expect(entries[0].id).toBe("acme.review-tools");
    expect(entries[0].capabilities).toEqual(["tools:provide"]);

    const opened = await client.detail("acme.review-tools");
    expect(opened.id).toBe("acme.review-tools");
    expect(opened.manifest).toMatch(/"schema":"dirgha.extension\/1"/);
    expect(list).toHaveBeenCalledTimes(1);
    expect(detail).toHaveBeenCalledWith("acme.review-tools");
  });

  it("resolves a transport into an available client", () => {
    expect(resolveMarketplace({ transport: transport() }).availability).toEqual({
      available: true,
    });
  });

  it("names a transport failure instead of returning an empty catalog", async () => {
    const client = createTransportMarketplace(
      transport({
        list: async () => {
          throw new Error("catalog offline");
        },
      }),
    );
    await expect(client.list()).rejects.toMatchObject({
      code: MARKETPLACE_FAILED,
      message: expect.stringContaining("catalog offline"),
    });
  });

  it("refuses a malformed catalog payload", async () => {
    const client = createTransportMarketplace(
      transport({ list: async () => ({ entries: [entry({ capabilities: ["shell:root"] })] }) }),
    );
    const failure = client.list();
    await expect(failure).rejects.toBeInstanceOf(MarketplaceError);
    await expect(failure).rejects.toMatchObject({ code: MARKETPLACE_INVALID });
    await expect(failure).rejects.toThrow(/cannot describe/);
  });

  it("refuses a detail without manifest text", async () => {
    const client = createTransportMarketplace(
      transport({ detail: async () => entry() }),
    );
    await expect(client.detail("acme.review-tools")).rejects.toMatchObject({
      code: MARKETPLACE_INVALID,
    });
  });
});
