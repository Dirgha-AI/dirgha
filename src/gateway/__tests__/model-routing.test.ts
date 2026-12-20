import { describe, expect, it } from "vitest";
import {
  MODEL_ROUTING_ENV,
  ModelRoutingError,
  modelRoutingFromEnv,
  parseModelRoutingConfig,
  resolveModelRoute,
  validateModelRoutingProviders,
  type ModelRoutingConfig,
} from "../hardening/model-routing.js";

const TABLE: ModelRoutingConfig = parseModelRoutingConfig({
  entries: [
    { exact: "gpt-4o", provider: "openai", model: "gpt-4o-2024-11-20" },
    { prefix: "gpt-", provider: "openai", model: "gpt-4o-mini" },
    { prefix: "gpt-4o-", provider: "openai-eu", model: "gpt-4o-eu" },
    { prefix: "claude-", provider: "anthropic", model: "claude-3-5-sonnet-latest" },
    { default: true, provider: "openai", model: "gpt-4o-mini" },
  ],
});

describe("model-aware routing", () => {
  describe("resolution", () => {
    it("prefers an exact entry over prefix and default entries", () => {
      expect(resolveModelRoute(TABLE, "gpt-4o")).toEqual({
        requestedModel: "gpt-4o",
        provider: "openai",
        model: "gpt-4o-2024-11-20",
        matched: "exact",
      });
    });

    it("picks the longest matching prefix", () => {
      expect(resolveModelRoute(TABLE, "gpt-4o-2024-08-06")).toMatchObject({
        provider: "openai-eu",
        model: "gpt-4o-eu",
        matched: "prefix",
      });
      expect(resolveModelRoute(TABLE, "gpt-3.5-turbo")).toMatchObject({
        provider: "openai",
        model: "gpt-4o-mini",
        matched: "prefix",
      });
      expect(resolveModelRoute(TABLE, "claude-3-5-haiku-latest")).toMatchObject({
        provider: "anthropic",
        model: "claude-3-5-sonnet-latest",
        matched: "prefix",
      });
    });

    it("falls back to the default entry for unmatched models", () => {
      expect(resolveModelRoute(TABLE, "mystery-model")).toEqual({
        requestedModel: "mystery-model",
        provider: "openai",
        model: "gpt-4o-mini",
        matched: "default",
      });
    });

    it("fails closed for unknown models when no default entry exists", () => {
      const strict = parseModelRoutingConfig({
        entries: [{ exact: "gpt-4o", provider: "openai", model: "gpt-4o" }],
      });
      try {
        resolveModelRoute(strict, "unknown-model");
        expect.unreachable("expected failure");
      } catch (error) {
        expect(error).toBeInstanceOf(ModelRoutingError);
        expect((error as ModelRoutingError).code).toBe("unknown_model");
        expect((error as ModelRoutingError).message).toContain("unknown-model");
      }
    });

    it("treats an empty/missing model as unknown and fails closed by default", () => {
      const strict = parseModelRoutingConfig({
        entries: [{ exact: "gpt-4o", provider: "openai", model: "gpt-4o" }],
      });
      expect(() => resolveModelRoute(strict, "")).toThrow(ModelRoutingError);
      expect(() => resolveModelRoute(strict, "   ")).toThrow(ModelRoutingError);
    });

    it("routes unknown models to the named fallback when policy is fallback", () => {
      const fallbackTable = parseModelRoutingConfig({
        entries: [{ exact: "gpt-4o", provider: "openai", model: "gpt-4o" }],
        unknownModelPolicy: "fallback",
        fallback: { provider: "openai-backup", model: "gpt-4o-mini-backup" },
      });
      expect(resolveModelRoute(fallbackTable, "brand-new-model")).toEqual({
        requestedModel: "brand-new-model",
        provider: "openai-backup",
        model: "gpt-4o-mini-backup",
        matched: "fallback",
      });
      // Known models still use their exact route.
      expect(resolveModelRoute(fallbackTable, "gpt-4o").matched).toBe("exact");
    });

    it("is deterministic for table order on equal prefixes", () => {
      const table = parseModelRoutingConfig({
        entries: [
          { prefix: "m-", provider: "one", model: "first" },
          { prefix: "m-", provider: "two", model: "second" },
        ],
      });
      expect(resolveModelRoute(table, "m-1").model).toBe("first");
    });
  });

  describe("configuration validation", () => {
    it("rejects malformed entries and tables", () => {
      expect(() => parseModelRoutingConfig(null)).toThrow(/expected an object/);
      expect(() => parseModelRoutingConfig({ entries: [] })).toThrow(/non-empty array/);
      expect(() =>
        parseModelRoutingConfig({ entries: [{ provider: "openai", model: "x" }] }),
      ).toThrow(/exactly one of 'exact', 'prefix', or 'default'/);
      expect(() =>
        parseModelRoutingConfig({ entries: [{ exact: "a", prefix: "b", provider: "openai", model: "x" }] }),
      ).toThrow(/exactly one of/);
      expect(() =>
        parseModelRoutingConfig({ entries: [{ exact: "a", provider: "", model: "x" }] }),
      ).toThrow(/non-empty provider/);
      expect(() =>
        parseModelRoutingConfig({ entries: [{ exact: "a", provider: "openai", model: "" }] }),
      ).toThrow(/non-empty model/);
      expect(() =>
        parseModelRoutingConfig({
          entries: [
            { default: true, provider: "openai", model: "x" },
            { default: true, provider: "openai", model: "y" },
          ],
        }),
      ).toThrow(/at most one default/);
      expect(() =>
        parseModelRoutingConfig({ entries: [{ default: false, provider: "openai", model: "x" }] }),
      ).toThrow(/must be true/);
    });

    it("rejects unknown-model policy inconsistencies", () => {
      expect(() =>
        parseModelRoutingConfig({
          entries: [{ exact: "a", provider: "openai", model: "x" }],
          unknownModelPolicy: "explode",
        }),
      ).toThrow(/must be 'fail' or 'fallback'/);
      expect(() =>
        parseModelRoutingConfig({
          entries: [{ exact: "a", provider: "openai", model: "x" }],
          unknownModelPolicy: "fallback",
        }),
      ).toThrow(/requires a fallback target/);
      expect(() =>
        parseModelRoutingConfig({
          entries: [{ exact: "a", provider: "openai", model: "x" }],
          fallback: { provider: "openai", model: "y" },
        }),
      ).toThrow(/requires unknownModelPolicy 'fallback'/);
    });

    it("parses from env and fails closed on invalid JSON", () => {
      expect(modelRoutingFromEnv({} as NodeJS.ProcessEnv)).toBeUndefined();
      const parsed = modelRoutingFromEnv({
        [MODEL_ROUTING_ENV]: JSON.stringify({
          entries: [{ exact: "gpt-4o", provider: "openai", model: "gpt-4o" }],
        }),
      } as NodeJS.ProcessEnv);
      expect(parsed?.entries).toHaveLength(1);
      expect(() => modelRoutingFromEnv({ [MODEL_ROUTING_ENV]: "{oops" } as NodeJS.ProcessEnv)).toThrow(
        /not valid JSON/,
      );
    });

    it("validates provider references and wire compatibility", () => {
      const providers = {
        openai: { wire: "openai" as const },
        "openai-eu": { wire: "openai" as const },
        anthropic: { wire: "anthropic" as const },
      };
      expect(() => validateModelRoutingProviders(TABLE, providers)).not.toThrow();
      const missing = parseModelRoutingConfig({
        entries: [{ exact: "x", provider: "ghost", model: "y" }],
      });
      expect(() => validateModelRoutingProviders(missing, providers)).toThrow(/unknown provider 'ghost'/);
      const wrongWire = parseModelRoutingConfig({
        entries: [{ exact: "x", provider: "anthropic", model: "y" }],
      });
      expect(() => validateModelRoutingProviders(wrongWire, providers, "openai")).toThrow(/serves the anthropic wire/);
    });
  });
});
