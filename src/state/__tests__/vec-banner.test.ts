import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadVecExtension } from "../vec.js";

const DatabaseCtor = createRequire(import.meta.url)("better-sqlite3") as new (
  path: string,
) => import("better-sqlite3").Database;

describe("sqlite-vec banner", () => {
  afterEach(() => vi.restoreAllMocks());

  it("prints the loaded banner only when stderr is a TTY", () => {
    const db = new DatabaseCtor(":memory:");
    const writes: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    });
    const original = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
    try {
      Object.defineProperty(process.stderr, "isTTY", { value: false, configurable: true });
      loadVecExtension(db);
      expect(writes.join("")).not.toContain("sqlite-vec");

      Object.defineProperty(process.stderr, "isTTY", { value: true, configurable: true });
      loadVecExtension(db);
      expect(writes.join("")).toContain("sqlite-vec");
    } finally {
      if (original) Object.defineProperty(process.stderr, "isTTY", original);
      else delete (process.stderr as { isTTY?: boolean }).isTTY;
      spy.mockRestore();
      db.close();
    }
  });
});
