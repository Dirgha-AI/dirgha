/**
 * HTTP application: request plumbing (body, cookies, CORS, security headers,
 * error mapping) plus the route table. Slices register their routes through
 * `registerRoutes` and never touch this file.
 */

import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ApiError, badRequest, notFound } from "./http/errors.ts";import { MethodNotAllowed, Router, type RouteResult } from "./http/router.ts";
import { enforceDefaultDeny } from "./http/auth-policy.ts";
import { buildOpenApiDocument } from "./http/openapi.ts";
import { parseCookies } from "./http/cookies.ts";
import type { AppContext, RequestContext } from "./http/context.ts";
import { DEFAULT_LOGIN_LOCKOUT, type AppConfig } from "./config.ts";
import type { Repository } from "./db/repository.ts";
import type { PushTokenStore } from "./push/store.ts";
import { InMemoryPushTokenStore } from "./push/store.ts";
import { EventBus } from "./events/bus.ts";
import { AlertEvaluator } from "./observability/alerts.ts";
import { MetricsRegistry } from "./observability/metrics.ts";
import { emitOtelSpan } from "./observability/otel.ts";
import type { PairingDeps } from "./pairing/service.ts";
import type { StepUpVerifier } from "./approvals/service.ts";
import { LoginLockout, repositoryLoginLockoutStore } from "./auth/lockout.ts";
import { createApprovalStepUpLockout } from "./approvals/stepup-lockout.ts";
import { registerRoutes } from "./routes.ts";
import { registerDesktopEvidenceRoutes } from "./desktop-evidence/routes.ts";
import { registerDiscoveryRoutes } from "./discovery/routes.ts";
import { createStaticHandler } from "./static.ts";

const MAX_BODY_BYTES = 8 * 1024 * 1024;

export interface CreateAppOptions {
  config: AppConfig;
  repo: Repository;
  events?: EventBus;
  now?: () => Date;
  /** Observability state; a fresh pair is created when not supplied. */
  metrics?: MetricsRegistry;
  alerts?: AlertEvaluator;
/** Mobile-pairing overrides used by tests and embedders; production uses defaults. */
  pairing?: PairingDeps;
  /** Push-token registry; defaults to a process-local in-memory store. */
  pushTokens?: PushTokenStore;
  /** Optional stronger step-up proof verifier (see `AppContext`). */
  stepUpVerifier?: StepUpVerifier;
}

export interface ControlPlaneApp {
  ctx: AppContext;
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
}

interface ParsedBody {
  body: unknown;
  /** Exact bytes as received — the only safe input to a provider HMAC check. */
  rawBody: string | undefined;
}

async function readBody(req: IncomingMessage): Promise<ParsedBody> {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") {
    return { body: undefined, rawBody: undefined };
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += buffer.byteLength;
    if (size > MAX_BODY_BYTES) {
      throw new ApiError(413, "payload_too_large", "Request body exceeds 8 MB");
    }
    chunks.push(buffer);
  }
  if (chunks.length === 0) return { body: undefined, rawBody: undefined };
  // Capture the raw bytes BEFORE trimming. Stripe and Razorpay sign the exact
  // payload they sent, so a re-serialised `body` will never verify.
  const rawBody = Buffer.concat(chunks).toString("utf8");
  const text = rawBody.trim();
  if (text.length === 0) return { body: undefined, rawBody };
  const contentType = String(req.headers["content-type"] ?? "");
  if (contentType.includes("application/x-www-form-urlencoded")) {
    return { body: Object.fromEntries(new URLSearchParams(text)), rawBody };
  }
  try {
    return { body: JSON.parse(text) as unknown, rawBody };
  } catch {
    throw new ApiError(400, "invalid_json", "Request body is not valid JSON");
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body ?? null);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

export function createApp(options: CreateAppOptions): ControlPlaneApp {
  const events = options.events ?? new EventBus();
  const now = options.now ?? (() => new Date());
  const router = new Router();
  const metrics = options.metrics ?? new MetricsRegistry();
  const alerts = options.alerts ?? new AlertEvaluator();
const ctx: AppContext = {
    config: options.config,
    repo: options.repo,
    events,
    router,
    now,
    metrics,
    alerts,
    pairing: options.pairing,
    pushTokens: options.pushTokens ?? new InMemoryPushTokenStore(),
    stepUpVerifier: options.stepUpVerifier,
    loginLockout: new LoginLockout(
      options.config.loginLockout ?? DEFAULT_LOGIN_LOCKOUT,
      { store: repositoryLoginLockoutStore(options.repo) },
    ),
    approvalStepUpLockout: createApprovalStepUpLockout(options.config, options.repo),
  };
  const staticFiles = options.config.staticDir ? createStaticHandler(options.config.staticDir) : null;
  registerRoutes(router, ctx);
  registerDesktopEvidenceRoutes(router, ctx);
  // Public deployment discovery, alongside the OpenAPI schema: a description
  // of the API on purpose, never data from it, no session required.
  registerDiscoveryRoutes(router, ctx);
  // The published schema is built from the live table, after every slice has
  // registered, so it describes the server that is answering. It is public on
  // purpose: it is a description of the API, not data from it, and an
  // integrator who cannot read it cannot generate a client.
  router.get("/api/v1/openapi.json", async () => ({
    status: 200,
    body: buildOpenApiDocument(router.describe()),
    headers: { "cache-control": "public, max-age=300" },
  }));

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const startedAt = Date.now();
    const requestId = randomUUID();
    // Record exactly once, on whichever exit path runs first. The label is the
    // matched route pattern (or "unmatched"), never the raw path, so ids and
    // attacker-chosen URLs cannot grow the series space. Metrics must never
    // break a request, hence the swallow.
    let routePattern = "unmatched";
    let recorded = false;
    let requestCtx: RequestContext | undefined;
    const recordRequest = (): void => {
      if (recorded) return;
      recorded = true;
      try {
        const workspaceId = requestCtx?.metricsWorkspaceId;
        metrics.recordRequest({
          method: req.method ?? "GET",
          route: routePattern,
          status: res.statusCode,
          durationMs: Date.now() - startedAt,
          ...(workspaceId ? { workspaceId } : {}),
        });
        emitOtelSpan({
          method: req.method ?? "GET",
          route: routePattern,
          status: res.statusCode,
          durationMs: Date.now() - startedAt,
          requestId,
          traceparent: typeof req.headers.traceparent === "string" ? req.headers.traceparent : null,
        });
      } catch {
        // Observability is a passenger, never the driver.
      }
    };
    res.setHeader("x-request-id", requestId);
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("x-frame-options", "DENY");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("cache-control", "no-store");

    const origin = req.headers.origin;
    if (typeof origin === "string" && origin === options.config.corsOrigin) {
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("access-control-allow-credentials", "true");
      res.setHeader(
        "access-control-allow-headers",
        "content-type, authorization, x-dirgha-csrf, x-github-token, last-event-id, idempotency-key",
      );
      res.setHeader("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
      res.setHeader("vary", "origin");
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      recordRequest();
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    } catch {
      const error = badRequest("Malformed request URL or Host header");
      sendJson(res, error.status, error.toJSON());
      recordRequest();
      return;
    }
    let route: ReturnType<Router["match"]>;
    try {
      route = router.match(req.method ?? "GET", url.pathname);
    } catch (error) {
      if (error instanceof MethodNotAllowed) {
        sendJson(res, 405, { error: { code: error.code, message: error.message } });
        recordRequest();
        return;
      }
      recordRequest();
      throw error;
    }
    if (route) routePattern = route.pattern;

    try {
      if (!route) {
        if (staticFiles && staticFiles.handle(req, res, url.pathname)) return;
        throw notFound(`No route for ${req.method} ${url.pathname}`);
      }
      requestCtx = {
        ...ctx,
        req,
        res,
        method: req.method ?? "GET",
        pathname: url.pathname,
        params: route.params,
        query: Object.fromEntries(url.searchParams.entries()),
        ...(await readBody(req)),
        cookies: parseCookies(req.headers.cookie),
        requestId,
      };
      enforceDefaultDeny(requestCtx, req.method ?? "GET", route.pattern);
      const result: RouteResult = await route.handler(requestCtx);
      if (result instanceof Response) {
        const text = await result.text();
        res.writeHead(result.status, {
          "content-type": result.headers.get("content-type") ?? "application/json; charset=utf-8",
        });
        res.end(text);
        return;
      }
      if (result && typeof result === "object" && "body" in result) {
        sendJson(res, result.status ?? 200, result.body, result.headers ?? {});
        return;
      }
      if (!res.writableEnded) {
        res.writeHead(204);
        res.end();
      }
    } catch (error) {
      if (error instanceof ApiError) {
        if (!res.writableEnded) sendJson(res, error.status, error.toJSON(), error.headers ?? {});
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      if (process.env.DIRGHA_CP_DEBUG === "1") {
        process.stderr.write(`[control-plane] ${req.method} ${url.pathname} failed: ${message}\n`);
      }
      if (!res.writableEnded) {
        sendJson(res, 500, { error: { code: "internal_error", message: "Internal server error" } });
      }
    } finally {
      recordRequest();
      if (process.env.DIRGHA_CP_DEBUG === "1") {
        process.stderr.write(
          `[control-plane] ${req.method} ${url.pathname} ${res.statusCode} ${Date.now() - startedAt}ms\n`,
        );
      }
    }
  };

  return { ctx, handle };
}
