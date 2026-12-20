import { describe, expect, it } from "vitest";
import {
  MemoryStorage,
  createAppStorage,
  createLocalStorageAdapter,
  createPreferencesAdapter,
} from "../www/cache/storage.js";

describe("storage adapters", () => {
  it("MemoryStorage stores, reads and removes values", async () => {
    const storage = new MemoryStorage();
    expect(await storage.getItem("k")).toBeNull();
    await storage.setItem("k", "v");
    expect(await storage.getItem("k")).toBe("v");
    await storage.removeItem("k");
    expect(await storage.getItem("k")).toBeNull();
  });

  it("wraps localStorage get/set/remove", async () => {
    const values = new Map<string, string>();
    const fake = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
      removeItem: (key: string) => {
        values.delete(key);
      },
    };
    const adapter = createLocalStorageAdapter(fake);
    await adapter.setItem("a", "1");
    expect(values.get("a")).toBe("1");
    expect(await adapter.getItem("a")).toBe("1");
    await adapter.removeItem("a");
    expect(await adapter.getItem("a")).toBeNull();
  });

  it("wraps Capacitor Preferences get/set/remove", async () => {
    const values = new Map<string, string>();
    const preferences = {
      async get({ key }: { key: string }) {
        return { value: values.get(key) ?? null };
      },
      async set({ key, value }: { key: string; value: string }) {
        values.set(key, value);
      },
      async remove({ key }: { key: string }) {
        values.delete(key);
      },
    };
    const adapter = createPreferencesAdapter(preferences);
    await adapter.setItem("p", "2");
    expect(values.get("p")).toBe("2");
    expect(await adapter.getItem("p")).toBe("2");
    await adapter.removeItem("p");
    expect(await adapter.getItem("p")).toBeNull();
  });

  it("prefers native Preferences, then localStorage, then memory", async () => {
    const preferences = {
      async get() {
        return { value: "native" };
      },
      async set() {},
      async remove() {},
    };
    const local = {
      getItem: () => "local",
      setItem: () => {},
      removeItem: () => {},
    };
    const preferred = createAppStorage({ preferences, localStorage: local });
    expect(await preferred.getItem("x")).toBe("native");

    const fallbackLocal = createAppStorage({ preferences: undefined, localStorage: local });
    expect(await fallbackLocal.getItem("x")).toBe("local");

    const memory = createAppStorage({ preferences: undefined, localStorage: {} });
    await memory.setItem("m", "3");
    expect(await memory.getItem("m")).toBe("3");
  });
});
