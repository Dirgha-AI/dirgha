import { describe, expect, it, vi } from "vitest";

import {
  rollbackOfferAfterFailure,
  rollbackUpdate,
} from "./updateRollback";

describe("update rollback", () => {
  it("offers rollback to the previous version after a failed update, honestly", () => {
    const offer = rollbackOfferAfterFailure(
      { previousVersion: "1.2.3", attemptedVersion: "1.3.0" },
      new Error("signature mismatch"),
    );
    expect(offer.available).toBe(true);
    if (!offer.available) return;
    expect(offer.previousVersion).toBe("1.2.3");
    expect(offer.attemptedVersion).toBe("1.3.0");
    expect(offer.message).toContain("The update to 1.3.0 failed");
    expect(offer.message).toContain("signature mismatch");
    expect(offer.message).toContain("roll back to 1.2.3");
    // The offer must not pretend the rollback already happened.
    expect(offer.message).not.toMatch(/rolled back|restored/i);
  });

  it("rolls back only when the restore step resolves, and reports success then", async () => {
    const offer = rollbackOfferAfterFailure({
      previousVersion: "1.2.3",
      attemptedVersion: "1.3.0",
    });
    const restore = vi.fn(async () => undefined);
    const outcome = await rollbackUpdate(offer, restore);
    expect(restore).toHaveBeenCalledTimes(1);
    expect(restore).toHaveBeenCalledWith({
      previousVersion: "1.2.3",
      attemptedVersion: "1.3.0",
    });
    expect(outcome).toEqual({
      kind: "rolled-back",
      previousVersion: "1.2.3",
      attemptedVersion: "1.3.0",
      message: "Rolled back to 1.2.3.",
    });
  });

  it("keeps an honest failure state when the restore step rejects", async () => {
    const offer = rollbackOfferAfterFailure(
      { previousVersion: "1.2.3", attemptedVersion: "1.3.0" },
      "network unreachable",
    );
    const outcome = await rollbackUpdate(offer, async () => {
      throw new Error("previous package not found");
    });
    expect(outcome.kind).toBe("rollback-failed");
    if (outcome.kind !== "rollback-failed") return;
    expect(outcome.previousVersion).toBe("1.2.3");
    expect(outcome.message).toContain("Rollback to 1.2.3 did not complete");
    expect(outcome.message).toContain("previous package not found");
    expect(outcome.message).not.toMatch(/rolled back/i);
  });

  it("does not offer rollback when the previous version is unknown or not older", async () => {
    const unknown = rollbackOfferAfterFailure(
      { previousVersion: "dev-build", attemptedVersion: "1.3.0" },
      new Error("boom"),
    );
    expect(unknown.available).toBe(false);
    if (!unknown.available) {
      expect(unknown.previousVersion).toBeNull();
      expect(unknown.message).toContain("rollback is unavailable");
    }
    const restore = vi.fn(async () => undefined);
    const outcome = await rollbackUpdate(unknown, restore);
    expect(outcome.kind).toBe("unavailable");
    expect(restore).not.toHaveBeenCalled();

    const sameVersion = rollbackOfferAfterFailure({
      previousVersion: "1.3.0",
      attemptedVersion: "1.3.0",
    });
    expect(sameVersion.available).toBe(false);
    if (!sameVersion.available) {
      expect(sameVersion.message).toContain("no earlier version");
    }

    const invalidAttempt = rollbackOfferAfterFailure({
      previousVersion: "1.2.3",
      attemptedVersion: "garbage",
    });
    expect(invalidAttempt.available).toBe(false);
  });
});
