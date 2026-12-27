import { describe, expect, it } from "vitest";

import {
  LOCAL_MODEL_CATALOG,
  findCatalogModel,
  installedModelMatches,
  tierRank,
} from "./catalog";

describe("local model catalog", () => {
  it("lists the documented models smallest first", () => {
    const sizes = LOCAL_MODEL_CATALOG.map((spec) => spec.sizeGb);
    expect(sizes).toEqual([...sizes].sort((left, right) => left - right));
    expect(LOCAL_MODEL_CATALOG.map((spec) => spec.id)).toContain("qwen2.5-coder:7b");
    expect(LOCAL_MODEL_CATALOG.map((spec) => spec.id)).toContain("llama3.2:3b");
  });

  it("ranks tiers from small to frontier", () => {
    expect(tierRank("small")).toBeLessThan(tierRank("balanced"));
    expect(tierRank("balanced")).toBeLessThan(tierRank("strong"));
    expect(tierRank("strong")).toBeLessThan(tierRank("frontier"));
  });

  it("finds a catalog entry by exact id or variant tag", () => {
    expect(findCatalogModel("qwen2.5-coder:7b")?.label).toBe("Qwen2.5 Coder 7B");
    expect(findCatalogModel("QWEN2.5-CODER:7B")?.id).toBe("qwen2.5-coder:7b");
    expect(findCatalogModel("qwen2.5-coder:7b-instruct-q4_K_M")?.id).toBe(
      "qwen2.5-coder:7b",
    );
    expect(findCatalogModel("qwen2.5-coder-7b-instruct")?.id).toBe("qwen2.5-coder:7b");
    expect(findCatalogModel("llama-3.2-3b-instruct")?.id).toBe("llama3.2:3b");
    // A different parameter count is not the catalog entry.
    expect(findCatalogModel("qwen2.5-coder:14b")).toBeNull();
    expect(findCatalogModel("unknown:1b")).toBeNull();
    expect(findCatalogModel("  ")).toBeNull();
  });

  it("matches installed Ollama tags to a catalog entry", () => {
    const spec = LOCAL_MODEL_CATALOG.find((entry) => entry.id === "qwen2.5-coder:7b")!;
    expect(installedModelMatches("qwen2.5-coder:7b", spec)).toBe(true);
    expect(installedModelMatches("qwen2.5-coder:7b-instruct-q4_K_M", spec)).toBe(true);
    expect(installedModelMatches("qwen2.5-coder:14b", spec)).toBe(false);
    expect(installedModelMatches("llama3.2:3b", spec)).toBe(false);
  });
});
