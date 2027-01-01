import { describe, expect, it } from "vitest";

import {
  UPDATE_AUTO_CHECK_INTERVAL_MS,
  UPDATE_AUTO_CHECK_KEY,
  markUpdateAutoChecked,
  parseUpdateAutoCheck,
  readUpdateAutoCheck,
  setUpdateAutoCheck,
  shouldAutoCheck,
  type UpdateAutoCheckStorage,
} from "./updateAutoCheck";

function memoryStorage(initial: Record<string, string> = {}): UpdateAutoCheckStorage & {
  data: Record<string, string>;
} {
  const data = { ...initial };
  return {
    data,
    getItem: (key: string) => (key in data ? (data[key] ?? null) : null),
    setItem: (key: string, value: string) => {
      data[key] = value;
    },
  };
}

const NOW = new Date("2027-01-01T09:00:00.000Z");

describe("update auto-check consent", () => {
  it("reads as off when nothing was stored", () => {
    const record = readUpdateAutoCheck(memoryStorage());
    expect(record.enabled).toBe(false);
    expect(record.lastCheckedAt).toBeNull();
    expect(shouldAutoCheck(record, NOW)).toBe(false);
  });

  it("treats a corrupt or foreign record as off", () => {
    expect(parseUpdateAutoCheck("not json")).toBeNull();
    expect(parseUpdateAutoCheck(JSON.stringify({ recordVersion: 2, enabled: true }))).toBeNull();
    expect(parseUpdateAutoCheck(JSON.stringify({ recordVersion: 1, enabled: "yes" }))).toBeNull();
    const record = readUpdateAutoCheck(memoryStorage({ [UPDATE_AUTO_CHECK_KEY]: "{oops" }));
    expect(record.enabled).toBe(false);
  });

  it("stores the user's opt-in and keeps it across reads", () => {
    const storage = memoryStorage();
    setUpdateAutoCheck(storage, true, NOW);
    const record = readUpdateAutoCheck(storage);
    expect(record.enabled).toBe(true);
    expect(record.decidedAt).toBe(NOW.toISOString());
    expect(shouldAutoCheck(record, NOW)).toBe(true);
  });

  it("turns the schedule off again when the user unticks it", () => {
    const storage = memoryStorage();
    setUpdateAutoCheck(storage, true, NOW);
    setUpdateAutoCheck(storage, false, NOW);
    expect(shouldAutoCheck(readUpdateAutoCheck(storage), NOW)).toBe(false);
  });

  it("checks once per interval after a completed automatic check", () => {
    const storage = memoryStorage();
    const record = setUpdateAutoCheck(storage, true, NOW);
    const checked = markUpdateAutoChecked(storage, record, NOW);
    expect(checked.lastCheckedAt).toBe(NOW.toISOString());
    expect(checked.enabled).toBe(true);
    expect(shouldAutoCheck(checked, new Date(NOW.getTime() + 60_000))).toBe(false);
    expect(
      shouldAutoCheck(checked, new Date(NOW.getTime() + UPDATE_AUTO_CHECK_INTERVAL_MS)),
    ).toBe(true);
  });

  it("treats an unreadable last-check timestamp as due", () => {
    const storage = memoryStorage();
    const record = { ...setUpdateAutoCheck(storage, true, NOW), lastCheckedAt: "yesterday" };
    expect(shouldAutoCheck(record, NOW)).toBe(true);
  });
});
