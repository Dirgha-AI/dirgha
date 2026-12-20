import { describe, expect, it } from "vitest";

import { nextCronOccurrence, parseCron } from "./cron";

describe("parseCron", () => {
  it.each([
    "* * * * *",
    "0 9 * * 1-5",
    "15,45 8-18/2 * * *",
    "0 0 1 1 *",
    "30 6 * * 0",
  ])("accepts %s", (expression) => {
    expect(parseCron(expression)).toMatchObject({ ok: true });
  });

  it("refuses the wrong field count", () => {
    const result = parseCron("0 9 * *");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toBe(
        "Cron needs exactly 5 fields (minute hour day-of-month month day-of-week); got 4.",
      );
    }
  });

  it.each([
    ["60 * * * *", /Cron minute must be between 0 and 59/],
    ["0 24 * * *", /Cron hour must be between 0 and 23/],
    ["0 0 0 * *", /Cron day-of-month must be between 1 and 31/],
    ["0 0 * 13 *", /Cron month must be between 1 and 12/],
    ["0 0 * * 7", /Cron day-of-week must be between 0 and 6/],
    ["*/0 * * * *", /step "0" must be a positive whole number/],
    ["5/2 * * * *", /step needs "\*" or a range/],
    ["10-5 * * * *", /starts after it ends/],
    ["MON * * * *", /is not a number, "\*" or a range/],
    ["1,,2 * * * *", /empty list item/],
  ])("refuses %s", (expression, expected) => {
    const result = parseCron(expression);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(expected);
  });

  it("treats day-of-week 6 as Saturday", () => {
    // 2026-12-26 is a Saturday.
    expect(nextCronOccurrence("0 12 * * 6", new Date("2026-12-20T00:00:00Z"))?.toISOString()).toBe(
      "2026-12-26T12:00:00.000Z",
    );
  });
});

describe("nextCronOccurrence", () => {
  it("finds the next quarter hour in UTC", () => {
    expect(
      nextCronOccurrence("*/15 * * * *", new Date("2026-12-20T04:07:00Z"))?.toISOString(),
    ).toBe("2026-12-20T04:15:00.000Z");
  });

  it("moves to the next minute when the current one already matches", () => {
    expect(
      nextCronOccurrence("0 0 * * *", new Date("2026-12-20T00:00:30Z"))?.toISOString(),
    ).toBe("2026-12-21T00:00:00.000Z");
  });

  it("uses Vixie OR semantics when both day fields are restricted", () => {
    // 2026-12-20 is a Sunday; the 13th of the month or any Friday, whichever
    // comes first after the 20th.
    expect(
      nextCronOccurrence("0 0 13 * 5", new Date("2026-12-20T12:00:00Z"))?.toISOString(),
    ).toBe("2026-12-25T00:00:00.000Z");
  });

  it("returns null for an expression that cannot match", () => {
    expect(nextCronOccurrence("0 0 31 2 *", new Date("2026-12-20T00:00:00Z"))).toBeNull();
  });

  it("returns null rather than trusting a malformed expression", () => {
    expect(nextCronOccurrence("not a cron", new Date("2026-12-20T00:00:00Z"))).toBeNull();
  });
});
