/**
 * Local reverse-proxy server for the Dirgha Agent Gateway.
 * Intercepts tool calls from Anthropic- and OpenAI-wire agents, routing them
 * through the Lokahi WebAssembly gate before execution.
 */

import * as http from "node:http";
import {
  authenticateGatewayToken,
  DEFAULT_HEADERS_TIMEOUT_MS,
  DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_UPSTREAM_IDLE_TIMEOUT_MS,
  isHostAllowed,
  isLocalBinding,
  isOriginAllowed,
  parseHostAuthority,
  RequestRejectedError,
  validateRequestFraming,
  type HostLookup,
  type ParsedHost,
} from "./security.js";
import { redactError } from "./redaction.js";
import { ProviderRouter } from "./router.js";
import {
  handleAnthropicProxy,
  handleOpenAIProxy,
  PayloadTooLargeError,
  type ProxyContext,
} from "./upstream-proxy.js";
import { resolveRequestId } from "./observability/trace.js";
import {
  budgetPolicyFromEnv,
  createGatewayInstrumentation,
  priceTableFromEnv,
  renderGatewayMetrics,
  type GatewayInstrumentation,
} from "./observability/instrumentation.js";
import type { BudgetPolicy } from "./observability/budget.js";
import type { ModelPriceTable } from "./observability/prices.js";

export interface GatewayServerOptions {
  port?: number;
  host?: string;
  cwd?: string;
  anthropicBaseUrl?: string;
  openaiBaseUrl?: string;
  /** Full ordered provider base URLs including the primary (deduped). */
  anthropicBaseUrls?: string[];
  openaiBaseUrls?: string[];
  authToken?: string;
  allowedHosts?: string[];
  allowedOrigins?: string[];
  upstreamTimeoutMs?: number;
  providerMaxAttempts?: number;
  providerRetryBackoffMs?: number;
  /** Explicitly allow private-network upstreams; off by default. */
  allowPrivateUpstream?: boolean;
  /** Injectable DNS lookup for deterministic upstream validation tests. */
  upstreamLookup?: HostLookup;
  /** Per-tenant budgets/rate limits; also parsed from `DIRGHA_TENANT_BUDGETS`. */
  budgets?: BudgetPolicy;
  /** Model price table for cost estimation; also from `DIRGHA_MODEL_PRICES`. */
  priceTable?: ModelPriceTable;
  /** When set, persist a usage ledger to this JSONL file (bounded + rotated). */
  usageLedgerFile?: string;
  /** Pre-built instrumentation; overrides budgets/priceTable/env defaults. */
  instrumentation?: GatewayInstrumentation;
}

function parseFallbackList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw.split(",").map((entry) => entry.trim()).filter(Boolean);
}

function buildProviderList(primary: string, fallbacks: string[]): Array<{ id: string; baseUrl: string }> {
  const urls = [primary, ...fallbacks].filter((url, index, all) => url && all.indexOf(url) === index);
  return urls.map((baseUrl, index) => ({
    id: index === 0 ? "primary" : `fallback-${index}`,
    baseUrl,
  }));
}

export function startGatewayServer(options: GatewayServerOptions = {}): http.Server {
  const port = options.port ?? parseInt(process.env.DIRGHA_GATEWAY_PORT || "8080", 10);
  const host = options.host || "127.0.0.1";
  const cwd = options.cwd || process.cwd();
  const anthropicBaseUrl = options.anthropicBaseUrl || process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com";
  const openaiBaseUrl = options.openaiBaseUrl || process.env.OPENAI_BASE_URL || "https://api.openai.com";
  const authToken = options.authToken || process.env.DIRGHA_GATEWAY_TOKEN || process.env.DIRGHA_GATEWAY_KEY;
  if (!isLocalBinding(host) && !authToken) {
    throw new Error("Non-loopback Gateway binds require DIRGHA_GATEWAY_TOKEN, DIRGHA_GATEWAY_KEY, or an explicit authToken.");
  }
  const configuredAllowedHosts = (options.allowedHosts || [])
    .map(parseHostAuthority)
    .filter((entry): entry is ParsedHost => entry !== null);

  const timeoutMs = options.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_IDLE_TIMEOUT_MS;
  const routerOptions = {
    maxAttempts: options.providerMaxAttempts ?? 3,
    backoffMs: options.providerRetryBackoffMs ?? 100,
    timeoutMs,
    allowPrivateNetwork: options.allowPrivateUpstream,
    lookup: options.upstreamLookup,
  };
  const anthropicRouter = new ProviderRouter<http.IncomingMessage>({
    ...routerOptions,
    providers: buildProviderList(
      anthropicBaseUrl,
      options.anthropicBaseUrls ?? parseFallbackList(process.env.DIRGHA_ANTHROPIC_FALLBACK_URLS),
    ),
  });
  const openaiRouter = new ProviderRouter<http.IncomingMessage>({
    ...routerOptions,
    providers: buildProviderList(
      openaiBaseUrl,
      options.openaiBaseUrls ?? parseFallbackList(process.env.DIRGHA_OPENAI_FALLBACK_URLS),
    ),
  });
  // `*BaseUrls` accepts the full ordered list including the primary; dedupe
  // keeps a repeated primary from being attempted twice.
  const proxyContext: ProxyContext = {
    cwd,
    gatewayAuthConfigured: Boolean(authToken),
    anthropicRouter,
    openaiRouter,
  };

  // Observability: metrics are always available; budget enforcement and the
  // persisted usage ledger are opt-in (options or env). Fail-closed config
  // errors (malformed env JSON) propagate and abort startup rather than
  // silently disabling enforcement.
  const instrumentation: GatewayInstrumentation =
    options.instrumentation ??
    createGatewayInstrumentation({
      budgets: options.budgets ?? budgetPolicyFromEnv(),
      priceTable: options.priceTable ?? priceTableFromEnv(),
      ledgerFile: options.usageLedgerFile,
    });

  const server = http.createServer(async (req, res) => {
    try {
      validateRequestFraming(req);

      // WHATWG URL rather than the deprecated url.parse (DEP0169). Only the path
      // is used; req.url is a path, so the base is a placeholder.
      const pathname = new URL(req.url || "/", "http://gateway.local").pathname || "/";
      const origin = req.headers.origin;

      if (!isHostAllowed(req.headers.host, host, configuredAllowedHosts)) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Forbidden", message: "Untrusted Host rejected by Dirgha Gateway." }));
        return;
      }

      const explicitlyAllowedOrigin = Boolean(origin && options.allowedOrigins?.includes(origin));
      if (origin && !explicitlyAllowedOrigin && !isOriginAllowed(origin, options.allowedOrigins)) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Forbidden", message: "Untrusted Origin rejected by Dirgha Gateway." }));
        return;
      }

      const mayInjectProviderCredential =
        ((pathname === "/v1/messages" || pathname === "/secure-claude") && Boolean(process.env.ANTHROPIC_API_KEY)) ||
        (pathname === "/v1/chat/completions" && Boolean(process.env.OPENAI_API_KEY));
      if (origin && !explicitlyAllowedOrigin && !authToken && mayInjectProviderCredential) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          error: "Forbidden",
          message: "Browser Origin requests require gateway authentication when provider credentials are configured.",
        }));
        return;
      }

      if (origin) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
      }
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, x-api-key, anthropic-version, x-dirgha-tenant, x-dirgha-team");

      // Request correlation and tenant identity for observability. The request
      // id is echoed back so a client can correlate logs/ledger/metrics.
      const requestId = resolveRequestId(req.headers);
      const tenantHeader = req.headers["x-dirgha-tenant"];
      const tenant = (Array.isArray(tenantHeader) ? tenantHeader[0] : tenantHeader) || "default";
      res.setHeader("X-Request-Id", requestId);

      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      // Authentication verification (if DIRGHA_GATEWAY_TOKEN / authToken configured)
      if (authToken && !authenticateGatewayToken(req.headers, authToken)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          error: "Unauthorized",
          message: "Valid Bearer token or x-api-key required for Dirgha Enterprise Gateway.",
        }));
        return;
      }

      // Health details include local paths and are authenticated on remote binds.
      if (pathname === "/health" || pathname === "/v1/health") {
        const healthTenant = tenant;
        const team = (req.headers["x-dirgha-team"] as string) || "engineering";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            status: "ok",
            service: "Dirgha Agent Gateway",
            version: "2.1.2",
            gate: "LOKAHI_WASM",
            auth_required: Boolean(authToken),
            tenant: healthTenant,
            team,
            host,
            port,
            cwd: isLocalBinding(host) ? cwd : undefined,
          })
        );
        return;
      }

      // Prometheus text exposition of the in-memory metrics + tenant budgets.
      // Redacted (no prompts, keys, or headers); restricted to loopback or
      // authenticated binds to avoid leaking tenant/model usage externally.
      if (pathname === "/metrics" && req.method === "GET") {
        if (!isLocalBinding(host) && !authToken) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Forbidden", message: "Metrics require loopback or gateway authentication." }));
          return;
        }
        const body = renderGatewayMetrics(instrumentation);
        res.writeHead(200, {
          "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
          "Content-Length": Buffer.byteLength(body),
        });
        res.end(body);
        return;
      }

      // Anthropic wire endpoint (/v1/messages or /secure-claude)
      if ((pathname === "/v1/messages" || pathname === "/secure-claude") && req.method === "POST") {
        await handleAnthropicProxy(req, res, { ...proxyContext, tenant, requestId, instrumentation });
        return;
      }

      // OpenAI wire endpoint (/v1/chat/completions)
      if (pathname === "/v1/chat/completions" && req.method === "POST") {
        await handleOpenAIProxy(req, res, { ...proxyContext, tenant, requestId, instrumentation });
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: "Not Found",
          message: `Endpoint ${pathname} not recognized by Dirgha Agent Gateway.`,
        })
      );
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }

      if (error instanceof PayloadTooLargeError ||
        (error instanceof RequestRejectedError && error.status === 413)) {
        const body = JSON.stringify({
          error: "Payload Too Large",
          message: error.message,
        });
        res.shouldKeepAlive = false;
        res.writeHead(413, {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          Connection: "close",
        });
        res.once("finish", () => req.destroy());
        res.end(body);
        return;
      }

      if (error instanceof RequestRejectedError) {
        const body = JSON.stringify({
          error: "Bad Request",
          code: error.code,
          message: error.message,
        });
        res.shouldKeepAlive = false;
        res.writeHead(error.status, {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          Connection: "close",
        });
        res.once("finish", () => req.destroy());
        res.end(body);
        return;
      }

      if (req.aborted || res.destroyed) return;
      console.error(`[DIRGHA GATEWAY] Request failed: ${redactError(error)}`);
      const body = JSON.stringify({
        error: "Gateway Request Failed",
        message: "The gateway could not process this request.",
      });
      res.writeHead(500, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body),
      });
      res.end(body);
    }
  });

  // Slowloris and hung-connection defenses: bound header/request/idle times.
  server.headersTimeout = DEFAULT_HEADERS_TIMEOUT_MS;
  server.requestTimeout = DEFAULT_REQUEST_TIMEOUT_MS;
  server.keepAliveTimeout = DEFAULT_KEEP_ALIVE_TIMEOUT_MS;
  server.maxHeadersCount = 100;

  server.listen(port, host, () => {
    console.log(`\n======================================================`);
    console.log(`🛡️  Dirgha Agent Gateway active on http://${host}:${port}`);
    console.log(`🔒 Fail-Closed Gate: Lokahi WebAssembly ("Silence = Refusal")`);
    console.log(`📍 Anthropic Wire Gateway: http://${host}:${port}/v1/messages`);
    console.log(`📍 OpenAI Wire Gateway: http://${host}:${port}/v1/chat/completions`);
    console.log(`======================================================\n`);
  });

  return server;
}
