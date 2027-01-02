/**
 * Local reverse-proxy server for the Dirgha Agent Gateway.
 * Intercepts tool calls from Anthropic- and OpenAI-wire agents, routing them
 * through the Lokahi WebAssembly gate before execution.
 */

import * as http from "node:http";
import { readFileSync } from "node:fs";
import {
  DEFAULT_HEADERS_TIMEOUT_MS,
  DEFAULT_MAX_BODY_BYTES,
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
  type GatewayProviderRuntime,
  type GatewayWire,
  type ProxyContext,
} from "./upstream-proxy.js";
import {
  INJECTION_ACTION_ENV,
  parseInjectionAction,
  type InjectionAction,
} from "./hardening/injection.js";
import {
  parseResponseInjectionAction,
  RESPONSE_INJECTION_ACTION_ENV,
  type ResponseInjectionAction,
} from "./hardening/response-injection.js";
import {
  CREDENTIAL_ENVIRONMENT_ENV,
  hasResolvableCredential,
  parseProviderCredentialMaps,
  providerCredentialMapsFromEnv,
  type ProviderCredentialConfig,
} from "./hardening/credentials.js";
import {
  modelRoutingFromEnv,
  parseModelRoutingConfig,
  validateModelRoutingProviders,
  type ModelRoutingConfig,
} from "./hardening/model-routing.js";
import { resolveRequestId } from "./observability/trace.js";
import {
  GatewayKeyAuthenticator,
  gatewayKeyAuthFromEnv,
  type GatewayKeyConfig,
} from "./keyAuth.js";
import {
  budgetDbPathFromEnv,
  budgetPolicyFromEnv,
  createGatewayInstrumentation,
  priceTableFromEnv,
  renderGatewayMetrics,
  type GatewayInstrumentation,
} from "./observability/instrumentation.js";
import type { BudgetPolicy, TenantLimit } from "./observability/budget.js";
import type { ModelPriceTable } from "./observability/prices.js";

export interface GatewayProviderDefinition {
  wire: GatewayWire;
  baseUrl: string;
  fallbackBaseUrls?: string[];
}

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
  /** Named multi-key configs (SHA-256 hashes + tenant binding); also from `DIRGHA_GATEWAY_KEYS`. */
  keys?: readonly GatewayKeyConfig[];
  /** Pre-built multi-key authenticator (overrides `keys` / env). */
  keyAuthenticator?: GatewayKeyAuthenticator;
  /** SQLite file path for durable atomic tenant budgets; also from `DIRGHA_GATEWAY_BUDGET_DB`. */
  budgetDbPath?: string;
  /** TTL for in-flight durable budget reservations (default 120_000 ms). */
  budgetReservationTtlMs?: number;
  /** SQLite busy_timeout for durable budget transactions (default 5000 ms). */
  budgetBusyTimeoutMs?: number;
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
  /** Named upstream providers (id -> wire + base URLs) for model-aware routing. */
  providers?: Record<string, GatewayProviderDefinition>;
  /** Per-provider named credential maps (see `hardening/credentials.ts`). */
  credentialMaps?: Record<string, ProviderCredentialConfig>;
  /** Environment name for credential selection; also `DIRGHA_GATEWAY_CREDENTIAL_ENV`. */
  credentialEnvironment?: string;
  /** Model-aware routing table; also parsed from `DIRGHA_MODEL_ROUTING`. */
  modelRouting?: ModelRoutingConfig;
  /** Inbound prompt-injection action; also parsed from `DIRGHA_GATEWAY_INJECTION_ACTION`. */
  injectionAction?: InjectionAction;
  /** Response-side injection action; also from `DIRGHA_GATEWAY_RESPONSE_INJECTION_ACTION`. */
  responseInjectionAction?: ResponseInjectionAction;
  /** Ask OpenAI streaming upstreams for usage (`stream_options.include_usage`). */
  requestStreamUsage?: boolean;
}

/** Environment variable enabling outbound `stream_options.include_usage` requests. */
export const REQUEST_STREAM_USAGE_ENV = "DIRGHA_GATEWAY_REQUEST_STREAM_USAGE";

/** Package version reported by `/health`, read once from package.json. */
export const GATEWAY_VERSION: string = (() => {
  try {
    const raw = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

function parseStreamUsageRequest(raw: string | undefined): boolean {
  if (!raw) return false;
  const value = raw.trim().toLowerCase();
  if (value === "1" || value === "true" || value === "on") return true;
  if (value === "0" || value === "false" || value === "off") return false;
  throw new Error(`${REQUEST_STREAM_USAGE_ENV} must be a boolean (1/true/on or 0/false/off).`);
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

/**
 * Drain a request body that was rejected before it was read. The response is
 * sent first; keeping the socket readable until the client finishes writing
 * avoids the reset (EPIPE/ECONNRESET) an early close causes mid-upload.
 * Bounded so an endless upload still gets cut off.
 */
function drainRejectedRequest(req: http.IncomingMessage): void {
  const cap = 2 * DEFAULT_MAX_BODY_BYTES;
  let drained = 0;
  req.on("data", (chunk: Buffer) => {
    drained += chunk.length;
    if (drained > cap) req.destroy();
  });
  req.resume();
}

export function startGatewayServer(options: GatewayServerOptions = {}): http.Server {
  const port = options.port ?? parseInt(process.env.DIRGHA_GATEWAY_PORT || "8080", 10);
  const host = options.host || "127.0.0.1";
  const cwd = options.cwd || process.cwd();
  const anthropicBaseUrl = options.anthropicBaseUrl || process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com";
  const openaiBaseUrl = options.openaiBaseUrl || process.env.OPENAI_BASE_URL || "https://api.openai.com";
  const authToken = options.authToken || process.env.DIRGHA_GATEWAY_TOKEN || process.env.DIRGHA_GATEWAY_KEY;
  const keyAuth: GatewayKeyAuthenticator | undefined =
    options.keyAuthenticator ??
    (options.keys
      ? new GatewayKeyAuthenticator({ keys: options.keys, legacyToken: authToken })
      : process.env.DIRGHA_GATEWAY_KEYS
      ? gatewayKeyAuthFromEnv({
          DIRGHA_GATEWAY_KEYS: process.env.DIRGHA_GATEWAY_KEYS,
          ...(authToken ? { DIRGHA_GATEWAY_TOKEN: authToken } : {}),
        })
      : authToken
      ? new GatewayKeyAuthenticator({ keys: [], legacyToken: authToken })
      : undefined);
  const authRequired = Boolean(keyAuth?.enabled());
  if (!isLocalBinding(host) && !authRequired) {
    throw new Error("Non-loopback Gateway binds require DIRGHA_GATEWAY_KEYS, DIRGHA_GATEWAY_TOKEN, DIRGHA_GATEWAY_KEY, or an explicit authToken.");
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
  // Named upstream providers (defaults `anthropic`/`openai`, overridable and
  // extendable through `options.providers`) drive model-aware routing and
  // per-provider credential maps. Malformed config fails closed at startup.
  const defaultAnthropicFallbacks =
    options.anthropicBaseUrls ?? parseFallbackList(process.env.DIRGHA_ANTHROPIC_FALLBACK_URLS);
  const defaultOpenAIFallbacks =
    options.openaiBaseUrls ?? parseFallbackList(process.env.DIRGHA_OPENAI_FALLBACK_URLS);
  const providerDefinitions: Record<string, GatewayProviderDefinition> = {
    anthropic: {
      wire: "anthropic" as const,
      baseUrl: anthropicBaseUrl,
      fallbackBaseUrls: defaultAnthropicFallbacks,
    },
    openai: {
      wire: "openai" as const,
      baseUrl: openaiBaseUrl,
      fallbackBaseUrls: defaultOpenAIFallbacks,
    },
    ...(options.providers ?? {}),
  };
  const providerRuntimes = new Map<string, GatewayProviderRuntime>();
  for (const [id, definition] of Object.entries(providerDefinitions)) {
    if (definition.wire !== "anthropic" && definition.wire !== "openai") {
      throw new Error(`Gateway provider '${id}' must declare wire "anthropic" or "openai".`);
    }
    const providers = buildProviderList(
      definition.baseUrl,
      definition.fallbackBaseUrls ?? [],
    );
    if (providers.length === 0) {
      throw new Error(`Gateway provider '${id}' requires a baseUrl.`);
    }
    providerRuntimes.set(id, {
      id,
      wire: definition.wire,
      router: new ProviderRouter<http.IncomingMessage>({ ...routerOptions, providers }),
    });
  }
  const anthropicRouter = providerRuntimes.get("anthropic")?.router;
  const openaiRouter = providerRuntimes.get("openai")?.router;
  if (!anthropicRouter || !openaiRouter) {
    throw new Error("Gateway requires an 'anthropic' and an 'openai' provider definition.");
  }

  const injectionAction =
    options.injectionAction ?? parseInjectionAction(process.env[INJECTION_ACTION_ENV]);
  const responseInjectionAction =
    options.responseInjectionAction ?? parseResponseInjectionAction(process.env[RESPONSE_INJECTION_ACTION_ENV]);
  const credentialMaps = options.credentialMaps
    ? parseProviderCredentialMaps(options.credentialMaps)
    : providerCredentialMapsFromEnv();
  const credentialEnvironment =
    options.credentialEnvironment ?? process.env[CREDENTIAL_ENVIRONMENT_ENV];
  const modelRouting = options.modelRouting
    ? parseModelRoutingConfig(options.modelRouting)
    : modelRoutingFromEnv();
  if (modelRouting) {
    // Unknown providers in the routing table refuse startup (fail closed).
    validateModelRoutingProviders(modelRouting, providerDefinitions);
  }
  const requestStreamUsage =
    options.requestStreamUsage ?? parseStreamUsageRequest(process.env[REQUEST_STREAM_USAGE_ENV]);

  // Browser-origin requests require gateway auth whenever any same-wire
  // provider may have the gateway inject its own credential (env provider key
  // or a resolvable named credential).
  const mayInjectCredentialForWire = (wire: GatewayWire): boolean =>
    Object.entries(providerDefinitions).some(([id, definition]) => {
      if (definition.wire !== wire) return false;
      const credentialMap = credentialMaps?.[id];
      if (credentialMap) return hasResolvableCredential(credentialMap);
      if (id === "anthropic") return Boolean(process.env.ANTHROPIC_API_KEY);
      if (id === "openai") return Boolean(process.env.OPENAI_API_KEY);
      return false;
    });
  const mayInjectAnthropicCredential = mayInjectCredentialForWire("anthropic");
  const mayInjectOpenAICredential = mayInjectCredentialForWire("openai");

  // `*BaseUrls` accepts the full ordered list including the primary; dedupe
  // keeps a repeated primary from being attempted twice.
  const proxyContext: ProxyContext = {
    cwd,
    gatewayAuthConfigured: authRequired,
    anthropicRouter,
    openaiRouter,
    providers: providerRuntimes,
    ...(credentialMaps ? { credentialMaps } : {}),
    ...(modelRouting ? { modelRouting } : {}),
    injectionAction,
    responseInjectionAction,
    ...(credentialEnvironment ? { credentialEnvironment } : {}),
    requestStreamUsage,
  };

  // Observability: metrics are always available; budget enforcement and the
  // persisted usage ledger are opt-in (options or env). Fail-closed config
  // errors (malformed env JSON) propagate and abort startup rather than
  // silently disabling enforcement.
  const baseBudgetPolicy = options.budgets ?? budgetPolicyFromEnv();
  const keyLimitEntries: Array<[string, TenantLimit]> = (keyAuth?.configuredKeys() ?? [])
    .filter((entry): entry is GatewayKeyConfig & { limits: TenantLimit } => entry.limits !== undefined)
    .map((entry) => [entry.tenant_id, entry.limits]);
  const effectiveBudgets: BudgetPolicy | undefined =
    baseBudgetPolicy || keyLimitEntries.length > 0
      ? {
          unknownTenant: baseBudgetPolicy?.unknownTenant ?? "deny",
          ...(baseBudgetPolicy?.defaultLimit ? { defaultLimit: baseBudgetPolicy.defaultLimit } : {}),
          tenants: {
            ...(baseBudgetPolicy?.tenants ?? {}),
            ...Object.fromEntries(keyLimitEntries),
          },
        }
      : undefined;

  const instrumentation: GatewayInstrumentation =
    options.instrumentation ??
    createGatewayInstrumentation({
      budgets: effectiveBudgets,
      budgetDbPath: options.budgetDbPath ?? budgetDbPathFromEnv(),
      reservationTtlMs: options.budgetReservationTtlMs,
      busyTimeoutMs: options.budgetBusyTimeoutMs,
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
        ((pathname === "/v1/messages" || pathname === "/secure-claude") && mayInjectAnthropicCredential) ||
        (pathname === "/v1/chat/completions" && mayInjectOpenAICredential);
      if (origin && !explicitlyAllowedOrigin && !authRequired && mayInjectProviderCredential) {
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
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, x-api-key, anthropic-version, x-dirgha-tenant, x-dirgha-team, x-dirgha-credential");

      // Request correlation id is echoed back so clients can correlate logs/ledger/metrics.
      const requestId = resolveRequestId(req.headers);
      const tenantHeader = req.headers["x-dirgha-tenant"];
      let tenant = (Array.isArray(tenantHeader) ? tenantHeader[0] : tenantHeader) || "default";
      res.setHeader("X-Request-Id", requestId);

      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      // Multi-key authentication (WP-C3): named keys bind tenant_id server-side
      // so x-dirgha-tenant cannot spoof another tenant. The legacy shared token
      // is verified against the socket peer address (req.socket.remoteAddress),
      // never request headers such as X-Forwarded-For, and refused off loopback.
      if (keyAuth && authRequired) {
        const authResult = keyAuth.authenticate(req.headers, {
          remoteAddress: req.socket?.remoteAddress,
        });
        if (!authResult.ok) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            error: "Unauthorized",
            code: authResult.reason,
            message:
              authResult.reason === "legacy_not_loopback"
                ? "Legacy DIRGHA_GATEWAY_TOKEN is accepted on loopback connections only; configure DIRGHA_GATEWAY_KEYS."
                : "Valid Bearer token or x-api-key required for Dirgha Enterprise Gateway.",
          }));
          return;
        }
        if (!authResult.legacy) {
          tenant = authResult.tenantId;
        }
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
            version: GATEWAY_VERSION,
            gate: "LOKAHI_WASM",
            auth_required: authRequired,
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
        if (!isLocalBinding(host) && !authRequired) {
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
        // Keep the connection open while draining the rejected upload: a
        // close/reset while the client is still writing surfaces as
        // EPIPE/ECONNRESET (seen on macOS). Draining is bounded so a runaway
        // upload cannot hold the connection open indefinitely.
        res.writeHead(413, {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        });
        drainRejectedRequest(req);
        res.end(body);
        return;
      }

      if (error instanceof RequestRejectedError) {
        const body = JSON.stringify({
          error: "Bad Request",
          code: error.code,
          message: error.message,
        });
        res.writeHead(error.status, {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        });
        drainRejectedRequest(req);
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

  server.on("close", () => {
    instrumentation.close?.();
  });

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
