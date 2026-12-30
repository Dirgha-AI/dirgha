import { describe, expect, it } from "vitest";
import {
  MISTRAL_ACTIVE,
  MISTRAL_BY_ID,
  MISTRAL_CATALOGUE,
  MISTRAL_DEFAULT,
} from "../mistral-catalogue.js";
import { expectCatalogueInvariants } from "./catalogue-invariants.js";

describe("Mistral model catalogue", () => {
  it("holds the catalogue invariants", () => {
    expectCatalogueInvariants(MISTRAL_CATALOGUE, {
      byId: MISTRAL_BY_ID,
      defaultId: "mistral-large-latest",
    });
  });

  it("lists the Mistral models with the expected default", () => {
    expect(MISTRAL_CATALOGUE.map((m) => m.id)).toEqual([
      "mistral-large-latest",
      "mistral-medium-3",
      "codestral-latest",
      "magistral-medium-latest",
    ]);
    expect(MISTRAL_DEFAULT.id).toBe("mistral-large-latest");
    expect(MISTRAL_ACTIVE).toEqual(MISTRAL_CATALOGUE);
  });

  it("pins windows and pricing per model", () => {
    expect(MISTRAL_BY_ID.get("mistral-large-latest")).toMatchObject({
      contextWindow: 128_000,
      inputPerM: 2,
      outputPerM: 6,
    });
    expect(MISTRAL_BY_ID.get("mistral-medium-3")).toMatchObject({
      inputPerM: 0.4,
      outputPerM: 2,
    });
    expect(MISTRAL_BY_ID.get("codestral-latest")).toMatchObject({
      contextWindow: 256_000,
      maxOutputTokens: 256_000,
      inputPerM: 0.3,
      outputPerM: 0.9,
    });
    expect(MISTRAL_BY_ID.get("magistral-medium-latest")).toMatchObject({
      contextWindow: 40_000,
      thinkingMode: "always-on",
    });
  });

  it("advertises tool calling and no vision for every Mistral model", () => {
    for (const entry of MISTRAL_CATALOGUE) {
      expect(entry.tools, entry.id).toBe(true);
      expect(entry.vision, entry.id).toBe(false);
      expect(entry.family, entry.id).toBe("mistral");
    }
  });
});
