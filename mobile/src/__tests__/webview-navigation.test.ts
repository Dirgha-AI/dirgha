import { describe, expect, it } from "vitest";
import { evaluateNavigation, validateNavigationPolicy } from "../security/webview-navigation";

const policy = { allowedOrigins: ["https://dirgha.ai"] };

describe("WebView navigation allowlist", () => {
  it("allows HTTPS URLs on allowlisted origins", () => {
    expect(evaluateNavigation("https://dirgha.ai/app/approvals/1", policy)).toMatchObject({
      allowed: true,
      origin: "https://dirgha.ai",
    });
  });

  it("rejects cleartext, dangerous schemes and embedded credentials", () => {
    const http = evaluateNavigation("http://dirgha.ai/app", policy);
    expect(http).toMatchObject({ allowed: false, reason: "cleartext" });
    const js = evaluateNavigation("javascript:alert(1)", policy);
    expect(js).toMatchObject({ allowed: false, reason: "scheme" });
    const data = evaluateNavigation("data:text/html,hello", policy);
    expect(data).toMatchObject({ allowed: false, reason: "scheme" });
    const creds = evaluateNavigation("https://user:pass@dirgha.ai/app", policy);
    expect(creds).toMatchObject({ allowed: false, reason: "credentials" });
  });

  it("rejects other origins and lookalike subdomains unless subdomains are enabled", () => {
    expect(evaluateNavigation("https://evil.example/app", policy)).toMatchObject({
      allowed: false,
      reason: "origin-not-allowlisted",
    });
    expect(evaluateNavigation("https://dirgha.ai.evil.example/app", policy)).toMatchObject({
      allowed: false,
      reason: "origin-not-allowlisted",
    });
    expect(evaluateNavigation("https://app.dirgha.ai/app", policy)).toMatchObject({
      allowed: false,
      reason: "origin-not-allowlisted",
    });
    expect(
      evaluateNavigation("https://app.dirgha.ai/app", { ...policy, allowSubdomains: true }),
    ).toMatchObject({ allowed: true });
  });

  it("rejects malformed URLs", () => {
    expect(evaluateNavigation("not a url", policy)).toMatchObject({
      allowed: false,
      reason: "invalid-url",
    });
  });

  it("validates policy entries strictly", () => {
    expect(validateNavigationPolicy(policy).valid).toBe(true);
    expect(validateNavigationPolicy({ allowedOrigins: [] }).valid).toBe(false);
    expect(validateNavigationPolicy({ allowedOrigins: ["https://*.dirgha.ai"] }).valid).toBe(false);
    expect(validateNavigationPolicy({ allowedOrigins: ["http://dirgha.ai"] }).valid).toBe(false);
    expect(validateNavigationPolicy({ allowedOrigins: ["https://dirgha.ai/app"] }).valid).toBe(false);
    expect(
      validateNavigationPolicy({ allowedOrigins: ["https://dirgha.ai", "https://dirgha.ai"] }).valid,
    ).toBe(false);
  });
});
