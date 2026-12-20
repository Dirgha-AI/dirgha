import { describe, expect, it } from "vitest";

import {
  checkPreviewOrigin,
  isLoopbackHost,
  normalizePreviewUrl,
} from "./previewOrigin";

describe("normalizePreviewUrl", () => {
  it("keeps a scheme and adds http to a bare host", () => {
    expect(normalizePreviewUrl("  localhost:3000 ")).toBe(
      "http://localhost:3000",
    );
    expect(normalizePreviewUrl("https://example.test/page")).toBe(
      "https://example.test/page",
    );
    expect(normalizePreviewUrl("   ")).toBe("");
  });
});

describe("isLoopbackHost", () => {
  it("accepts localhost, subdomains and both literal addresses", () => {
    for (const host of [
      "localhost",
      "app.localhost",
      "127.0.0.1",
      "[::1]",
      "::1",
      "LOCALHOST",
    ]) {
      expect(isLoopbackHost(host)).toBe(true);
    }
    expect(isLoopbackHost("example.com")).toBe(false);
    expect(isLoopbackHost("localhost.example.com")).toBe(false);
    expect(isLoopbackHost("10.0.0.5")).toBe(false);
  });
});

describe("checkPreviewOrigin", () => {
  it("allows loopback origins on any port", () => {
    expect(checkPreviewOrigin("http://localhost:3000/")).toEqual({
      allowed: true,
      url: "http://localhost:3000/",
      origin: "http://localhost:3000",
    });
    expect(checkPreviewOrigin("http://127.0.0.1:4100")).toMatchObject({
      allowed: true,
      origin: "http://127.0.0.1:4100",
    });
    expect(checkPreviewOrigin("http://[::1]:8080/")).toMatchObject({
      allowed: true,
      origin: "http://[::1]:8080",
    });
  });

  it("blocks a public origin by default with an honest message", () => {
    const check = checkPreviewOrigin("https://example.com/page");
    expect(check.allowed).toBe(false);
    if (check.allowed) throw new Error("expected a refusal");
    expect(check.reason).toBe("origin-not-allowed");
    expect(check.origin).toBe("https://example.com");
    expect(check.message).toContain("Blocked https://example.com");
    expect(check.message).toContain("localhost");
  });

  it("allows an allowlisted origin or host", () => {
    expect(
      checkPreviewOrigin("https://staging.example.test/", [
        "https://staging.example.test",
      ]),
    ).toMatchObject({ allowed: true });
    expect(
      checkPreviewOrigin("https://staging.example.test:8443/", [
        "staging.example.test",
      ]),
    ).toMatchObject({ allowed: true });
    expect(
      checkPreviewOrigin("https://other.example.test/", [
        "staging.example.test",
      ]),
    ).toMatchObject({ allowed: false, reason: "origin-not-allowed" });
  });

  it("refuses non-http schemes and malformed input", () => {
    expect(checkPreviewOrigin("javascript:alert(1)")).toMatchObject({
      allowed: false,
      reason: "unsupported-scheme",
    });
    expect(checkPreviewOrigin("file:///etc/passwd")).toMatchObject({
      allowed: false,
      reason: "unsupported-scheme",
    });
    expect(checkPreviewOrigin("data:text/html,hi")).toMatchObject({
      allowed: false,
      reason: "unsupported-scheme",
    });
    expect(checkPreviewOrigin("")).toMatchObject({
      allowed: false,
      reason: "empty",
    });
    expect(checkPreviewOrigin("http://")).toMatchObject({
      allowed: false,
      reason: "invalid-url",
    });
  });
});
