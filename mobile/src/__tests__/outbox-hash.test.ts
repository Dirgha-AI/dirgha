import { describe, expect, it } from "vitest";
import { canonicalJson, createIdempotencyKey, fnv1a64, requestFingerprint } from "../outbox/hash";

describe("canonicalJson", () => {
  it("sorts object keys recursively", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
  });

  it("preserves array order", () => {
    expect(canonicalJson([3, 1, 2])).toBe("[3,1,2]");
  });

  it("follows JSON semantics for undefined and non-finite numbers", () => {
    expect(canonicalJson({ a: undefined, b: Number.NaN, c: [undefined, 1] })).toBe(
      '{"b":null,"c":[null,1]}',
    );
  });

  it("uses toJSON when present", () => {
    expect(canonicalJson({ at: new Date("2026-01-02T03:04:05.000Z") })).toBe(
      '{"at":"2026-01-02T03:04:05.000Z"}',
    );
  });

  it("rejects circular structures", () => {
    const value: Record<string, unknown> = {};
    value.self = value;
    expect(() => canonicalJson(value)).toThrow(/circular/i);
  });
});

describe("fnv1a64", () => {
  it("is deterministic and sixteen hex characters", () => {
    expect(fnv1a64("hello")).toMatch(/^[0-9a-f]{16}$/);
    expect(fnv1a64("hello")).toBe(fnv1a64("hello"));
  });

  it("differs for different inputs", () => {
    expect(fnv1a64("a")).not.toBe(fnv1a64("b"));
  });
});

describe("requestFingerprint", () => {
  it("ignores body key order and method casing", () => {
    const first = requestFingerprint({ method: "POST", url: "/runs", body: { a: 1, b: 2 } });
    const second = requestFingerprint({ method: "post", url: "/runs", body: { b: 2, a: 1 } });
    expect(second).toBe(first);
  });

  it("changes with method, url, body or base version", () => {
    const base = requestFingerprint({ method: "POST", url: "/runs", body: { a: 1 } });
    expect(requestFingerprint({ method: "PUT", url: "/runs", body: { a: 1 } })).not.toBe(base);
    expect(requestFingerprint({ method: "POST", url: "/other", body: { a: 1 } })).not.toBe(base);
    expect(requestFingerprint({ method: "POST", url: "/runs", body: { a: 2 } })).not.toBe(base);
    expect(
      requestFingerprint({ method: "POST", url: "/runs", body: { a: 1 }, baseVersion: 2 }),
    ).not.toBe(base);
  });
});

describe("createIdempotencyKey", () => {
  it("produces distinct non-empty keys", () => {
    const keys = new Set(Array.from({ length: 50 }, () => createIdempotencyKey()));
    expect(keys.size).toBe(50);
    for (const key of keys) expect(key.length).toBeGreaterThan(8);
  });
});
