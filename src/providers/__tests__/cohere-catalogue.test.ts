import { describe, expect, it } from "vitest";
import {
  COHERE_ACTIVE,
  COHERE_BY_ID,
  COHERE_CATALOGUE,
  COHERE_DEFAULT,
} from "../cohere-catalogue.js";
import { expectCatalogueInvariants } from "./catalogue-invariants.js";

describe("Cohere model catalogue", () => {
  it("holds the catalogue invariants", () => {
    expectCatalogueInvariants(COHERE_CATALOGUE, {
      byId: COHERE_BY_ID,
      defaultId: "command-a-03-2025",
    });
  });

  it("lists the Command models with the expected default", () => {
    expect(COHERE_CATALOGUE.map((m) => m.id)).toEqual([
      "command-a-03-2025",
      "command-r-plus-08-2024",
      "command-r-08-2024",
    ]);
    expect(COHERE_DEFAULT.id).toBe("command-a-03-2025");
    expect(COHERE_ACTIVE).toEqual(COHERE_CATALOGUE);
  });

  it("pins windows and pricing per tier", () => {
    expect(COHERE_BY_ID.get("command-a-03-2025")).toMatchObject({
      contextWindow: 256_000,
      maxOutputTokens: 8_192,
      inputPerM: 2.5,
      outputPerM: 10,
    });
    expect(COHERE_BY_ID.get("command-r-plus-08-2024")).toMatchObject({
      contextWindow: 128_000,
      maxOutputTokens: 4_096,
      inputPerM: 2.5,
      outputPerM: 10,
    });
    expect(COHERE_BY_ID.get("command-r-08-2024")).toMatchObject({
      inputPerM: 0.15,
      outputPerM: 0.6,
    });
  });

  it("advertises tool calling on every Command model and no vision", () => {
    for (const entry of COHERE_CATALOGUE) {
      expect(entry.tools, entry.id).toBe(true);
      expect(entry.vision, entry.id).toBe(false);
      expect(entry.family, entry.id).toBe("cohere");
      expect(entry.thinkingMode, entry.id).toBe("none");
    }
  });
});
