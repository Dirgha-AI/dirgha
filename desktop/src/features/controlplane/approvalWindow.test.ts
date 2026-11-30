import { describe, expect, it } from "vitest";

import {
  formatRemaining,
  liveStatus,
  remainingSeconds,
  serverOffset,
  windowProgress,
} from "./approvalWindow";

const requestedAt = "2026-11-30T07:00:00.000Z";
const expiresAt = "2026-11-30T07:00:45.000Z";

const pending = { status: "pending" as const, expiresAt };

describe("approvalWindow", () => {
  it("measures the window against the server clock, not the local one", () => {
    // The local clock believes it is 10s ahead of the server.
    const localNow = Date.parse("2026-11-30T07:00:10.000Z");
    const offset = serverOffset("2026-11-30T07:00:00.000Z", localNow);
    expect(offset).toBe(-10_000);
    // Server thinks 0s elapsed, so the full 45s remain.
    expect(remainingSeconds(pending, localNow, offset)).toBe(45);
  });

  it("counts down to zero and then calls the row expired", () => {
    const offset = serverOffset("2026-11-30T07:00:00.000Z", Date.parse("2026-11-30T07:00:00.000Z"));
    const at30 = Date.parse("2026-11-30T07:00:30.000Z");
    expect(remainingSeconds(pending, at30, offset)).toBe(15);
    expect(liveStatus(pending, at30, offset)).toBe("pending");
    const at46 = Date.parse("2026-11-30T07:00:46.000Z");
    expect(remainingSeconds(pending, at46, offset)).toBe(0);
    expect(liveStatus(pending, at46, offset)).toBe("expired");
  });

  it("never resurrects a decided row", () => {
    expect(liveStatus({ status: "approved", expiresAt }, Date.now(), 0)).toBe("approved");
  });

  it("formats seconds and the remaining fraction", () => {
    expect(formatRemaining(45)).toBe("45s");
    expect(formatRemaining(-3)).toBe("0s");
    expect(windowProgress(45, 45)).toBe(1);
    expect(windowProgress(45, 0)).toBe(0);
    expect(windowProgress(0, 10)).toBe(0);
  });
});
