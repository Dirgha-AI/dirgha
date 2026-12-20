import { describe, expect, it } from "vitest";

import {
  MarketplaceCatalogError,
  parseCatalogDetail,
  parseCatalogEntries,
} from "./marketplaceCatalog";

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "acme.review-tools",
    name: "Review tools",
    version: "1.2.0",
    description: "Review code changes",
    publisher: "Acme",
    capabilities: ["tools:provide", "filesystem:read"],
    ...overrides,
  };
}

function manifestText(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema: "dirgha.extension/1",
    id: "acme.review-tools",
    name: "Review tools",
    version: "1.2.0",
    description: "Review code changes",
    entry: "index.mjs",
    capabilities: ["tools:provide", "filesystem:read"],
    ...overrides,
  });
}

describe("catalog entries", () => {
  it("parses an entry and normalises its capability list", () => {
    const [parsed] = parseCatalogEntries({
      entries: [
        entry({
          capabilities: ["filesystem:read", "tools:provide", "tools:provide"],
        }),
      ],
    });
    expect(parsed).toEqual({
      id: "acme.review-tools",
      name: "Review tools",
      version: "1.2.0",
      description: "Review code changes",
      publisher: "Acme",
      capabilities: ["tools:provide", "filesystem:read"],
    });
  });

  it("defaults an omitted description and accepts an empty catalog", () => {
    const [parsed] = parseCatalogEntries({
      entries: [entry({ description: undefined, capabilities: [] })],
    });
    expect(parsed.description).toBe("");
    expect(parsed.capabilities).toEqual([]);
    expect(parseCatalogEntries({ entries: [] })).toEqual([]);
  });

  it.each([
    ["no catalog object", null, /no catalog object/],
    ["no entries array", {}, /no entries array/],
    ["a non-object entry", { entries: [null] }, /is not an object/],
    ["a missing id", { entries: [entry({ id: "" })] }, /id must be a non-empty string/],
    ["an uppercase id", { entries: [entry({ id: "Acme.Tools" })] }, /id must be lowercase/],
    ["a missing name", { entries: [entry({ name: " " })] }, /name must be a non-empty string/],
    ["an overlong name", { entries: [entry({ name: "x".repeat(81) })] }, /name must be at most 80/],
    ["an unreadable version", { entries: [entry({ version: "latest" })] }, /version must look like/],
    ["a missing publisher", { entries: [entry({ publisher: "" })] }, /publisher must be a non-empty string/],
    ["a non-string description", { entries: [entry({ description: 3 })] }, /description must be a string/],
    ["a non-array capability list", { entries: [entry({ capabilities: "tools:provide" })] }, /capabilities must be an array/],
    ["an unknown capability", { entries: [entry({ capabilities: ["shell:root"] })] }, /cannot describe/],
    ["a repeated id", { entries: [entry(), entry()] }, /repeats id/],
  ])("refuses %s", (_case, value, message) => {
    expect(() => parseCatalogEntries(value)).toThrow(MarketplaceCatalogError);
    expect(() => parseCatalogEntries(value)).toThrow(message as RegExp);
  });
});

describe("catalog detail", () => {
  it("parses an entry with the manifest text it would install", () => {
    const detail = parseCatalogDetail({
      ...entry({ capabilities: ["filesystem:read", "tools:provide"] }),
      manifest: manifestText(),
    });
    expect(detail.id).toBe("acme.review-tools");
    expect(detail.capabilities).toEqual(["tools:provide", "filesystem:read"]);
    expect(detail.manifest).toBe(manifestText());
  });

  it.each([
    ["no detail object", null, /detail is not an object/],
    ["a missing manifest", entry(), /manifest must be the dirgha\.extension\/1 JSON text/],
    ["an empty manifest", { ...entry(), manifest: "  " }, /manifest must be/],
    ["a non-string manifest", { ...entry(), manifest: 42 }, /manifest must be/],
    ["an invalid entry", { ...entry({ version: "next" }), manifest: manifestText() }, /version must look like/],
  ])("refuses %s", (_case, value, message) => {
    expect(() => parseCatalogDetail(value)).toThrow(MarketplaceCatalogError);
    expect(() => parseCatalogDetail(value)).toThrow(message as RegExp);
  });
});
