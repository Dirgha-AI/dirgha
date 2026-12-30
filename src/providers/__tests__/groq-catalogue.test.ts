import { describe, expect, it } from "vitest";
import { GroqProvider } from "../extra-providers.js";
import {
  GROQ_ACTIVE,
  GROQ_BY_ID,
  GROQ_CATALOGUE,
  GROQ_DEFAULT,
} from "../groq-catalogue.js";
import { expectCatalogueInvariants } from "./catalogue-invariants.js";

describe("Groq model catalogue", () => {
  it("holds the catalogue invariants", () => {
    expectCatalogueInvariants(GROQ_CATALOGUE, {
      byId: GROQ_BY_ID,
      defaultId: "llama-3.3-70b-versatile",
      minModels: 6,
    });
  });

  it("lists the Groq models with the expected default", () => {
    expect(GROQ_CATALOGUE.map((m) => m.id)).toEqual([
      "llama-3.3-70b-versatile",
      "llama-3.1-8b-instant",
      "mixtral-8x7b-32768",
      "gemma2-9b-it",
      "openai/gpt-oss-120b",
      "qwen-qwq-32b",
    ]);
    expect(GROQ_DEFAULT.id).toBe("llama-3.3-70b-versatile");
    expect(GROQ_ACTIVE).toEqual(GROQ_CATALOGUE);
  });

  it("gives every model an explicit thinking mode and enables it only for QwQ", () => {
    expect(GROQ_CATALOGUE.map((m) => [m.id, m.thinkingMode])).toEqual([
      ["llama-3.3-70b-versatile", "none"],
      ["llama-3.1-8b-instant", "none"],
      ["mixtral-8x7b-32768", "none"],
      ["gemma2-9b-it", "none"],
      ["openai/gpt-oss-120b", "none"],
      ["qwen-qwq-32b", "always-on"],
    ]);
    for (const entry of GROQ_CATALOGUE) {
      expect(entry.thinkingParam, entry.id).toBeNull();
    }
    const provider = new GroqProvider({ apiKey: "test-only" });
    for (const entry of GROQ_CATALOGUE) {
      expect(provider.supportsThinking(`groq/${entry.id}`), entry.id).toBe(
        entry.thinkingMode !== "none",
      );
    }
    expect(provider.supportsThinking("groq/not-in-the-catalogue")).toBe(false);
  });

  it("pins windows and pricing of the headline models", () => {
    expect(GROQ_BY_ID.get("llama-3.3-70b-versatile")).toMatchObject({
      contextWindow: 128_000,
      maxOutputTokens: 32_768,
      inputPerM: 0.59,
      outputPerM: 0.79,
    });
    expect(GROQ_BY_ID.get("llama-3.1-8b-instant")).toMatchObject({
      inputPerM: 0.05,
      outputPerM: 0.08,
    });
    expect(GROQ_BY_ID.get("openai/gpt-oss-120b")).toMatchObject({
      contextWindow: 131_000,
      inputPerM: 0.15,
      outputPerM: 0.75,
    });
    expect(GROQ_BY_ID.get("gemma2-9b-it")?.contextWindow).toBe(8_192);
  });

  it("keeps tool calling on and vision off for every Groq model", () => {
    for (const entry of GROQ_CATALOGUE) {
      expect(entry.tools, entry.id).toBe(true);
      expect(entry.vision, entry.id).toBe(false);
    }
  });

  it("marks only QwQ as always-on reasoning", () => {
    const alwaysOn = GROQ_CATALOGUE.filter((m) => m.thinkingMode === "always-on").map((m) => m.id);
    expect(alwaysOn).toEqual(["qwen-qwq-32b"]);
  });
});
