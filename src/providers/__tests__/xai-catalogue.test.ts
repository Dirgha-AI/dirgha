import { describe, expect, it } from "vitest";
import {
  XAI_ACTIVE,
  XAI_BY_ID,
  XAI_CATALOGUE,
  XAI_DEFAULT,
} from "../xai-catalogue.js";
import { expectCatalogueInvariants } from "./catalogue-invariants.js";

describe("xAI model catalogue", () => {
  it("holds the catalogue invariants", () => {
    expectCatalogueInvariants(XAI_CATALOGUE, {
      byId: XAI_BY_ID,
      defaultId: "grok-3",
    });
  });

  it("lists the Grok models with the expected default", () => {
    expect(XAI_CATALOGUE.map((m) => m.id)).toEqual([
      "grok-3",
      "grok-3-mini",
      "grok-2-vision-1212",
    ]);
    expect(XAI_DEFAULT.id).toBe("grok-3");
    expect(XAI_ACTIVE).toEqual(XAI_CATALOGUE);
  });

  it("pins windows and pricing per model", () => {
    expect(XAI_BY_ID.get("grok-3")).toMatchObject({
      contextWindow: 131_000,
      maxOutputTokens: 131_000,
      inputPerM: 3,
      outputPerM: 15,
    });
    expect(XAI_BY_ID.get("grok-3-mini")).toMatchObject({
      inputPerM: 0.3,
      outputPerM: 0.5,
      thinkingMode: "opt-in",
      thinkingParam: { reasoning_effort: "high" },
    });
    expect(XAI_BY_ID.get("grok-2-vision-1212")).toMatchObject({
      contextWindow: 32_768,
      inputPerM: 2,
      outputPerM: 10,
      vision: true,
    });
  });

  it("marks only the vision model as vision-capable", () => {
    const vision = XAI_CATALOGUE.filter((m) => m.vision).map((m) => m.id);
    expect(vision).toEqual(["grok-2-vision-1212"]);
  });
});
