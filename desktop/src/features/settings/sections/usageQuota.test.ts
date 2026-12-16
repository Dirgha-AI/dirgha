import { describe, expect, it } from "vitest";
import { formatQuotaCount, quotaRows } from "./usageQuota";

describe("formatQuotaCount", () => {
  it("formats finite numbers with grouping", () => {
    expect(formatQuotaCount(1200)).toBe("1,200");
    expect(formatQuotaCount(0)).toBe("0");
  });

  it("renders an explicit dash for missing values, never a fake zero", () => {
    expect(formatQuotaCount(Number.NaN)).toBe("—");
    expect(formatQuotaCount(Number.POSITIVE_INFINITY)).toBe("—");
  });
});

describe("quotaRows", () => {
  it("shows plan and counts exactly as reported", () => {
    const rows = quotaRows({ used: 3, limit: 50, remaining: 47, paid: false, plan: "community" });
    expect(rows.map((r) => [r.key, r.value])).toEqual([
      ["plan", "community"],
      ["used", "3"],
      ["limit", "50"],
      ["remaining", "47"],
    ]);
  });

  it("marks paid plans and dashes a missing plan", () => {
    const paid = quotaRows({ used: 0, limit: 50, remaining: 50, paid: true, plan: "team" });
    expect(paid[0]?.value).toBe("team · paid");
    const missing = quotaRows({
      used: Number.NaN,
      limit: Number.NaN,
      remaining: Number.NaN,
      paid: false,
      plan: null,
    });
    expect(missing.map((r) => r.value)).toEqual(["—", "—", "—", "—"]);
  });
});
