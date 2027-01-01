import { describe, expect, it, vi } from "vitest";

import {
  PLANNING_ARTIFACTS_STORAGE_KEY,
  draftPlanningArtifact,
  loadPlanningArtifacts,
  parsePlanningArtifacts,
  savePlanningArtifacts,
} from "./planningArtifactStore";
import { createPlanningArtifact } from "./planningArtifacts";

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
    data,
  };
}

describe("planning artifact store", () => {
  it("round-trips artifacts through storage", () => {
    const storage = memoryStorage();
    const spec = createPlanningArtifact({
      id: "a-1",
      kind: "spec",
      title: "Refund flow",
      at: "2027-01-01T00:00:00Z",
    });
    savePlanningArtifacts(storage, [spec]);
    expect(loadPlanningArtifacts(storage)).toEqual([spec]);
    expect(storage.data.get(PLANNING_ARTIFACTS_STORAGE_KEY)).toContain("Refund flow");
  });

  it("drops malformed records and survives bad JSON or a throwing store", () => {
    const good = createPlanningArtifact({
      id: "a-1",
      kind: "ticket",
      title: "Add filters",
      at: "2027-01-01T00:00:00Z",
    });
    const raw = JSON.stringify([good, { id: "x", kind: "nonsense" }]);
    expect(parsePlanningArtifacts(raw)).toEqual([good]);
    expect(parsePlanningArtifacts("{not json")).toEqual([]);
    expect(parsePlanningArtifacts(null)).toEqual([]);

    const throwing = {
      getItem: vi.fn(() => {
        throw new Error("blocked");
      }),
      setItem: vi.fn(() => {
        throw new Error("quota");
      }),
      removeItem: vi.fn(),
    };
    expect(loadPlanningArtifacts(throwing)).toEqual([]);
    expect(() => savePlanningArtifacts(throwing, [good])).not.toThrow();
    expect(loadPlanningArtifacts(null)).toEqual([]);
  });

  it("drafts an artifact from a blank form with a minted id", () => {
    const drafted = draftPlanningArtifact({
      kind: "story",
      title: "Refund status",
      parentId: "a-1",
      now: "2027-01-01T10:30:00Z",
    });
    expect(drafted.id).toMatch(/^plan-/);
    expect(drafted.id).not.toContain(":");
    expect(drafted.parentId).toBe("a-1");
    expect(drafted.versions).toHaveLength(1);
  });
});
