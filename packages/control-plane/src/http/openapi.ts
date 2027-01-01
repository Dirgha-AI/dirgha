/**
 * OpenAPI 3.1 description of the control-plane HTTP API.
 *
 * The document is derived from the live route table (`Router.describe()`), not
 * from a hand-maintained list, so a route that ships is a route that is
 * described. What it deliberately does not do is claim per-route knowledge it
 * cannot see: request bodies, query parameters and response shapes would have
 * to be written by hand next to each handler, and a schema that drifts is worse
 * than a schema that admits it is generic. Every operation therefore carries
 * the same response set, and the auth story lives in `components` plus the
 * `x-dirgha-auth` note rather than in a per-operation `security` guess.
 *
 * Ordering is total and stable (path, then method), so the serialised document
 * diffs cleanly in review and in generated-SDK checks.
 */

import type { HttpMethod } from "./router.ts";

/** The OpenAPI specification version this document conforms to. */
export const OPENAPI_VERSION = "3.1.0";

/**
 * The API version reported in `info.version`. Kept as a constant on purpose:
 * the release version lives in the repository root `package.json`, which the
 * on-prem image does not copy (see `Dockerfile.console`), so importing it here
 * would break the container build. Bump this together with that file.
 */
export const API_INFO_VERSION = "2.2.10";

/** The service name, matching the health endpoint. */
export const API_INFO_TITLE = "Dirgha Control Plane";

/** The route shape the builder accepts: whatever `Router.describe()` returns. */
export interface RouteDescriptor {
  method: HttpMethod;
  pattern: string;
}

export interface OpenApiOptions {
  title?: string;
  version?: string;
  description?: string;
  servers?: Array<{ url: string }>;
}

export interface OpenApiResponse {
  description: string;
  content?: { "application/json": { schema: Record<string, unknown> } };
}

export interface OpenApiOperation {
  operationId: string;
  tags: string[];
  responses: Record<string, OpenApiResponse>;
}

export interface OpenApiSecurityScheme {
  type: "apiKey" | "http";
  description: string;
  in?: "cookie" | "header";
  name?: string;
  scheme?: string;
}

export interface OpenApiDocument {
  openapi: string;
  info: { title: string; version: string; description: string };
  servers: Array<{ url: string }>;
  tags: Array<{ name: string }>;
  paths: Record<string, Record<string, OpenApiOperation>>;
  components: { securitySchemes: Record<string, OpenApiSecurityScheme> };
  "x-dirgha-auth": string;
}

const DESCRIPTION =
  "Machine-readable description of the Dirgha control-plane HTTP API, generated from the route table the server actually answers.";

const AUTH_NOTE =
  "The web console authenticates with the `dirgha_session` cookie and echoes it as the `x-dirgha-csrf` header on writes; " +
  "agents, the CLI and SDKs send `Authorization: Bearer <token>`. Probes and this schema need neither, and provider " +
  "webhooks are authenticated by their HMAC signature instead of a credential.";

const METHOD_ORDER: HttpMethod[] = ["GET", "POST", "PUT", "PATCH", "DELETE"];

/**
 * `:param` is the router's syntax; OpenAPI path templates use `{param}`. This
 * is the only translation the builder performs, and it is applied everywhere.
 */
export function openApiPath(pattern: string): string {
  return pattern
    .split("/")
    .map((segment) => (segment.startsWith(":") ? `{${segment.slice(1)}}` : segment))
    .join("/");
}

/** Stable, unique-per-(method,path) operation id, safe for SDK generators. */
export function operationId(method: HttpMethod, path: string): string {
  const slug = path.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return `${method.toLowerCase()}_${slug}`;
}

/** Group key for SDK clients: the slice name after `/api/v1`, else the first segment. */
export function tagFor(path: string): string {
  const segments = path.split("/").filter(Boolean);
  const name = segments[0] === "api" && segments[1] === "v1" ? segments[2] : segments[0];
  return name ?? "root";
}

/**
 * The generic response set. Each entry is a fresh object: a shared reference
 * would let one caller's edit leak into another document.
 */
function responses(): Record<string, OpenApiResponse> {
  return {
    "200": {
      description: "Success. The body is JSON; its shape is documented by the endpoint that returns it.",
      content: { "application/json": { schema: { type: "object", additionalProperties: true } } },
    },
    "401": { description: "Authentication is required or the supplied credential is invalid or expired." },
    "403": { description: "The caller is authenticated but the workspace, role or policy forbids this action." },
    "404": { description: "No such resource, or it is not visible to this caller's workspace." },
    "429": { description: "Rate limited. Retry after the interval named in the error body." },
    "500": { description: "Internal error. The response carries a code and message, never internal detail." },
  };
}

/**
 * Build the document from a route table. Pure: the same routes and options
 * always serialise to the same bytes.
 */
export function buildOpenApiDocument(
  routes: readonly RouteDescriptor[],
  options: OpenApiOptions = {},
): OpenApiDocument {
  const ordered = routes
    .map((route) => ({ method: route.method, path: openApiPath(route.pattern) }))
    // Total order: path first, then the canonical method order, so a stable
    // diff never depends on registration order.
    .sort((a, b) => {
      if (a.path !== b.path) return a.path < b.path ? -1 : 1;
      return METHOD_ORDER.indexOf(a.method) - METHOD_ORDER.indexOf(b.method);
    });

  const paths: Record<string, Record<string, OpenApiOperation>> = {};
  const tags = new Set<string>();
  for (const route of ordered) {
    const operations = paths[route.path] ?? {};
    // A duplicate registration would otherwise silently overwrite; the first
    // one wins and the document stays valid.
    if (operations[route.method.toLowerCase()]) continue;
    const tag = tagFor(route.path);
    tags.add(tag);
    operations[route.method.toLowerCase()] = {
      operationId: operationId(route.method, route.path),
      tags: [tag],
      responses: responses(),
    };
    paths[route.path] = operations;
  }

  return {
    openapi: OPENAPI_VERSION,
    info: {
      title: options.title ?? API_INFO_TITLE,
      version: options.version ?? API_INFO_VERSION,
      description: options.description ?? DESCRIPTION,
    },
    servers: options.servers ?? [{ url: "/" }],
    // Derived from the routes themselves, so the group list is never stale.
    tags: [...tags].sort().map((name) => ({ name })),
    paths,
    components: {
      securitySchemes: {
        sessionCookie: {
          type: "apiKey",
          in: "cookie",
          name: "dirgha_session",
          description:
            "Browser session cookie issued by `POST /api/v1/auth/login`; writes must echo it in the `x-dirgha-csrf` header.",
        },
        bearer: {
          type: "http",
          scheme: "bearer",
          description: "Personal access token from `/api/v1/tokens`, sent as `Authorization: Bearer <token>`.",
        },
      },
    },
    "x-dirgha-auth": AUTH_NOTE,
  };
}
