import { describe, expect, it } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  RECENT_MODELS_LIMIT,
  readRecentModels,
  readRecentModelsSync,
  recentModelsPath,
  recordRecentModel,
} from "../recent-models.js";

describe("recent models store", () => {
  it("records models most-recent-first and deduplicates", async () => {
    await recordRecentModel("model-a");
    await recordRecentModel("model-b");
    await recordRecentModel("model-a");
    expect(await readRecentModels()).toEqual(["model-a", "model-b"]);
    expect(readRecentModelsSync()).toEqual(["model-a", "model-b"]);
  });

  it("caps the list at RECENT_MODELS_LIMIT", async () => {
    for (let i = 0; i < RECENT_MODELS_LIMIT + 4; i++) {
      await recordRecentModel(`model-${i}`);
    }
    const recent = await readRecentModels();
    expect(recent).toHaveLength(RECENT_MODELS_LIMIT);
    expect(recent[0]).toBe(`model-${RECENT_MODELS_LIMIT + 3}`);
  });

  it("ignores empty ids", async () => {
    const before = await readRecentModels();
    await recordRecentModel("   ");
    expect(await readRecentModels()).toEqual(before);
  });

  it("treats a malformed or non-array file as empty", async () => {
    await mkdir(dirname(recentModelsPath()), { recursive: true });
    await writeFile(recentModelsPath(), "{not json", "utf8");
    expect(await readRecentModels()).toEqual([]);
    expect(readRecentModelsSync()).toEqual([]);
    await writeFile(recentModelsPath(), JSON.stringify({ models: ["a"] }), "utf8");
    expect(await readRecentModels()).toEqual([]);
  });

  it("filters non-string entries and duplicates on read", async () => {
    await mkdir(dirname(recentModelsPath()), { recursive: true });
    await writeFile(
      recentModelsPath(),
      JSON.stringify(["a", 42, "a", " b ", null, "c"]),
      "utf8",
    );
    expect(await readRecentModels()).toEqual(["a", "b", "c"]);
  });
});
