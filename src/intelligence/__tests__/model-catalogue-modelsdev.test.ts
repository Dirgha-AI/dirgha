/**
 * models.dev catalogue breadth (parity P-01).
 *
 * `buildModelCatalogue()` merges the cached models.dev catalogue on top of
 * the static provider catalogues and the price table: known ids keep their
 * curated entry, everything else (openrouter, stepfun, …) is added with its
 * cost, context window and capabilities.
 */

import { describe, expect, it } from "vitest";
import { buildModelCatalogue } from "../model-catalogue.js";
import type { ModelsDevCatalog, ModelsDevModel } from "../models-dev-sync.js";

function model(overrides: Partial<ModelsDevModel> & { id: string }): ModelsDevModel {
  return {
    name: overrides.id,
    contextWindow: 128_000,
    maxOutput: 8_192,
    cost: { inputPerM: 1, outputPerM: 2 },
    capabilities: { tools: true, reasoning: false, attachments: false },
    modalities: { input: ["text"], output: ["text"] },
    ...overrides,
  };
}

const catalog: ModelsDevCatalog = {
  fetchedAt: "2027-01-01T00:00:00.000Z",
  providerCount: 3,
  modelCount: 4,
  providers: {
    openrouter: {
      id: "openrouter",
      name: "OpenRouter",
      apiBase: "https://openrouter.ai/api/v1",
      envKeys: ["OPENROUTER_API_KEY"],
      models: [
        model({
          id: "stepfun/step-3",
          name: "StepFun Step 3",
          contextWindow: 200_000,
          maxOutput: 16_000,
          cost: { inputPerM: 0.5, outputPerM: 2, cacheReadPerM: 0.1 },
          capabilities: { tools: true, reasoning: true, attachments: false },
          modalities: { input: ["text", "image"], output: ["text"] },
        }),
        model({
          id: "claude-sonnet-4-6",
          name: "Should not override the static entry",
          cost: { inputPerM: 99, outputPerM: 99 },
        }),
      ],
    },
    stepfun: {
      id: "stepfun",
      name: "StepFun",
      apiBase: null,
      envKeys: ["STEPFUN_API_KEY"],
      models: [
        model({
          id: "step-3-preview",
          cost: { inputPerM: 0, outputPerM: 0 },
          capabilities: { tools: false, reasoning: false, attachments: false },
        }),
      ],
    },
    empty: {
      id: "empty",
      name: "Empty",
      apiBase: null,
      envKeys: [],
      models: undefined as unknown as ModelsDevModel[],
    },
  },
};

describe("buildModelCatalogue with models.dev", () => {
  it("adds models beyond the static catalogues with their metadata", () => {
    const catalogue = buildModelCatalogue({ modelsDev: catalog });
    const step = catalogue.find((m) => m.id === "stepfun/step-3");
    expect(step).toMatchObject({
      provider: "openrouter",
      label: "StepFun Step 3",
      inputPerM: 0.5,
      outputPerM: 2,
      contextWindow: 200_000,
      maxOutputTokens: 16_000,
      cachedInputPerM: 0.1,
      tools: true,
      vision: true,
      free: false,
    });

    const free = catalogue.find((m) => m.id === "step-3-preview");
    expect(free).toMatchObject({ provider: "stepfun", free: true, tools: false });
  });

  it("keeps the curated entry when the id already exists", () => {
    const catalogue = buildModelCatalogue({ modelsDev: catalog });
    const sonnet = catalogue.find((m) => m.id === "claude-sonnet-4-6");
    expect(sonnet?.provider).toBe("anthropic");
    expect(sonnet?.inputPerM).toBe(3);
    expect(catalogue.filter((m) => m.id === "claude-sonnet-4-6")).toHaveLength(1);
  });

  it("leaves the offline catalogue unchanged when no models.dev data is given", () => {
    const base = buildModelCatalogue({ modelsDev: null });
    expect(base.find((m) => m.id === "stepfun/step-3")).toBeUndefined();
    expect(base.find((m) => m.id === "claude-sonnet-4-6")?.provider).toBe("anthropic");
  });

  it("tolerates a provider entry without a models array", () => {
    expect(() => buildModelCatalogue({ modelsDev: catalog })).not.toThrow();
  });
});
