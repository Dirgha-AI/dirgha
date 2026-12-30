import { describe, expect, it } from "vitest";
import {
  PERPLEXITY_ACTIVE,
  PERPLEXITY_BY_ID,
  PERPLEXITY_CATALOGUE,
  PERPLEXITY_DEFAULT,
} from "../perplexity-catalogue.js";
import { expectCatalogueInvariants } from "./catalogue-invariants.js";

describe("Perplexity model catalogue", () => {
  it("holds the catalogue invariants", () => {
    expectCatalogueInvariants(PERPLEXITY_CATALOGUE, {
      byId: PERPLEXITY_BY_ID,
      defaultId: "sonar-pro",
    });
  });

  it("lists the Sonar models with the expected default", () => {
    expect(PERPLEXITY_CATALOGUE.map((m) => m.id)).toEqual([
      "sonar-pro",
      "sonar",
      "sonar-reasoning-pro",
      "sonar-reasoning",
    ]);
    expect(PERPLEXITY_DEFAULT.id).toBe("sonar-pro");
    expect(PERPLEXITY_ACTIVE).toEqual(PERPLEXITY_CATALOGUE);
  });

  it("pins windows and pricing per tier", () => {
    expect(PERPLEXITY_BY_ID.get("sonar-pro")).toMatchObject({
      contextWindow: 200_000,
      maxOutputTokens: 8_192,
      inputPerM: 3,
      outputPerM: 15,
    });
    expect(PERPLEXITY_BY_ID.get("sonar")).toMatchObject({
      inputPerM: 1,
      outputPerM: 1,
    });
    expect(PERPLEXITY_BY_ID.get("sonar-reasoning-pro")).toMatchObject({
      inputPerM: 2,
      outputPerM: 8,
    });
  });

  it("distinguishes tool-capable Sonar models from search-only reasoning ones", () => {
    expect(PERPLEXITY_BY_ID.get("sonar-pro")?.tools).toBe(true);
    expect(PERPLEXITY_BY_ID.get("sonar")?.tools).toBe(true);
    expect(PERPLEXITY_BY_ID.get("sonar-reasoning-pro")?.tools).toBe(false);
    expect(PERPLEXITY_BY_ID.get("sonar-reasoning")?.tools).toBe(false);
    for (const entry of PERPLEXITY_CATALOGUE) {
      expect(entry.vision, entry.id).toBe(false);
      expect(entry.tags, entry.id).toContain("search");
    }
  });

  it("makes the reasoning models always-on thinkers", () => {
    expect(PERPLEXITY_BY_ID.get("sonar-reasoning-pro")?.thinkingMode).toBe("always-on");
    expect(PERPLEXITY_BY_ID.get("sonar-reasoning")?.thinkingMode).toBe("always-on");
    expect(PERPLEXITY_BY_ID.get("sonar")?.thinkingMode).toBe("none");
  });
});
