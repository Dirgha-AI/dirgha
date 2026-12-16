/**
 * Client tests: URL/header construction, session vs bearer credentials,
 * error mapping, and that the generated surface is the real committed one.
 *
 * No server, no network: the client is built with a mock fetch that records
 * the outgoing `Request` (method, url, headers, body) and answers a canned
 * response. The `generated.ts` checks read the committed file — the types
 * compile under `npm run typecheck`; these assertions pin the critical
 * paths so a drifted regeneration cannot silently drop them.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DirghaClient, DirghaApiError, isDirghaApiError, type DirghaApiPaths } from "../src/index.ts";

type FetchImpl = (request: Request) => Promise<Response>;

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

function mockFetch(captured: { request: Request | null }, responder: (request: Request) => Response): FetchImpl {
  return async (request: Request) => {
    captured.request = request;
    return responder(request);
  };
}

describe("generated surface", () => {
  it("contains the critical control-plane paths", () => {
    const source = readFileSync(new URL("../src/generated.ts", import.meta.url), "utf8");
    assert.match(source, /GENERATED — do not edit by hand/);
    assert.match(source, /export interface paths/);
    for (const path of [
      '"/api/v1/health"',
      '"/api/v1/desktop/evidence/ingest"',
      '"/api/v1/desktop/evidence"',
      '"/api/v1/traces/export"',
      '"/api/v1/openapi.json"',
    ]) {
      assert.ok(source.includes(path), `generated.ts must describe ${path}`);
    }
  });

  it("types real endpoint keys (compile-time + runtime)", () => {
    // This assignment only compiles if the generated `paths` contains the keys.
    const keys: Array<keyof DirghaApiPaths> = ["/api/v1/health", "/api/v1/traces/export", "/api/v1/openapi.json"];
    assert.deepEqual([...keys], ["/api/v1/health", "/api/v1/traces/export", "/api/v1/openapi.json"]);
  });
});

describe("bearer credentials", () => {
  it("sends Authorization and builds the ingest URL/body", async () => {
    const captured = { request: null as Request | null };
    const client = new DirghaClient({
      baseUrl: "http://127.0.0.1:4100/",
      auth: { token: "drg_test" },
      fetch: mockFetch(captured, () =>
        jsonResponse(201, { item: { id: "dev_1", workspaceId: "ws_1", threadId: "thr_1", kind: "checkpoint", payload: {}, createdAt: "2026-12-16T00:00:00Z" } }),
      ),
    });

    const result = await client.ingestDesktopEvidence({
      workspaceId: "ws_1",
      threadId: "thr_1",
      kind: "checkpoint",
      payload: { step: "init" },
    });
    assert.equal(result.item.id, "dev_1");

    const request = captured.request;
    assert.ok(request, "fetch must be called");
    assert.equal(request.url, "http://127.0.0.1:4100/api/v1/desktop/evidence/ingest");
    assert.equal(request.method, "POST");
    assert.equal(request.headers.get("authorization"), "Bearer drg_test");
    assert.equal(request.headers.get("cookie"), null);
    assert.equal(request.headers.get("x-dirgha-csrf"), null);
    const body = JSON.parse(await request.text()) as Record<string, unknown>;
    assert.equal(body.workspaceId, "ws_1");
    assert.equal(body.kind, "checkpoint");
    assert.deepEqual(body.payload, { step: "init" });
  });

  it("encodes the audit-export query string", async () => {
    const captured = { request: null as Request | null };
    const client = new DirghaClient({
      baseUrl: "http://127.0.0.1:4100",
      auth: { token: "drg_tok" },
      fetch: mockFetch(captured, () =>
        jsonResponse(200, { schema: "dirgha.audit-export.v1", workspaceId: "ws_9", bundleDigest: "abc", signatureStatus: "unsigned-digest-only", generatedAt: "2026-12-16T00:00:00Z", filter: { from: null, to: null, source: null, limit: 50 }, counts: { traces: 0, valid: 0, invalid: 0, entries: 0 }, truncated: false, traces: [] }),
      ),
    });

    const bundle = await client.exportAuditBundle({ workspaceId: "ws_9", limit: 50 });
    assert.equal(bundle.bundleDigest, "abc");

    const url = new URL((captured.request as Request).url);
    assert.equal(url.pathname, "/api/v1/traces/export");
    assert.equal(url.searchParams.get("workspaceId"), "ws_9");
    assert.equal(url.searchParams.get("format"), "json");
    assert.equal(url.searchParams.get("limit"), "50");
    assert.equal(url.searchParams.get("from"), null);
  });
});

describe("session cookie + CSRF", () => {
  it("sends dirgha_session + dirgha_csrf cookies and the x-dirgha-csrf header on writes only", async () => {
    const captured: Array<Request> = [];
    const client = new DirghaClient({
      baseUrl: "http://127.0.0.1:4100",
      auth: { sessionCookie: "ses_abc", csrfToken: "csrf_xyz" },
      fetch: async (request: Request) => {
        captured.push(request);
        if (request.method === "POST") {
          return jsonResponse(201, { item: { id: "dev_2", workspaceId: "ws_1", threadId: "t", kind: "browser-proof", payload: {}, createdAt: "2026-12-16T00:00:00Z" } });
        }
        return jsonResponse(200, { items: [] });
      },
    });

    await client.ingestDesktopEvidence({ workspaceId: "ws_1", threadId: "t", kind: "browser-proof", payload: {} });
    const write = captured[0] as Request;
    assert.equal(write.headers.get("cookie"), "dirgha_session=ses_abc; dirgha_csrf=csrf_xyz");
    assert.equal(write.headers.get("x-dirgha-csrf"), "csrf_xyz");
    assert.equal(write.headers.get("authorization"), null);

    await client.listDesktopEvidence({ workspaceId: "ws_1", kind: "checkpoint" });
    const read = captured[1] as Request;
    assert.equal(read.method, "GET");
    assert.equal(read.headers.get("cookie"), "dirgha_session=ses_abc; dirgha_csrf=csrf_xyz");
    assert.equal(read.headers.get("x-dirgha-csrf"), null, "GETs must not carry the CSRF header");
    const url = new URL(read.url);
    assert.equal(url.pathname, "/api/v1/desktop/evidence");
    assert.equal(url.searchParams.get("workspaceId"), "ws_1");
    assert.equal(url.searchParams.get("kind"), "checkpoint");
  });
});

describe("raw generated client (client.api)", () => {
  it("calls a typed path end to end", async () => {
    const captured = { request: null as Request | null };
    const client = new DirghaClient({
      baseUrl: "http://127.0.0.1:4100",
      auth: { token: "drg_x" },
      fetch: mockFetch(captured, () => jsonResponse(200, { status: "ok" })),
    });
    const { data, error, response } = await client.api.GET("/api/v1/health", {});
    assert.equal(response.status, 200);
    assert.equal(error, undefined);
    assert.deepEqual(data, { status: "ok" });
    assert.equal((captured.request as Request).headers.get("authorization"), "Bearer drg_x");
  });
});

describe("error mapping", () => {
  it("maps 401 unauthenticated with request id", async () => {
    const client = new DirghaClient({
      baseUrl: "http://127.0.0.1:4100",
      auth: { token: "drg_bad" },
      fetch: mockFetch({ request: null as Request | null }, () =>
        jsonResponse(401, { error: { code: "unauthenticated", message: "Authentication required" } }, { "x-request-id": "req_401" }),
      ),
    });
    await assert.rejects(client.health(), (error: unknown) => {
      assert.ok(isDirghaApiError(error));
      assert.equal(error.status, 401);
      assert.equal(error.code, "unauthenticated");
      assert.equal(error.message, "Authentication required");
      assert.equal(error.requestId, "req_401");
      return true;
    });
  });

  it("maps 404 not_found and preserves details", async () => {
    const client = new DirghaClient({
      baseUrl: "http://127.0.0.1:4100",
      auth: { token: "drg_tok" },
      fetch: mockFetch({ request: null as Request | null }, () =>
        jsonResponse(404, { error: { code: "not_found", message: "No such resource", details: { id: "ws_missing" } } }, { "x-request-id": "req_404" }),
      ),
    });
    await assert.rejects(client.listDesktopEvidence({ workspaceId: "ws_missing" }), (error: unknown) => {
      assert.ok(error instanceof DirghaApiError);
      assert.equal(error.status, 404);
      assert.equal(error.code, "not_found");
      assert.deepEqual(error.details, { id: "ws_missing" });
      assert.equal(error.requestId, "req_404");
      return true;
    });
  });

  it("maps 429 rate_limited with Retry-After", async () => {
    const client = new DirghaClient({
      baseUrl: "http://127.0.0.1:4100",
      auth: { token: "drg_tok" },
      fetch: mockFetch({ request: null as Request | null }, () =>
        jsonResponse(429, { error: { code: "rate_limited", message: "Too many attempts" } }, { "retry-after": "30", "x-request-id": "req_429" }),
      ),
    });
    await assert.rejects(client.health(), (error: unknown) => {
      assert.ok(isDirghaApiError(error));
      assert.equal(error.status, 429);
      assert.equal(error.code, "rate_limited");
      assert.equal(error.retryAfter, "30");
      return true;
    });
  });

  it("maps transport failures to network_error/0", async () => {
    const client = new DirghaClient({
      baseUrl: "http://127.0.0.1:4100",
      auth: { token: "drg_tok" },
      fetch: async () => {
        throw new Error("connect ECONNREFUSED 127.0.0.1:4100");
      },
    });
    await assert.rejects(client.health(), (error: unknown) => {
      assert.ok(isDirghaApiError(error));
      assert.equal(error.status, 0);
      assert.equal(error.code, "network_error");
      assert.match(error.message, /ECONNREFUSED/);
      return true;
    });
  });
});

describe("option validation", () => {
  it("rejects an empty baseUrl", () => {
    assert.throws(() => new DirghaClient({ baseUrl: "   " }), (error: unknown) => {
      assert.ok(error instanceof DirghaApiError);
      assert.equal(error.code, "invalid_options");
      assert.equal(error.status, 0);
      return true;
    });
  });
});
