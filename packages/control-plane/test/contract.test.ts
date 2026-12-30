import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Router } from "../src/http/router.ts";
import {
  ROUTE_DECLARATIONS,
  contractToOpenApi,
  diffContracts,
  explainRoute,
  extractContract,
  publicRoutes,
  type ApiContract,
  type ContractDeclaration,
} from "../src/http/contract.ts";
import { executeContractCommand, liveContract } from "../src/http/contract-cli.ts";

const noop = async () => ({ status: 204 });

describe("contract extraction", () => {
  it("merges declarations and defaults undeclared routes to deny-by-default auth", () => {
    const router = new Router();
    router.post("/api/v1/undocumented", noop);
    router.get("/api/v1/health", noop);
    router.get("/api/v1/approvals", noop);
    const contract = extractContract(router.describe());
    assert.equal(contract.routeCount, 3);
    assert.equal(contract.declaredCount, 2);
    const health = contract.routes.find((route) => route.pattern === "/api/v1/health");
    assert.equal(health?.auth, "public");
    assert.equal(health?.declared, true);
    const undocumented = contract.routes.find((route) => route.pattern === "/api/v1/undocumented");
    assert.equal(undocumented?.auth, "session-or-token");
    assert.equal(undocumented?.declared, false);
    assert.deepEqual(undocumented?.errors, []);
    assert.deepEqual(contract.routes.map((route) => route.path), ["/api/v1/approvals", "/api/v1/health", "/api/v1/undocumented"]);
    const ids = contract.routes.map((route) => route.operationId);
    assert.equal(new Set(ids).size, ids.length);
  });

  it("explains a route by method and path, and reports missing or ambiguous lookups", () => {
    const router = new Router();
    router.get("/api/v1/things/:id", noop);
    router.delete("/api/v1/things/:id", noop);
    const contract = extractContract(router.describe());
    const found = explainRoute(contract, "GET /api/v1/things/42");
    assert.equal(found.found, true);
    assert.equal(found.route?.method, "GET");
    assert.equal(explainRoute(contract, "GET /api/v1/things/:id").found, true);
    const missing = explainRoute(contract, "GET /api/v1/nope");
    assert.equal(missing.found, false);
    assert.equal(missing.code, "route_not_found");
    const ambiguous = explainRoute(contract, "/api/v1/things/:id");
    assert.equal(ambiguous.found, false);
    assert.equal(ambiguous.code, "ambiguous");
    assert.equal(ambiguous.candidates?.length, 2);
  });

  it("builds OpenAPI with per-route request/response schemas and security", () => {
    const router = new Router();
    router.post("/api/v1/tokens", noop);
    router.get("/api/v1/health", noop);
    const document = contractToOpenApi(extractContract(router.describe())) as {
      paths: Record<string, Record<string, Record<string, unknown>>>;
      "x-dirgha-errors": string[];
    };
    const tokens = document.paths["/api/v1/tokens"]?.post;
    assert.ok(tokens, "tokens operation is described");
    assert.equal(tokens["x-dirgha-auth"], "session-or-token");
    assert.deepEqual(tokens.security, [{ sessionCookie: [] }, { bearer: [] }]);
    const body = tokens.requestBody as { content: { "application/json": { schema: { required: string[] } } } };
    assert.deepEqual(body.content["application/json"].schema.required, ["name", "workspaceId"]);
    const responses = tokens.responses as Record<string, { content?: { "application/json": { schema: { required: string[] } } } }>;
    assert.deepEqual(responses["200"]?.content?.["application/json"].schema.required, ["token", "tokenRecord"]);
    assert.ok(responses["403"], "declared forbidden keeps its documented 403");
    const health = document.paths["/api/v1/health"]?.get;
    assert.equal(health?.security, undefined, "public routes carry no security requirement");
    assert.ok(document["x-dirgha-errors"].includes("forbidden"));
  });

  it("diff reports breaking and compatible changes deterministically", () => {
    const declarations = (head: boolean): Record<string, ContractDeclaration> => ({
      "GET /api/v1/a": { summary: "a", auth: head ? "session-or-token" : "public" },
      "POST /api/v1/b": {
        summary: "b",
        request: { body: { name: { type: "string", required: true }, ...(head ? { extra: { type: "number", required: true } } : {}) } },
        response: head ? {} : { id: { type: "string", required: true } },
        errors: head ? ["conflict"] : [],
      },
    });
    const routes = [{ method: "GET" as const, pattern: "/api/v1/a" }, { method: "POST" as const, pattern: "/api/v1/b" }];
    const base = extractContract(routes, declarations(false));
    const head = extractContract(routes, declarations(true));
    const diff = diffContracts(base, head);
    assert.equal(diff.breaking, true);
    const codes = diff.changes.map((change) => `${change.severity}:${change.code}`);
    assert.ok(codes.includes("breaking:auth_tightened"));
    assert.ok(codes.includes("breaking:required_request_field_added"));
    assert.ok(codes.includes("breaking:response_field_removed"));
    assert.ok(codes.includes("compatible:error_added"));
    assert.deepEqual(diffContracts(base, base), { breaking: false, changes: [] });
    assert.equal(JSON.stringify(diffContracts(base, head)), JSON.stringify(diff));
  });
});

describe("live contract and CLI", () => {
  it("describes every live route and every declaration is reachable", () => {
    const contract = liveContract();
    assert.ok(contract.routeCount > 300, `expected the full table, got ${contract.routeCount}`);
    assert.equal(contract.declaredCount, Object.keys(ROUTE_DECLARATIONS).length);
    const publicPaths = publicRoutes(contract).map((route) => route.path);
    assert.ok(publicPaths.includes("/api/v1/health"));
    assert.ok(publicPaths.includes("/api/v1/openapi.json"));
    assert.ok(!publicPaths.includes("/api/v1/approvals"));
    const key = "GET /api/v1/health";
    assert.ok(contract.routes.some((route) => `${route.method} ${route.pattern}` === key && route.declared));
  });

  it("emits JSON envelopes with stable codes and exit codes", () => {
    const routes = executeContractCommand(["routes", "--json"]);
    assert.equal(routes.exitCode, 0);
    assert.equal(routes.envelope.schema_version, 1);
    assert.equal(routes.envelope.ok, true);
    assert.equal(routes.envelope.code, "ok");
    const contract = routes.envelope.data as ApiContract;
    assert.ok(contract.routeCount > 300);

    const explain = executeContractCommand(["explain", "GET", "/api/v1/health"]);
    assert.equal(explain.exitCode, 0);
    assert.equal((explain.envelope.data as { route: { auth: string } }).route.auth, "public");

    const missing = executeContractCommand(["explain", "/api/v1/does-not-exist"]);
    assert.equal(missing.exitCode, 1);
    assert.equal(missing.envelope.code, "route_not_found");

    const dir = mkdtempSync(path.join(tmpdir(), "dirgha-contract-"));
    try {
      const basePath = path.join(dir, "base.json");
      const headPath = path.join(dir, "head.json");
      writeFileSync(basePath, JSON.stringify(contract));
      const head: ApiContract = { ...contract, routes: contract.routes.filter((route) => route.pattern !== "/api/v1/health") };
      writeFileSync(headPath, JSON.stringify({ data: head }));
      const diff = executeContractCommand(["diff", basePath, headPath]);
      assert.equal(diff.exitCode, 1);
      assert.equal(diff.envelope.code, "breaking");
      const result = diff.envelope.data as { breaking: boolean; changes: Array<{ code: string }> };
      assert.equal(result.breaking, true);
      assert.ok(result.changes.some((change) => change.code === "route_removed"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const usage = executeContractCommand(["frobnicate"]);
    assert.equal(usage.exitCode, 2);
    assert.equal(usage.envelope.code, "usage");
  });
});
