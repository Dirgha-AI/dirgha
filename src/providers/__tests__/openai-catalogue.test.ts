import { describe, expect, it } from "vitest";
import {
  OPENAI_ACTIVE,
  OPENAI_BY_ID,
  OPENAI_CATALOGUE,
  OPENAI_DEFAULT,
} from "../openai-catalogue.js";
import { expectCatalogueInvariants } from "./catalogue-invariants.js";

describe("OpenAI model catalogue", () => {
  it("holds the catalogue invariants", () => {
    expectCatalogueInvariants(OPENAI_CATALOGUE, {
      byId: OPENAI_BY_ID,
      defaultId: "gpt-5",
    });
  });

  it("lists the OpenAI models with the expected default", () => {
    expect(OPENAI_CATALOGUE.map((m) => m.id)).toEqual([
      "gpt-5",
      "gpt-4o",
      "gpt-4o-mini",
      "o3",
      "o4-mini",
    ]);
    expect(OPENAI_DEFAULT.id).toBe("gpt-5");
    expect(OPENAI_ACTIVE).toEqual(OPENAI_CATALOGUE);
  });

  it("pins windows and pricing of the headline models", () => {
    expect(OPENAI_BY_ID.get("gpt-5")).toMatchObject({
      contextWindow: 128_000,
      maxOutputTokens: 16_384,
      inputPerM: 2.5,
      outputPerM: 10,
    });
    expect(OPENAI_BY_ID.get("gpt-4o-mini")).toMatchObject({
      inputPerM: 0.15,
      outputPerM: 0.6,
    });
    expect(OPENAI_BY_ID.get("o3")).toMatchObject({
      contextWindow: 200_000,
      maxOutputTokens: 100_000,
      inputPerM: 10,
      outputPerM: 40,
    });
  });

  it("marks the o-series reasoning models always-on and chat models none", () => {
    expect(OPENAI_BY_ID.get("o3")?.thinkingMode).toBe("always-on");
    expect(OPENAI_BY_ID.get("o4-mini")?.thinkingMode).toBe("always-on");
    for (const id of ["gpt-5", "gpt-4o", "gpt-4o-mini"]) {
      expect(OPENAI_BY_ID.get(id)?.thinkingMode, id).toBe("none");
    }
  });

  it("advertises tools and vision on every OpenAI model", () => {
    for (const entry of OPENAI_CATALOGUE) {
      expect(entry.tools, entry.id).toBe(true);
      expect(entry.vision, entry.id).toBe(true);
      expect(entry.family, entry.id).toBe("gpt");
    }
  });
});
