import { describe, expect, it } from "vitest";
import { backoffDelay, classifyStatus, DEFAULT_BACKOFF } from "../outbox/retry";

describe("classifyStatus", () => {
  it("accepts 2xx", () => {
    expect(classifyStatus(200)).toBe("acked");
    expect(classifyStatus(204)).toBe("acked");
  });

  it("parks 409 as a conflict", () => {
    expect(classifyStatus(409)).toBe("conflict");
  });

  it("retries timeouts, rate limits and server errors", () => {
    for (const status of [408, 425, 429, 500, 502, 503, 504]) {
      expect(classifyStatus(status)).toBe("retry");
    }
  });

  it("treats other 4xx as permanent", () => {
    for (const status of [400, 401, 403, 404, 410, 422]) {
      expect(classifyStatus(status)).toBe("failed");
    }
  });

  it("treats unexpected statuses as permanent instead of looping", () => {
    expect(classifyStatus(301)).toBe("failed");
    expect(classifyStatus(101)).toBe("failed");
  });
});

describe("backoffDelay", () => {
  it("doubles per attempt and caps at maxMs", () => {
    const options = { ...DEFAULT_BACKOFF, baseMs: 100, maxMs: 500 };
    expect(backoffDelay(1, options)).toBe(100);
    expect(backoffDelay(2, options)).toBe(200);
    expect(backoffDelay(3, options)).toBe(400);
    expect(backoffDelay(4, options)).toBe(500);
    expect(backoffDelay(10, options)).toBe(500);
  });

  it("treats attempt zero as the first attempt", () => {
    const options = { ...DEFAULT_BACKOFF, baseMs: 100 };
    expect(backoffDelay(0, options)).toBe(100);
  });

  it("applies and clamps jitter", () => {
    const options = { ...DEFAULT_BACKOFF, baseMs: 100, maxMs: 250, jitter: (delay: number) => delay * 2 };
    expect(backoffDelay(1, options)).toBe(200);
    expect(backoffDelay(2, options)).toBe(250);
    expect(backoffDelay(2, { ...options, jitter: () => -50 })).toBe(0);
  });
});
