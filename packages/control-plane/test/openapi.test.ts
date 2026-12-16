/**
 * The published OpenAPI description.
 *
 * Three things are asserted, in the order they can break: the router can hand
 * out its route table without handlers, the builder turns that table into a
 * deterministic OpenAPI 3.1 document, and the app actually serves it without a
 * session. The app-level case drives `handle` with fake request/response
 * objects rather than a listening socket, so the test needs no port, no server
 * and no database — the repository is a stub that throws if anything touches it.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.ts";
import type { Repository } from "../src/db/repository.ts";
import { createApp } from "../src/app.ts";
import { Router } from "../src/http/router.ts";
import {
  API_INFO_TITLE,
  API_INFO_VERSION,
  OPENAPI_VERSION,
  buildOpenApiDocument,
  openApiPath,
  type OpenApiDocument,
} from "../src/http/openapi.ts";

const OPENAPI_ROUTE = "/api/v1/openapi.json";

const noop = async () => ({ status: 204 });

describe("openapi", () => {
  it("describe() returns the route table without handlers", () => {
    const router = new Router();
    router.get("/api/v1/things", noop);
    router.post("/api/v1/things/:id", noop);

    const routes = router.describe();
    assert.deepEqual(routes, [
      { method: "GET", pattern: "/api/v1/things" },
      { method: "POST", pattern: "/api/v1/things/:id" },
    ]);
    assert.ok(!("handler" in (routes[0] as Record<string, unknown>)), "handlers must not leak");

    // A copy: the caller cannot rewrite the router's table.
    routes.length = 0;
    assert.equal(router.describe().length, 2);
  });

  it("builds a deterministic OpenAPI 3.1 document from the route table", () => {
    const router = new Router();
    router.post("/api/v1/things/:id", noop);
    router.get("/api/v1/things", noop);

    const document = buildOpenApiDocument(router.describe());

    assert.equal(document.openapi, OPENAPI_VERSION);
    assert.equal(document.openapi, "3.1.0");
    assert.equal(document.info.title, API_INFO_TITLE);
    assert.equal(document.info.version, API_INFO_VERSION);
    assert.ok(document.info.description.length > 0);
    assert.deepEqual(document.servers, [{ url: "/" }]);

    // `:param` becomes `{param}`; both routes are present with lowercased methods.
    assert.deepEqual(Object.keys(document.paths), ["/api/v1/things", "/api/v1/things/{id}"]);
    assert.deepEqual(Object.keys(document.paths["/api/v1/things"] ?? {}), ["get"]);
    assert.deepEqual(Object.keys(document.paths["/api/v1/things/{id}"] ?? {}), ["post"]);

    const operation = document.paths["/api/v1/things/{id}"]?.post;
    assert.ok(operation);
    assert.equal(operation.operationId, "post_api_v1_things_id");
    assert.deepEqual(operation.tags, ["things"]);
    assert.deepEqual(Object.keys(operation.responses), ["200", "401", "403", "404", "429", "500"]);
    assert.equal(
      operation.responses["200"]?.content?.["application/json"].schema.type,
      "object",
      "the success body is described as JSON",
    );
    for (const code of ["401", "403", "404", "429", "500"]) {
      assert.ok((operation.responses[code]?.description ?? "").length > 0, `${code} needs a description`);
    }

    const schemes = document.components.securitySchemes;
    assert.deepEqual(Object.keys(schemes).sort(), ["bearer", "sessionCookie"]);
    assert.equal(schemes.sessionCookie?.type, "apiKey");
    assert.equal(schemes.sessionCookie?.in, "cookie");
    assert.equal(schemes.sessionCookie?.name, "dirgha_session");
    assert.equal(schemes.bearer?.type, "http");
    assert.equal(schemes.bearer?.scheme, "bearer");

    assert.match(document["x-dirgha-auth"], /dirgha_session/);
    assert.match(document["x-dirgha-auth"], /Bearer/);

    // Determinism: registration order does not reach the serialised bytes.
    const reversed = buildOpenApiDocument([...router.describe()].reverse());
    assert.equal(JSON.stringify(reversed), JSON.stringify(document));
    assert.equal(JSON.stringify(buildOpenApiDocument(router.describe())), JSON.stringify(document));

    // Path keys are sorted, so a diff is a real change and not a reordering.
    const keys = Object.keys(document.paths);
    assert.deepEqual(keys, [...keys].sort());
  });

  it("serves the document at GET /api/v1/openapi.json without a session", async () => {
    // A stub repository: anything that tried to read or write would fail loudly.
    const repo = {
      db: {
        prepare() {
          throw new Error("the OpenAPI test must not touch the database");
        },
      },
    } as unknown as Repository;
    const app = createApp({ config: { ...loadConfig({} as NodeJS.ProcessEnv), staticDir: null }, repo });

    assert.ok(
      app.ctx.router.describe().some((route) => route.method === "GET" && route.pattern === OPENAPI_ROUTE),
      "the app must register the schema route",
    );

    const captured = { status: 0, headers: {} as Record<string, string>, body: "" };
    await app.handle(fakeRequest("GET", OPENAPI_ROUTE), fakeResponse(captured));

    assert.equal(captured.status, 200);
    assert.equal(captured.headers["content-type"], "application/json; charset=utf-8");
    assert.equal(captured.headers["cache-control"], "public, max-age=300");

    const document = JSON.parse(captured.body) as OpenApiDocument;
    assert.equal(document.openapi, OPENAPI_VERSION);
    assert.ok(document.paths["/api/v1/health"], "the document describes the routes the server answers");
    assert.ok(document.paths[OPENAPI_ROUTE], "the schema route describes itself");
    assert.ok(Object.keys(document.paths).length > 50, "the whole table, not a sample");
  });
});

/** `openApiPath` is the single translation point, so it is checked directly too. */
describe("openapi path conversion", () => {
  it("rewrites every parameter segment and leaves literals alone", () => {
    assert.equal(openApiPath("/api/v1/workspaces/:wid/threads/:tid"), "/api/v1/workspaces/{wid}/threads/{tid}");
    assert.equal(openApiPath("/api/v1/health"), "/api/v1/health");
    assert.equal(openApiPath("/"), "/");
  });
});

function fakeRequest(method: string, url: string): IncomingMessage {
  return {
    method,
    url,
    headers: { host: "127.0.0.1" },
    // A GET has no body; the handler must never reach the iterator.
    async *[Symbol.asyncIterator]() {
      return;
    },
  } as unknown as IncomingMessage;
}

interface FakeServerResponse {
  statusCode: number;
  writableEnded: boolean;
  setHeader(name: string, value: string): void;
  writeHead(status: number, headers?: Record<string, string>): FakeServerResponse;
  end(chunk?: string): void;
}

interface CapturedResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/**
 * Mirrors the two `ServerResponse` behaviours the app relies on: headers set
 * with `setHeader` survive a `writeHead` that does not repeat them, and a
 * `writeHead` value wins when it does.
 */
function fakeResponse(captured: CapturedResponse): ServerResponse {
  const res: FakeServerResponse = {
    statusCode: 200,
    writableEnded: false,
    setHeader(name, value) {
      captured.headers[name.toLowerCase()] = String(value);
    },
    writeHead(status, headers) {
      res.statusCode = status;
      captured.status = status;
      for (const [name, value] of Object.entries(headers ?? {}) as Array<[string, string]>) {
        captured.headers[name.toLowerCase()] = String(value);
      }
      return res;
    },
    end(chunk) {
      if (typeof chunk === "string") captured.body += chunk;
      res.writableEnded = true;
    },
  };
  return res as unknown as ServerResponse;
}
