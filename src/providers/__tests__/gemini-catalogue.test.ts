import { describe, expect, it } from "vitest";
import {
  GEMINI_ACTIVE,
  GEMINI_BY_ID,
  GEMINI_CATALOGUE,
  GEMINI_DEFAULT,
} from "../gemini-catalogue.js";
import { expectCatalogueInvariants } from "./catalogue-invariants.js";

describe("Gemini model catalogue", () => {
  it("holds the catalogue invariants", () => {
    expectCatalogueInvariants(GEMINI_CATALOGUE, {
      byId: GEMINI_BY_ID,
      defaultId: "gemini-2.5-pro",
    });
  });

  it("lists the Gemini models, default and deprecation", () => {
    expect(GEMINI_CATALOGUE.map((m) => m.id)).toEqual([
      "gemini-2.5-pro",
      "gemini-2.5-flash",
      "gemini-2.5-flash-lite",
      "gemini-2.0-flash",
    ]);
    expect(GEMINI_DEFAULT.id).toBe("gemini-2.5-pro");
    expect(GEMINI_ACTIVE.map((m) => m.id)).toEqual([
      "gemini-2.5-pro",
      "gemini-2.5-flash",
      "gemini-2.5-flash-lite",
    ]);
    expect(GEMINI_BY_ID.get("gemini-2.0-flash")).toMatchObject({
      deprecated: true,
      replacedBy: "gemini-2.5-flash",
    });
  });

  it("gives every Gemini model the 1M-token context window and vision", () => {
    for (const entry of GEMINI_CATALOGUE) {
      expect(entry.contextWindow, entry.id).toBe(1_000_000);
      expect(entry.vision, entry.id).toBe(true);
      expect(entry.tools, entry.id).toBe(true);
      expect(entry.family, entry.id).toBe("gemini");
    }
  });

  it("pins per-tier pricing", () => {
    expect(GEMINI_BY_ID.get("gemini-2.5-pro")).toMatchObject({
      inputPerM: 1.25,
      outputPerM: 10,
      maxOutputTokens: 65_536,
    });
    expect(GEMINI_BY_ID.get("gemini-2.5-flash")).toMatchObject({
      inputPerM: 0.075,
      outputPerM: 0.3,
    });
    expect(GEMINI_BY_ID.get("gemini-2.5-flash-lite")).toMatchObject({
      inputPerM: 0.0375,
      outputPerM: 0.15,
    });
  });

  it("carries the Gemini thinkingConfig parameter on opt-in models", () => {
    expect(GEMINI_BY_ID.get("gemini-2.5-pro")?.thinkingMode).toBe("opt-in");
    expect(GEMINI_BY_ID.get("gemini-2.5-pro")?.thinkingParam).toEqual({
      generationConfig: { thinkingConfig: { thinkingBudget: 8192 } },
    });
    expect(GEMINI_BY_ID.get("gemini-2.5-flash-lite")?.thinkingMode).toBe("none");
    expect(GEMINI_BY_ID.get("gemini-2.5-flash-lite")?.thinkingParam).toBeNull();
  });
});
