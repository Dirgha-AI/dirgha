import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadSessionPins,
  nextFreeSlot,
  pinSession,
  resolveQuickSlot,
  unpinSession,
} from "../session-pins.js";

describe("session pins and quick slots", () => {
  it("pins into free quick slots, takes over a slot, and unpins", async () => {
    const dir = mkdtempSync(join(tmpdir(), "session-pins-"));
    const path = join(dir, "pins.json");
    try {
      expect(await loadSessionPins(path)).toEqual([]);

      let pins = await pinSession("sess-a", {
        path,
        now: new Date("2027-01-01T00:00:00Z"),
      });
      expect(pins).toEqual([
        { sessionId: "sess-a", slot: 1, pinnedAt: "2027-01-01T00:00:00.000Z" },
      ]);

      pins = await pinSession("sess-b", { path });
      expect(pins.find((p) => p.sessionId === "sess-b")?.slot).toBe(2);

      // Re-pinning keeps the slot it already holds.
      pins = await pinSession("sess-a", { path });
      expect(pins.find((p) => p.sessionId === "sess-a")?.slot).toBe(1);

      // An explicit slot is taken over from whoever held it.
      pins = await pinSession("sess-c", { path, slot: 1 });
      expect(pins.find((p) => p.sessionId === "sess-c")?.slot).toBe(1);
      expect(pins.find((p) => p.sessionId === "sess-a")?.slot).toBeNull();
      expect(resolveQuickSlot(pins, 1)).toBe("sess-c");
      expect(resolveQuickSlot(pins, 2)).toBe("sess-b");
      expect(resolveQuickSlot(pins, 9)).toBeNull();
      expect(nextFreeSlot(pins)).toBe(3);

      expect(await unpinSession("sess-b", path)).toBe(true);
      expect(await unpinSession("sess-b", path)).toBe(false);
      expect((await loadSessionPins(path)).map((p) => p.sessionId)).toEqual([
        "sess-a",
        "sess-c",
      ]);

      await expect(pinSession("sess-d", { path, slot: 0 })).rejects.toThrow(
        /between 1 and 9/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
