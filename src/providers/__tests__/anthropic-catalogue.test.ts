import { describe, expect, it } from "vitest";
import {
  ANTHROPIC_ACTIVE,
  ANTHROPIC_BY_ID,
  ANTHROPIC_CATALOGUE,
  ANTHROPIC_DEFAULT,
} from "../anthropic-catalogue.js";
import { expectCatalogueInvariants } from "./catalogue-invariants.js";

describe("Anthropic model catalogue", () => {
  it("holds the catalogue invariants", () => {
    expectCatalogueInvariants(ANTHROPIC_CATALOGUE, {
      byId: ANTHROPIC_BY_ID,
      defaultId: "claude-sonnet-4-6",
      minModels: 4,
    });
  });

  it("lists the Anthropic models, default and deprecations", () => {
    expect(ANTHROPIC_CATALOGUE.map((m) => m.id)).toEqual([
      "claude-opus-4-7",
      "claude-sonnet-4-6",
      "claude-haiku-4-5-20251001",
      "claude-sonnet-4-5",
      "claude-opus-4",
    ]);
    expect(ANTHROPIC_DEFAULT.id).toBe("claude-sonnet-4-6");
    expect(ANTHROPIC_ACTIVE.map((m) => m.id)).toEqual([
      "claude-opus-4-7",
      "claude-sonnet-4-6",
      "claude-haiku-4-5-20251001",
    ]);
  });

  it("points deprecated ids at their live replacement", () => {
    expect(ANTHROPIC_BY_ID.get("claude-sonnet-4-5")).toMatchObject({
      deprecated: true,
      replacedBy: "claude-sonnet-4-6",
    });
    expect(ANTHROPIC_BY_ID.get("claude-opus-4")).toMatchObject({
      deprecated: true,
      replacedBy: "claude-opus-4-7",
    });
  });

  it("pins the published per-million pricing and windows", () => {
    expect(ANTHROPIC_BY_ID.get("claude-opus-4-7")).toMatchObject({
      inputPerM: 15,
      outputPerM: 75,
      cachedInputPerM: 1.5,
      contextWindow: 200_000,
      maxOutputTokens: 32_768,
    });
    expect(ANTHROPIC_BY_ID.get("claude-sonnet-4-6")).toMatchObject({
      inputPerM: 3,
      outputPerM: 15,
      cachedInputPerM: 0.3,
      maxOutputTokens: 64_000,
    });
    expect(ANTHROPIC_BY_ID.get("claude-haiku-4-5-20251001")).toMatchObject({
      inputPerM: 0.8,
      outputPerM: 4,
      cachedInputPerM: 0.08,
      maxOutputTokens: 8_192,
    });
  });

  it("enables thinking opt-in with the Anthropic thinking parameter", () => {
    for (const entry of ANTHROPIC_CATALOGUE) {
      expect(entry.thinkingMode).toBe("opt-in");
      expect(entry.thinkingParam).toEqual({
        thinking: { type: "enabled", budget_tokens: 8000 },
      });
    }
  });
});
