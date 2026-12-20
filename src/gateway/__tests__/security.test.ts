import { describe, expect, it } from "vitest";
import type * as http from "node:http";
import {
  authenticateGatewayToken,
  extractGatewayCredential,
  isHostAllowed,
  isOriginAllowed,
  isPrivateNetworkHost,
  parseHostAuthority,
  RequestRejectedError,
  resolveAndValidateUpstreamHost,
  timingSafeTokenEquals,
  validateRequestFraming,
  validateUpstreamBaseUrl,
} from "../security.js";
import { redactError, redactSecrets } from "../redaction.js";

function fakeReq(rawHeaders: string[]): http.IncomingMessage {
  return { rawHeaders } as unknown as http.IncomingMessage;
}

function expectRejected(rawHeaders: string[], code: string): void {
  try {
    validateRequestFraming(fakeReq(rawHeaders));
    throw new Error("expected framing validation to reject");
  } catch (error) {
    expect(error).toBeInstanceOf(RequestRejectedError);
    expect((error as RequestRejectedError).code).toBe(code);
  }
}

describe("gateway authentication primitives", () => {
  it("compares tokens in constant time and rejects empty/mismatched values", () => {
    expect(timingSafeTokenEquals("gateway-token", "gateway-token")).toBe(true);
    expect(timingSafeTokenEquals("gateway-token", "gateway-tokeN")).toBe(false);
    expect(timingSafeTokenEquals("short", "much-longer-token")).toBe(false);
    expect(timingSafeTokenEquals("", "")).toBe(false);
  });

  it("extracts Bearer or x-api-key credentials and rejects conflicts", () => {
    expect(extractGatewayCredential({ authorization: "Bearer abc123" })).toBe("abc123");
    expect(extractGatewayCredential({ "x-api-key": "abc123" })).toBe("abc123");
    expect(extractGatewayCredential({ authorization: "Basic abc123" })).toBeNull();
    expect(extractGatewayCredential({ authorization: "Bearer one", "x-api-key": "two" })).toBeNull();
    expect(extractGatewayCredential({})).toBeNull();
  });

  it("authenticates only matching credentials", () => {
    expect(authenticateGatewayToken({ authorization: "Bearer token-1" }, "token-1")).toBe(true);
    expect(authenticateGatewayToken({ "x-api-key": "token-1" }, "token-1")).toBe(true);
    expect(authenticateGatewayToken({ authorization: "Bearer token-2" }, "token-1")).toBe(false);
    expect(authenticateGatewayToken({}, "token-1")).toBe(false);
  });
});

describe("HTTP framing validation", () => {
  it("accepts ordinary requests with a single Content-Length", () => {
    expect(() => validateRequestFraming(fakeReq(["Host", "127.0.0.1", "Content-Length", "12"]))).not.toThrow();
  });

  it("rejects duplicate and conflicting Content-Length headers", () => {
    expectRejected(["Content-Length", "4", "Content-Length", "4"], "InvalidContentLength");
    expectRejected(["Content-Length", "4", "Content-Length", "5"], "InvalidContentLength");
    expectRejected(["Content-Length", "4, 4"], "InvalidContentLength");
  });

  it("rejects Content-Length combined with Transfer-Encoding", () => {
    expectRejected(["Content-Length", "4", "Transfer-Encoding", "chunked"], "SmugglingAttempt");
  });

  it("rejects non-chunked or duplicate Transfer-Encoding", () => {
    expectRejected(["Transfer-Encoding", "gzip"], "InvalidTransferEncoding");
    expectRejected(["Transfer-Encoding", "chunked", "Transfer-Encoding", "chunked"], "InvalidTransferEncoding");
  });

  it("rejects CRLF and NUL characters in header values", () => {
    expectRejected(["Host", "127.0.0.1", "X-Test", "a\r\nX-Injected: 1"], "HeaderInjection");
    expectRejected(["Host", "127.0.0.1", "X-Test", "a\0b"], "HeaderInjection");
  });

  it("rejects duplicate security-sensitive headers", () => {
    expectRejected(["Host", "a", "Host", "b"], "DuplicateHeader");
    expectRejected(["Authorization", "Bearer a", "Authorization", "Bearer b"], "DuplicateHeader");
    expectRejected(["X-Api-Key", "a", "X-Api-Key", "b"], "DuplicateHeader");
    expectRejected(["Origin", "https://a.example", "Origin", "https://b.example"], "DuplicateHeader");
  });

  it("rejects oversized Content-Length before buffering", () => {
    expectRejected(["Content-Length", String(10 * 1024 * 1024 + 1)], "PayloadTooLarge");
  });
});

describe("Host and Origin policy", () => {
  it("rejects untrusted Host headers and accepts allowlisted authorities", () => {
    const allowed = [parseHostAuthority("gateway.example")!];
    expect(isHostAllowed("gateway.example", "127.0.0.1", allowed)).toBe(true);
    expect(isHostAllowed("attacker.example", "127.0.0.1", allowed)).toBe(false);
    expect(isHostAllowed("gateway.example:8080", "127.0.0.1", allowed)).toBe(true);
    expect(isHostAllowed("gateway.example/path", "127.0.0.1", allowed)).toBe(false);
    expect(isHostAllowed(undefined, "127.0.0.1", allowed)).toBe(false);
  });

  it("allows local and embedded desktop Origins only, plus explicit allowlist", () => {
    expect(isOriginAllowed("http://localhost:3000")).toBe(true);
    expect(isOriginAllowed("http://127.0.0.1:8080")).toBe(true);
    expect(isOriginAllowed("tauri://localhost")).toBe(true);
    expect(isOriginAllowed("http://localhost.evil.example")).toBe(false);
    expect(isOriginAllowed("null")).toBe(false);
    expect(isOriginAllowed("https://trusted.example")).toBe(false);
    expect(isOriginAllowed("https://trusted.example", ["https://trusted.example"])).toBe(true);
    expect(isOriginAllowed(undefined)).toBe(true);
  });
});

describe("upstream SSRF validation", () => {
  it("requires https except for loopback test upstreams", () => {
    expect(validateUpstreamBaseUrl("https://api.example.com").protocol).toBe("https:");
    expect(validateUpstreamBaseUrl("http://127.0.0.1:4321").protocol).toBe("http:");
    expect(validateUpstreamBaseUrl("http://localhost:4321").protocol).toBe("http:");
    expect(() => validateUpstreamBaseUrl("http://api.example.com")).toThrow(/https/);
    expect(() => validateUpstreamBaseUrl("ftp://api.example.com")).toThrow(/https/);
  });

  it("rejects embedded credentials, queries, fragments, and private addresses", () => {
    expect(() => validateUpstreamBaseUrl("https://user:pass@api.example.com")).toThrow(/credentials/);
    expect(() => validateUpstreamBaseUrl("https://api.example.com?x=1")).toThrow(/query/);
    expect(() => validateUpstreamBaseUrl("https://api.example.com#x")).toThrow(/fragment/);
    expect(() => validateUpstreamBaseUrl("https://10.0.0.5")).toThrow(/private/);
    expect(() => validateUpstreamBaseUrl("https://192.168.1.5")).toThrow(/private/);
    expect(() => validateUpstreamBaseUrl("https://169.254.169.254")).toThrow(/private/);
    expect(() => validateUpstreamBaseUrl("https://[fd00::1]")).toThrow(/private/);
    expect(() => validateUpstreamBaseUrl("https://[::ffff:10.0.0.1]")).toThrow(/private/);
    expect(() => validateUpstreamBaseUrl("https://internal-service")).toThrow(/private/);
    expect(() => validateUpstreamBaseUrl("https://10.0.0.5", { allowPrivateNetwork: true })).not.toThrow();
  });

  it("classifies private and reserved addresses", () => {
    expect(isPrivateNetworkHost("127.0.0.1")).toBe(true);
    expect(isPrivateNetworkHost("172.31.1.1")).toBe(true);
    expect(isPrivateNetworkHost("100.64.0.1")).toBe(true);
    expect(isPrivateNetworkHost("8.8.8.8")).toBe(false);
    expect(isPrivateNetworkHost("api.example.com")).toBe(false);
    expect(isPrivateNetworkHost("metadata")).toBe(true);
  });

  it("rejects hostnames that resolve to private addresses and returns public addresses", async () => {
    const url = new URL("https://api.example.com");
    await expect(
      resolveAndValidateUpstreamHost(url, {}, async () => [{ address: "10.0.0.7", family: 4 }]),
    ).rejects.toThrow(/private/);
    await expect(
      resolveAndValidateUpstreamHost(url, {}, async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
      ]),
    ).resolves.toHaveLength(2);
    await expect(
      resolveAndValidateUpstreamHost(url, {}, async () => []),
    ).rejects.toThrow(/no addresses/);
  });
});

describe("secret redaction", () => {
  it("redacts bearer tokens, API keys, header assignments, and known secrets", () => {
    const input = [
      "Authorization: Bearer abc123456789",
      "x-api-key: provider-key-value",
      "key sk-ant-1234567890abcdef",
      "known custom-provider-secret-42",
    ].join(" | ");
    const output = redactSecrets(input, ["custom-provider-secret-42"]);
    expect(output).not.toContain("abc123456789");
    expect(output).not.toContain("provider-key-value");
    expect(output).not.toContain("sk-ant-1234567890abcdef");
    expect(output).not.toContain("custom-provider-secret-42");
    expect(output).toContain("[REDACTED]");
  });

  it("redacts error objects without losing the message shape", () => {
    const output = redactError(new Error("upstream failed with Authorization: Bearer top-secret-token"), []);
    expect(output).toContain("Error:");
    expect(output).not.toContain("top-secret-token");
  });
});
