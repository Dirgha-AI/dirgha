import { describe, expect, it } from "vitest";
import {
  CEREBRAS_ACTIVE,
  CEREBRAS_BY_ID,
  CEREBRAS_CATALOGUE,
  CEREBRAS_DEFAULT,
} from "../cerebras-catalogue.js";
import { expectCatalogueInvariants } from "./catalogue-invariants.js";

describe("Cerebras model catalogue", () => {
  it("holds the catalogue invariants", () => {
    expectCatalogueInvariants(CEREBRAS_CATALOGUE, {
      byId: CEREBRAS_BY_ID,
      defaultId: "llama-3.3-70b",
    });
  });

  it("lists the Cerebras models with the expected default", () => {
    expect(CEREBRAS_CATALOGUE.map((m) => m.id)).toEqual([
      "llama-3.3-70b",
      "llama-3.1-8b",
      "qwen-3-32b",
    ]);
    expect(CEREBRAS_DEFAULT.id).toBe("llama-3.3-70b");
    expect(CEREBRAS_ACTIVE).toEqual(CEREBRAS_CATALOGUE);
  });

  it("keeps every preview-tier model free", () => {
    for (const entry of CEREBRAS_CATALOGUE) {
      expect(entry.inputPerM, entry.id).toBe(0);
      expect(entry.outputPerM, entry.id).toBe(0);
      expect(entry.contextWindow, entry.id).toBe(128_000);
      expect(entry.maxOutputTokens, entry.id).toBe(8_192);
      expect(entry.tools, entry.id).toBe(true);
      expect(entry.tags, entry.id).toContain("free");
    }
  });

  it("marks only the reasoning model as thinking opt-in", () => {
    expect(CEREBRAS_BY_ID.get("qwen-3-32b")?.thinkingMode).toBe("opt-in");
    expect(CEREBRAS_BY_ID.get("llama-3.3-70b")?.thinkingMode).toBe("none");
    expect(CEREBRAS_BY_ID.get("llama-3.1-8b")?.thinkingMode).toBe("none");
  });
});
