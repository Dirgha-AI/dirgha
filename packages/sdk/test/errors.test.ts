/**
 * Error-mapper unit tests for the SDK error model (`src/errors.ts`).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DirghaApiError,
  isAuthenticationError,
  isDirghaApiError,
  isRateLimited,
  networkError,
  toApiError,
} from "../src/index.ts";

function headersInit(entries: Record<string, string>): Headers {
  return new Headers(entries);
}

describe("toApiError", () => {
  it("reads the { error: { code, message, details } } wire shape", () => {
    const error = toApiError(
      422,
      { error: { code: "evidence_verification_failed", message: "Evidence bundle verification failed", details: { field: "bundle" } } },
      headersInit({ "x-request-id": "req_422" }),
    );
    assert.equal(error.status, 422);
    assert.equal(error.code, "evidence_verification_failed");
    assert.equal(error.message, "Evidence bundle verification failed");
    assert.deepEqual(error.details, { field: "bundle" });
    assert.equal(error.requestId, "req_422");
    assert.equal(error.retryAfter, null);
    assert.equal(error.name, "DirghaApiError");
  });

  it("round-trips through toJSON to the wire shape", () => {
    const error = toApiError(403, { error: { code: "forbidden", message: "Not a member of this workspace" } });
    assert.deepEqual(error.toJSON(), {
      error: { code: "forbidden", message: "Not a member of this workspace" },
    });
    // And without details there is no details key at all.
    assert.ok(!("details" in error.toJSON().error));
  });

  it("degrades unknown shapes to unknown_error without throwing", () => {
    for (const body of [null, 42, [1, 2], { error: "oops" }, { error: { code: 7, message: "x" } }]) {
      const error = toApiError(500, body);
      assert.equal(error.status, 500);
      assert.equal(error.code, "unknown_error");
      assert.match(error.message, /status 500/);
    }
  });

  it("quotes plain-text bodies verbatim (truncated)", () => {
    const long = "E".repeat(2500);
    const error = toApiError(502, long);
    assert.equal(error.code, "unknown_error");
    assert.equal(error.message.length, 1000);
  });

  it("copies Retry-After onto 429s", () => {
    const error = toApiError(429, { error: { code: "rate_limited", message: "Too many attempts" } }, headersInit({ "retry-after": "30" }));
    assert.equal(error.retryAfter, "30");
    assert.ok(isRateLimited(error));
    assert.ok(!isAuthenticationError(error));
  });
});

describe("predicates and networkError", () => {
  it("classifies authentication errors by status or code", () => {
    assert.ok(isAuthenticationError(toApiError(401, { error: { code: "unauthenticated", message: "x" } })));
    assert.ok(isAuthenticationError(new DirghaApiError(200, "unauthenticated", "x")));
    assert.ok(!isAuthenticationError(toApiError(404, { error: { code: "not_found", message: "x" } })));
    assert.ok(!isAuthenticationError(new Error("boom")));
    assert.ok(!isAuthenticationError(null));
    assert.ok(!isAuthenticationError(undefined));
  });

  it("maps anything non-API to network_error/0", () => {
    const error = networkError(new TypeError("fetch failed"));
    assert.ok(error instanceof DirghaApiError);
    assert.equal(error.status, 0);
    assert.equal(error.code, "network_error");
    assert.equal(error.message, "fetch failed");
    assert.ok(isDirghaApiError(error));
    assert.ok(!isDirghaApiError(new Error("fetch failed")));
    assert.ok(!isDirghaApiError(null));
  });
});
