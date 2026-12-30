import { describe, expect, it } from "vitest";
import {
  TOGETHER_ACTIVE,
  TOGETHER_BY_ID,
  TOGETHER_CATALOGUE,
  TOGETHER_DEFAULT,
} from "../together-catalogue.js";
import { expectCatalogueInvariants } from "./catalogue-invariants.js";

describe("Together AI model catalogue", () => {
  it("holds the catalogue invariants", () => {
    expectCatalogueInvariants(TOGETHER_CATALOGUE, {
      byId: TOGETHER_BY_ID,
      defaultId: "meta-llama/Llama-3.3-70B-Instruct-Turbo",
    });
  });

  it("lists the Together models with the expected default", () => {
    expect(TOGETHER_CATALOGUE.map((m) => m.id)).toEqual([
      "meta-llama/Llama-3.3-70B-Instruct-Turbo",
      "deepseek-ai/DeepSeek-R1",
      "Qwen/Qwen2.5-72B-Instruct-Turbo",
    ]);
    expect(TOGETHER_DEFAULT.id).toBe("meta-llama/Llama-3.3-70B-Instruct-Turbo");
    expect(TOGETHER_ACTIVE).toEqual(TOGETHER_CATALOGUE);
  });

  it("pins windows and pricing per model", () => {
    expect(TOGETHER_BY_ID.get("meta-llama/Llama-3.3-70B-Instruct-Turbo")).toMatchObject({
      contextWindow: 131_000,
      maxOutputTokens: 8_192,
      inputPerM: 0.88,
      outputPerM: 0.88,
    });
    expect(TOGETHER_BY_ID.get("deepseek-ai/DeepSeek-R1")).toMatchObject({
      contextWindow: 64_000,
      maxOutputTokens: 32_768,
      inputPerM: 3,
      outputPerM: 7,
      thinkingMode: "always-on",
    });
    expect(TOGETHER_BY_ID.get("Qwen/Qwen2.5-72B-Instruct-Turbo")).toMatchObject({
      contextWindow: 32_768,
      inputPerM: 1.2,
      outputPerM: 1.2,
    });
  });

  it("keeps tool calling on and vision off for every Together model", () => {
    for (const entry of TOGETHER_CATALOGUE) {
      expect(entry.tools, entry.id).toBe(true);
      expect(entry.vision, entry.id).toBe(false);
    }
  });
});
