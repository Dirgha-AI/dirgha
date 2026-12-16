/**
 * Tiny method + path router. Patterns use `:param` segments; a handler receives
 * the parsed request context and returns a Response-like result or undefined
 * after writing directly (SSE).
 */

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface MatchedRoute {
  pattern: string;
  params: Record<string, string>;
  handler: RouteHandler;
}

export type RouteResult =
  | { status?: number; body?: unknown; headers?: Record<string, string> }
  | Response
  | undefined;

export type RouteHandler = (ctx: import("./context.ts").RequestContext) => Promise<RouteResult>;

interface RouteEntry {
  method: HttpMethod;
  segments: string[];
  pattern: string;
  handler: RouteHandler;
}

export class Router {
  private readonly routes: RouteEntry[] = [];

  add(method: HttpMethod, pattern: string, handler: RouteHandler): this {
    this.routes.push({ method, segments: pattern.split("/").filter(Boolean), pattern, handler });
    return this;
  }

  get(pattern: string, handler: RouteHandler): this {
    return this.add("GET", pattern, handler);
  }

  post(pattern: string, handler: RouteHandler): this {
    return this.add("POST", pattern, handler);
  }

  put(pattern: string, handler: RouteHandler): this {
    return this.add("PUT", pattern, handler);
  }

  patch(pattern: string, handler: RouteHandler): this {
    return this.add("PATCH", pattern, handler);
  }

  delete(pattern: string, handler: RouteHandler): this {
    return this.add("DELETE", pattern, handler);
  }

  match(method: string, pathname: string): MatchedRoute | undefined {
    const parts = pathname.split("/").filter(Boolean);
    let pathMatched = false;
    for (const route of this.routes) {
      const params = matchSegments(route.segments, parts);
      if (!params) continue;
      pathMatched = true;
      if (route.method !== method) continue;
      return { pattern: route.pattern, params, handler: route.handler };
    }
    if (pathMatched) {
      throw new MethodNotAllowed();
    }
    return undefined;
  }

  list(): Array<{ method: HttpMethod; pattern: string }> {
    return this.routes.map((route) => ({ method: route.method, pattern: route.pattern }));
  }

  /**
   * The registered route table without handlers, as a fresh copy. This is the
   * only thing the OpenAPI builder is allowed to read, so the published schema
   * can never drift from the routes the server actually answers.
   */
  describe(): Array<{ method: HttpMethod; pattern: string }> {
    return this.routes.map((route) => ({ method: route.method, pattern: route.pattern }));
  }
}

function matchSegments(pattern: string[], path: string[]): Record<string, string> | undefined {
  if (pattern.length !== path.length) return undefined;
  const params: Record<string, string> = {};
  for (let i = 0; i < pattern.length; i += 1) {
    const expected = pattern[i] as string;
    const actual = path[i] as string;
    if (expected.startsWith(":")) {
      params[expected.slice(1)] = decodeURIComponent(actual);
      continue;
    }
    if (expected !== actual) return undefined;
  }
  return params;
}

export class MethodNotAllowed extends Error {
  readonly status = 405;
  readonly code = "method_not_allowed";
  constructor() {
    super("Method not allowed for this path");
    this.name = "MethodNotAllowed";
  }
}
