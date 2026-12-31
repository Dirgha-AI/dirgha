/**
 * Typed contract extraction for the control-plane HTTP API.
 *
 * A route is described by its method, path, auth mode, request/response fields,
 * declared error codes and effects. `extractContract` merges the live router
 * table (`Router.describe()`) with the declarations below, so a route that
 * ships is always in the contract: undeclared routes get the deny-by-default
 * auth mode (`session-or-token`) and no claimed fields rather than drifting out
 * of the schema. From the same contract we build `explain` answers, an OpenAPI
 * 3.1 document with per-operation schemas, and a breaking-change `diff`.
 */

import type { HttpMethod } from "./router.ts";
import { OPENAPI_VERSION, API_INFO_TITLE, API_INFO_VERSION, openApiPath, operationId, tagFor } from "./openapi.ts";

export type JsonType = "string" | "number" | "boolean" | "object" | "array";

export interface FieldSpec {
  type: JsonType;
  required?: boolean;
  enum?: readonly string[];
  description?: string;
}

export type FieldMap = Record<string, FieldSpec>;
export type AuthMode = "public" | "session" | "token" | "session-or-token" | "webhook";

export interface RouteContract {
  summary: string;
  auth: AuthMode;
  request: { query?: FieldMap; body?: FieldMap };
  response: FieldMap;
  errors: string[];
  effects: string[];
}

export interface ContractDeclaration extends Partial<Omit<RouteContract, "summary">> {
  summary: string;
}

/** Auth mode assumed for a route with no declaration: never public by accident. */
export const DEFAULT_AUTH: AuthMode = "session-or-token";

/** Error codes every route can return, before any route-specific additions. */
export const STANDARD_ERROR_CODES = [
  "invalid_request",
  "unauthenticated",
  "forbidden",
  "not_found",
  "method_not_allowed",
  "rate_limited",
  "internal_error",
] as const;

const HEALTH_RESPONSE: FieldMap = {
  status: { type: "string", required: true, enum: ["ok", "degraded"] },
  service: { type: "string", required: true },
  version: { type: "string", required: true },
  time: { type: "string", required: true },
  checks: { type: "object", required: true },
};

/** Per-route overrides, keyed by `METHOD /pattern`. */
export const ROUTE_DECLARATIONS: Record<string, ContractDeclaration> = {
  "GET /api/health": { summary: "Public liveness probe", auth: "public", response: HEALTH_RESPONSE },
  "GET /api/v1/health": { summary: "Liveness probe (versioned alias)", auth: "public", response: HEALTH_RESPONSE },
  "GET /api/v1/openapi.json": { summary: "OpenAPI document", auth: "public", response: {} },
  "GET /.well-known/dirgha.json": { summary: "Deployment discovery document", auth: "public", response: {} },
  "GET /api/v1/discovery": { summary: "Deployment discovery document (namespaced)", auth: "public", response: {} },
  "POST /api/v1/auth/register": {
    summary: "Create an account",
    auth: "public",
    request: {
      body: {
        email: { type: "string", required: true, description: "Account email" },
        password: { type: "string", required: true },
        name: { type: "string" },
      },
    },
    response: {
      user: { type: "object", required: true },
      csrfToken: { type: "string", required: true },
      expiresAt: { type: "string", required: true },
    },
    errors: ["conflict"],
    effects: ["writes:users"],
  },
  "POST /api/v1/auth/login": {
    summary: "Sign in with email and password",
    auth: "public",
    request: {
      body: { email: { type: "string", required: true }, password: { type: "string", required: true } },
    },
    response: {
      user: { type: "object" },
      csrfToken: { type: "string" },
      expiresAt: { type: "string" },
      mfaRequired: { type: "boolean" },
      mfaToken: { type: "string" },
    },
    effects: ["writes:sessions"],
  },
  "POST /api/v1/auth/logout": { summary: "Revoke the current session", auth: "session-or-token", effects: ["writes:sessions"] },
  "GET /api/v1/auth/me": { summary: "Current identity", auth: "session-or-token", response: { user: { type: "object", required: true } } },
  "POST /api/v1/tokens": {
    summary: "Mint an API token (plaintext shown once)",
    request: {
      body: {
        workspaceId: { type: "string", required: true },
        name: { type: "string", required: true },
        role: { type: "string", enum: ["owner", "admin", "approver", "viewer"] },
      },
    },
    response: { token: { type: "string", required: true }, tokenRecord: { type: "object", required: true } },
    errors: ["forbidden"],
    effects: ["writes:tokens"],
  },
  "GET /api/v1/workspaces/:workspaceId/tokens": { summary: "List workspace API tokens", errors: ["forbidden"] },
  "DELETE /api/v1/workspaces/:workspaceId/tokens/:tokenId": {
    summary: "Revoke an API token",
    errors: ["forbidden", "not_found"],
    effects: ["writes:tokens"],
  },
  "GET /api/v1/approvals": { summary: "List approval requests", errors: ["forbidden"] },
  "POST /api/v1/approvals": { summary: "Create an approval request", errors: ["forbidden"], effects: ["writes:approvals"] },
  "POST /api/v1/approvals/:id/decide": {
    summary: "Approve or reject a request",
    errors: ["conflict", "forbidden", "not_found"],
    effects: ["writes:approvals"],
  },
  "GET /api/v1/evidence/bundles": { summary: "List evidence bundles", errors: ["forbidden"] },
  "POST /api/v1/billing/webhooks/stripe": { summary: "Stripe webhook (HMAC-signed)", auth: "webhook", effects: ["writes:billing"] },
  "POST /api/v1/billing/webhooks/razorpay": { summary: "Razorpay webhook (HMAC-signed)", auth: "webhook", effects: ["writes:billing"] },
  "POST /api/v1/billing/webhooks/mock": { summary: "Mock billing webhook (development only)", auth: "webhook", effects: ["writes:billing"] },
  "GET /api/v1/artifacts/public/:slug": { summary: "Render a published artifact without a session", auth: "public" },
  "GET /api/v1/pilot/status/:publicId": { summary: "Public pilot request status", auth: "public" },
  "GET /api/v1/share/:token": { summary: "Read a shared run by token without a session", auth: "public" },
  "GET /api/v1/observability/slo": { summary: "Process-wide SLO snapshot (public aggregate; workspace scope requires identity)", auth: "public" },
  "GET /api/v1/observability/alerts": { summary: "Process-wide alert state (public aggregate)", auth: "public" },
  "POST /api/v1/automations/:aid/hook": { summary: "Automation webhook trigger (hook token)", auth: "webhook", effects: ["writes:automations"] },
  "POST /api/v1/pilot/intake": { summary: "Public pilot intake form", auth: "public", effects: ["writes:pilot"] },
  "POST /api/v1/pairing/redeem": { summary: "Redeem a single-use pairing code", auth: "public", effects: ["writes:pairing"] },
  "POST /api/v1/connectors/:provider/events/:tid": { summary: "Connector trigger event (per-trigger secret)", auth: "webhook", effects: ["writes:triggers"] },
  "GET /metrics": { summary: "Prometheus metrics scrape", auth: "public" },
  "GET /api/v1/metrics": { summary: "Prometheus metrics scrape (versioned alias)", auth: "public" },
  "GET /api/v1/local/models": { summary: "Local inference servers on this host", auth: "public" },
  "POST /api/contact": { summary: "Contact form submission", auth: "public", effects: ["writes:contact"] },
  "POST /api/v1/leads": { summary: "Lead capture", auth: "public", effects: ["writes:leads"] },
  "POST /api/v1/leads/confirm": { summary: "Confirm lead email", auth: "public", effects: ["writes:leads"] },
  "GET /api/v1/leads/preferences": { summary: "Read lead preferences", auth: "public" },
  "PATCH /api/v1/leads/preferences": { summary: "Update lead preferences", auth: "public", effects: ["writes:leads"] },
  "POST /api/v1/leads/unsubscribe": { summary: "Unsubscribe a lead", auth: "public", effects: ["writes:leads"] },
  "POST /api/v1/auth/login/mfa": { summary: "Complete sign-in with an MFA challenge", auth: "public", effects: ["writes:sessions"] },
  "POST /api/v1/auth/webauthn/login/options": { summary: "WebAuthn login challenge", auth: "public" },
  "POST /api/v1/auth/webauthn/login/verify": { summary: "WebAuthn login assertion", auth: "public", effects: ["writes:sessions"] },
  "GET /api/v1/auth/providers": { summary: "Configured SSO providers", auth: "public" },
  "POST /api/v1/auth/accept-invite": { summary: "Accept a workspace invite", auth: "public", effects: ["writes:members"] },
  "GET /api/auth/github": { summary: "GitHub OAuth redirect", auth: "public" },
  "GET /api/auth/callback/github": { summary: "GitHub OAuth callback", auth: "public", effects: ["writes:sessions"] },
  "GET /api/auth/google": { summary: "Google OAuth redirect", auth: "public" },
  "GET /api/auth/callback/google": { summary: "Google OAuth callback", auth: "public", effects: ["writes:sessions"] },
  "GET /api/auth/oidc": { summary: "OIDC redirect", auth: "public" },
  "GET /api/auth/callback/oidc": { summary: "OIDC callback", auth: "public", effects: ["writes:sessions"] },
  "POST /api/auth/backchannel/oidc": { summary: "OIDC back-channel logout", auth: "webhook", effects: ["writes:sessions"] },
  "GET /api/auth/saml/metadata": { summary: "SAML service provider metadata", auth: "public" },
  "GET /api/auth/saml": { summary: "SAML login redirect", auth: "public" },
  "POST /api/auth/saml/acs": { summary: "SAML assertion consumer service", auth: "public", effects: ["writes:sessions"] },
};

export interface ExtractedRoute extends RouteContract {
  method: HttpMethod;
  pattern: string;
  path: string;
  operationId: string;
  tag: string;
  declared: boolean;
}

export interface ApiContract {
  schemaVersion: 1;
  routeCount: number;
  declaredCount: number;
  errorCodes: string[];
  routes: ExtractedRoute[];
}

export interface RouteDescriptor { method: HttpMethod; pattern: string }

const METHOD_ORDER: HttpMethod[] = ["GET", "POST", "PUT", "PATCH", "DELETE"];

export function contractKey(method: HttpMethod, pattern: string): string {
  return `${method} ${pattern}`;
}

/** Merge the live route table with declarations into a deterministic contract. */
export function extractContract(
  routes: readonly RouteDescriptor[],
  declarations: Record<string, ContractDeclaration> = ROUTE_DECLARATIONS,
): ApiContract {
  const seen = new Set<string>();
  const extracted: ExtractedRoute[] = [];
  for (const route of routes) {
    const key = contractKey(route.method, route.pattern);
    if (seen.has(key)) continue;
    seen.add(key);
    const declaration = declarations[key];
    const path = openApiPath(route.pattern);
    extracted.push({
      method: route.method,
      pattern: route.pattern,
      path,
      operationId: operationId(route.method, path),
      tag: tagFor(path),
      declared: declaration !== undefined,
      summary: declaration?.summary ?? `${route.method} ${path}`,
      auth: declaration?.auth ?? DEFAULT_AUTH,
      request: declaration?.request ?? {},
      response: declaration?.response ?? {},
      errors: [...(declaration?.errors ?? [])].sort(),
      effects: [...(declaration?.effects ?? [])].sort(),
    });
  }
  extracted.sort((a, b) =>
    a.path !== b.path ? (a.path < b.path ? -1 : 1) : METHOD_ORDER.indexOf(a.method) - METHOD_ORDER.indexOf(b.method),
  );
  const errorCodes = new Set<string>(STANDARD_ERROR_CODES);
  for (const route of extracted) for (const code of route.errors) errorCodes.add(code);
  return {
    schemaVersion: 1,
    routeCount: extracted.length,
    declaredCount: extracted.filter((route) => route.declared).length,
    errorCodes: [...errorCodes].sort(),
    routes: extracted,
  };
}

/** Routes whose contract declares them public (no credential required). */
export function publicRoutes(contract: ApiContract): ExtractedRoute[] {
  return contract.routes.filter((route) => route.auth === "public");
}

export interface ExplainResult {
  found: boolean;
  code: "ok" | "route_not_found" | "ambiguous";
  route?: ExtractedRoute;
  candidates?: string[];
}

function matchesPattern(pattern: string, target: string): boolean {
  const expected = pattern.split("/").filter(Boolean);
  const actual = target.split("/").filter(Boolean);
  return expected.length === actual.length && expected.every((segment, index) => segment.startsWith(":") || segment === actual[index]);
}

/** Look up one route by `METHOD /path` or by path alone. */
export function explainRoute(contract: ApiContract, query: string): ExplainResult {
  const trimmed = query.trim();
  const [maybeMethod, ...rest] = trimmed.split(/\s+/);
  const method = (maybeMethod ?? "").toUpperCase();
  const hasMethod = METHOD_ORDER.includes(method as HttpMethod) && rest.length > 0;
  const path = hasMethod ? rest.join(" ") : trimmed;
  const normalized = path.startsWith("/") ? path : `/${path}`;
  const matches = contract.routes.filter((route) =>
    (route.path === normalized || route.pattern === normalized || matchesPattern(route.pattern, normalized)) &&
    (!hasMethod || route.method === method),
  );
  if (matches.length === 0) return { found: false, code: "route_not_found" };
  const literal = matches.filter((route) => route.path === normalized || route.pattern === normalized);
  const pool = literal.length > 0 ? literal : matches;
  if (pool.length > 1 && !hasMethod) {
    return { found: false, code: "ambiguous", candidates: pool.map((route) => contractKey(route.method, route.pattern)) };
  }
  return { found: true, code: "ok", route: pool[0] };
}

function schemaOf(spec: FieldSpec): Record<string, unknown> {
  return {
    type: spec.type,
    ...(spec.enum ? { enum: [...spec.enum] } : {}),
    ...(spec.description ? { description: spec.description } : {}),
  };
}

function objectSchema(fields: FieldMap | undefined): Record<string, unknown> | undefined {
  if (!fields || Object.keys(fields).length === 0) return undefined;
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [name, spec] of Object.entries(fields)) {
    properties[name] = schemaOf(spec);
    if (spec.required) required.push(name);
  }
  return { type: "object", properties, ...(required.length > 0 ? { required: required.sort() } : {}) };
}

const AUTH_SCHEMES: Record<AuthMode, string[] | null> = {
  public: null,
  session: ["sessionCookie"],
  token: ["bearer"],
  "session-or-token": ["sessionCookie", "bearer"],
  webhook: null,
};

/** Build an OpenAPI 3.1 document from an extracted contract, with per-route schemas. */
export function contractToOpenApi(contract: ApiContract): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  const tags = new Set<string>();
  for (const route of contract.routes) {
    const key = route.method.toLowerCase();
    const operations = paths[route.path] ?? {};
    if (operations[key]) continue;
    const parameters = Object.entries(route.request.query ?? {}).map(([name, spec]) => ({
      name,
      in: "query",
      required: spec.required === true,
      schema: schemaOf(spec),
    }));
    const body = objectSchema(route.request.body);
    const response = objectSchema(route.response);
    const responses: Record<string, { description: string; content?: { "application/json": { schema: Record<string, unknown> } } }> = {
      "200": {
        description: "Success.",
        ...(response ? { content: { "application/json": { schema: response } } } : {}),
      },
      "400": { description: "invalid_request: malformed input." },
    };
    if (route.auth !== "public" && route.auth !== "webhook") {
      responses["401"] = { description: "unauthenticated: missing or invalid credential." };
      responses["403"] = { description: "forbidden: role or workspace policy refused the action." };
    }
    for (const code of route.errors) {
      const status = code === "conflict" ? "409" : code === "not_found" ? "404" : "400";
      responses[status] ??= { description: `${code}.` };
    }
    responses["429"] = { description: "rate_limited." };
    responses["500"] = { description: "internal_error." };
    const security = AUTH_SCHEMES[route.auth];
    tags.add(route.tag);
    operations[key] = {
      operationId: route.operationId,
      summary: route.summary,
      tags: [route.tag],
      ...(parameters.length > 0 ? { parameters } : {}),
      ...(body
        ? {
            requestBody: {
              required: Object.values(route.request.body ?? {}).some((spec) => spec.required === true),
              content: { "application/json": { schema: body } },
            },
          }
        : {}),
      ...(security ? { security: security.map((name) => ({ [name]: [] })) } : {}),
      responses,
      "x-dirgha-auth": route.auth,
      "x-dirgha-effects": route.effects,
    };
    paths[route.path] = operations;
  }
  return {
    openapi: OPENAPI_VERSION,
    info: {
      title: API_INFO_TITLE,
      version: API_INFO_VERSION,
      description: "Typed contract of the Dirgha control-plane HTTP API, extracted from the live route table.",
    },
    servers: [{ url: "/" }],
    tags: [...tags].sort().map((name) => ({ name })),
    paths,
    components: {
      securitySchemes: {
        sessionCookie: { type: "apiKey", in: "cookie", name: "dirgha_session" },
        bearer: { type: "http", scheme: "bearer" },
      },
      schemas: {
        Error: {
          type: "object",
          required: ["error"],
          properties: {
            error: {
              type: "object",
              required: ["code", "message"],
              properties: { code: { type: "string" }, message: { type: "string" } },
            },
          },
        },
      },
    },
    "x-dirgha-errors": contract.errorCodes,
  };
}

export type ChangeSeverity = "breaking" | "compatible";

export interface ContractChange {
  severity: ChangeSeverity;
  code: string;
  method: HttpMethod;
  path: string;
  detail: string;
}

const AUTH_CREDENTIALS: Record<Exclude<AuthMode, "webhook">, string[]> = {
  public: [],
  session: ["cookie"],
  token: ["bearer"],
  "session-or-token": ["cookie", "bearer"],
};

function authRelation(before: AuthMode, after: AuthMode): "same" | "tightened" | "loosened" | "changed" {
  if (before === after) return "same";
  if (before === "public") return "tightened";
  if (after === "public") return "loosened";
  if (before === "webhook" || after === "webhook") return "changed";
  const was = new Set(AUTH_CREDENTIALS[before as Exclude<AuthMode, "webhook">]);
  const now = new Set(AUTH_CREDENTIALS[after as Exclude<AuthMode, "webhook">]);
  const accepts = (superset: Set<string>, subset: Set<string>) => [...subset].every((credential) => superset.has(credential));
  if (accepts(was, now)) return "tightened";
  if (accepts(now, was)) return "loosened";
  return "changed";
}

/** Compare two extracted contracts and report breaking changes first, in a stable order. */
export function diffContracts(base: ApiContract, head: ApiContract): { breaking: boolean; changes: ContractChange[] } {
  const changes: ContractChange[] = [];
  const baseMap = new Map(base.routes.map((route) => [contractKey(route.method, route.path), route]));
  const headMap = new Map(head.routes.map((route) => [contractKey(route.method, route.path), route]));
  for (const [key, before] of baseMap) {
    const after = headMap.get(key);
    const push = (severity: ChangeSeverity, code: string, detail: string) =>
      changes.push({ severity, code, method: before.method, path: before.path, detail });
    if (!after) {
      push("breaking", "route_removed", `${key} was removed`);
      continue;
    }
    const relation = authRelation(before.auth, after.auth);
    if (relation === "tightened") push("breaking", "auth_tightened", `${key} now requires ${after.auth} (was ${before.auth})`);
    else if (relation === "loosened") push("compatible", "auth_loosened", `${key} now requires ${after.auth} (was ${before.auth})`);
    else if (relation === "changed") push("breaking", "auth_changed", `${key} now requires ${after.auth} (was ${before.auth})`);
    for (const part of ["body", "query"] as const) {
      const beforeFields = before.request[part] ?? {};
      const afterFields = after.request[part] ?? {};
      for (const [field, spec] of Object.entries(afterFields)) {
        const was = beforeFields[field];
        if (!was) {
          push(spec.required ? "breaking" : "compatible", spec.required ? "required_request_field_added" : "optional_request_field_added", `${key} ${part}.${field}`);
        } else if (was.type !== spec.type) {
          push("breaking", "request_field_type_changed", `${key} ${part}.${field}: ${was.type} -> ${spec.type}`);
        }
      }
      for (const field of Object.keys(beforeFields)) {
        if (!afterFields[field]) push("compatible", "request_field_removed", `${key} ${part}.${field}`);
      }
    }
    for (const [field, spec] of Object.entries(before.response)) {
      const now = after.response[field];
      if (!now) push("breaking", "response_field_removed", `${key} response.${field}`);
      else if (now.type !== spec.type) push("breaking", "response_field_type_changed", `${key} response.${field}: ${spec.type} -> ${now.type}`);
    }
    for (const field of Object.keys(after.response)) {
      if (!before.response[field]) push("compatible", "response_field_added", `${key} response.${field}`);
    }
    for (const code of after.errors) {
      if (!before.errors.includes(code)) push("compatible", "error_added", `${key} adds error code ${code}`);
    }
  }
  for (const [key, after] of headMap) {
    if (!baseMap.has(key)) {
      changes.push({ severity: "compatible", code: "route_added", method: after.method, path: after.path, detail: `${key} was added` });
    }
  }
  changes.sort((a, b) =>
    a.path !== b.path ? (a.path < b.path ? -1 : 1) : METHOD_ORDER.indexOf(a.method) - METHOD_ORDER.indexOf(b.method) ||
    a.code.localeCompare(b.code) || a.detail.localeCompare(b.detail),
  );
  return { breaking: changes.some((change) => change.severity === "breaking"), changes };
}
