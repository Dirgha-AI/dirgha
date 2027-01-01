import { describe, expect, it } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  favouriteModelsPath,
  readFavouriteModels,
  readFavouriteModelsSync,
  setFavouriteModels,
  toggleFavouriteModel,
} from "../model-favourites.js";
import { filterModels, type ModelChoice } from "../model-search.js";

describe("favourite models store", () => {
  it("toggles a model in and out", async () => {
    expect(await toggleFavouriteModel("model-a")).toEqual(["model-a"]);
    expect(await toggleFavouriteModel("model-b")).toEqual(["model-a", "model-b"]);
    expect(await toggleFavouriteModel("model-a")).toEqual(["model-b"]);
    expect(readFavouriteModelsSync()).toEqual(["model-b"]);
  });

  it("ignores empty ids and dedupes when set directly", async () => {
    await setFavouriteModels(["model-a", "model-a", "  ", "model-b"]);
    expect(await readFavouriteModels()).toEqual(["model-a", "model-b"]);
    await toggleFavouriteModel("   ");
    expect(await readFavouriteModels()).toEqual(["model-a", "model-b"]);
  });

  it("treats a malformed file as empty", async () => {
    await mkdir(dirname(favouriteModelsPath()), { recursive: true });
    await writeFile(favouriteModelsPath(), "{not json", "utf8");
    expect(await readFavouriteModels()).toEqual([]);
    expect(readFavouriteModelsSync()).toEqual([]);
  });
});

describe("favourites ordering", () => {
  const models: ModelChoice[] = [
    { id: "a", provider: "p", inputPerM: 0, outputPerM: 0, free: true },
    { id: "b", provider: "p", inputPerM: 0, outputPerM: 0, free: true },
    { id: "c", provider: "p", inputPerM: 0, outputPerM: 0, free: true },
    { id: "d", provider: "p", inputPerM: 0, outputPerM: 0, free: true },
  ];

  it("sorts default, then favourites, then recent, then the rest", () => {
    const rows = filterModels(models, "", {
      defaultModel: "a",
      favouriteModels: ["c"],
      recentModels: ["d"],
    });
    expect(rows.map((row) => row.model.id)).toEqual(["a", "c", "d", "b"]);
    expect(rows[1]!.isFavourite).toBe(true);
  });
});
