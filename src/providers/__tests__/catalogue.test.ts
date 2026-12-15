import { describe, expect, it } from "vitest";
import { activeModels, defaultModel, makeIndex, type ModelDescriptor } from "../catalogue.js";
import { NIM_BY_ID, NIM_CATALOGUE, NIM_DEPRECATED } from "../nim-catalogue.js";

function descriptor(overrides: Partial<ModelDescriptor> = {}): ModelDescriptor {
  return {
    id: "model-a",
    label: "Model A",
    family: "test",
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    tools: true,
    vision: false,
    thinkingMode: "none",
    thinkingParam: null,
    tags: [],
    ...overrides,
  };
}

describe("catalogue helpers", () => {
  it("indexes a catalogue by model id", () => {
    const a = descriptor({ id: "model-a" });
    const b = descriptor({ id: "model-b" });
    const index = makeIndex([a, b]);
    expect(index.get("model-a")).toBe(a);
    expect(index.get("model-b")).toBe(b);
    expect(index.get("model-c")).toBeUndefined();
    expect(makeIndex([]).size).toBe(0);
  });

  it("returns the entry marked defaultModel when one is marked", () => {
    const catalogue = [
      descriptor({ id: "first" }),
      descriptor({ id: "chosen", defaultModel: true }),
      descriptor({ id: "also-default", defaultModel: true }),
    ];
    expect(defaultModel(catalogue).id).toBe("chosen");
  });

  it("falls back to the first entry when no entry is marked default", () => {
    const catalogue = [descriptor({ id: "first" }), descriptor({ id: "second" })];
    expect(defaultModel(catalogue)).toBe(catalogue[0]);
  });

  it("returns undefined for an empty catalogue rather than inventing a model", () => {
    expect(defaultModel([])).toBeUndefined();
  });

  it("drops deprecated entries and keeps everything else, in order", () => {
    const catalogue = [
      descriptor({ id: "live-a" }),
      descriptor({ id: "gone", deprecated: true }),
      descriptor({ id: "live-b", deprecated: false }),
    ];
    expect(activeModels(catalogue).map((m) => m.id)).toEqual(["live-a", "live-b"]);
    expect(activeModels([])).toEqual([]);
  });
});

describe("NIM catalogue invariants", () => {
  it("has unique ids and a by-id index that resolves every entry to itself", () => {
    expect(new Set(NIM_CATALOGUE.map((m) => m.id)).size).toBe(NIM_CATALOGUE.length);
    expect(NIM_BY_ID.size).toBe(NIM_CATALOGUE.length);
    for (const entry of NIM_CATALOGUE) {
      expect(NIM_BY_ID.get(entry.id)).toBe(entry);
    }
  });

  it("never lists a deprecated NIM id as a live catalogue model", () => {
    for (const id of NIM_DEPRECATED) {
      expect(NIM_CATALOGUE.some((m) => m.id === id)).toBe(false);
    }
  });

  it("keeps every entry's output ceiling inside its context window", () => {
    for (const entry of NIM_CATALOGUE) {
      expect(entry.contextWindow, entry.id).toBeGreaterThan(0);
      expect(entry.maxOutputTokens, entry.id).toBeGreaterThan(0);
      expect(entry.maxOutputTokens, entry.id).toBeLessThanOrEqual(entry.contextWindow);
      expect(["none", "always-on", "default-on", "opt-in"], entry.id).toContain(entry.thinkingMode);
    }
  });
});
