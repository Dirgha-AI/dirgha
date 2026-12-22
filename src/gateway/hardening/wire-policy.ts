/**
 * Per-request wire policy for the gateway proxy: injection-policy
 * application, model-aware provider routing, named-credential selection, and
 * sanitized upstream error responses. Kept separate from `upstream-proxy.ts`
 * so the wire handlers stay small and the policy is unit-testable.
 */

import * as http from "node:http";
import { redactError } from "../redaction.js";
import { ProviderRouter, ProviderRouterError } from "../router.js";
import {
  recordCompletedRequest,
  type GatewayInstrumentation,
} from "../observability/instrumentation.js";
import {
  applyInjectionActionToPayload,
  type InjectionAction,
  type InjectionFinding,
  type InjectionPolicyResult,
} from "./injection.js";
import {
  RESPONSE_INJECTION_HEADER,
  type ResponseInjectionAction,
  type ResponseWire,
} from "./response-injection.js";
import {
  ProviderCredentialError,
  selectProviderCredential,
  type ProviderCredentialConfig,
} from "./credentials.js";
import {
  ModelRoutingError,
  resolveModelRoute,
  type ModelRoutingConfig,
} from "./model-routing.js";

export type GatewayWire = "anthropic" | "openai";

export interface GatewayProviderRuntime {
  id: string;
  wire: GatewayWire;
  router: ProviderRouter<http.IncomingMessage>;
}

export interface ProxyContext {
  cwd: string;
  gatewayAuthConfigured: boolean;
  anthropicRouter: ProviderRouter<http.IncomingMessage>;
  openaiRouter: ProviderRouter<http.IncomingMessage>;
  /** Tenant identity for budget/ledger/metrics (optional; `default` otherwise). */
  tenant?: string;
  /** Correlation id propagated from the request (optional). */
  requestId?: string;
  /** Bundled metrics + optional budgets/ledger (optional; no-op when absent). */
  instrumentation?: GatewayInstrumentation;
  /** Named upstream providers (id -> wire + router). */
  providers?: Map<string, GatewayProviderRuntime>;
  /** Per-provider named credential maps (id -> config). */
  credentialMaps?: Record<string, ProviderCredentialConfig>;
  /** Model-aware routing table; absent keeps legacy pass-through models. */
  modelRouting?: ModelRoutingConfig;
  /** Inbound prompt-injection action (default `log`). */
  injectionAction?: InjectionAction;
  /** Response-side (model-output) injection action (default `log`). */
  responseInjectionAction?: ResponseInjectionAction;
  /** Environment name for credential selection. */
  credentialEnvironment?: string;
  /** When true, ask OpenAI streaming upstreams for usage (`include_usage`). */
  requestStreamUsage?: boolean;
}

export interface UpstreamFailureGuard {
  isSettled(): boolean;
  complete(): void;
  fail(error: string, message: string, options?: { status?: number; headers?: Record<string, string> }): void;
}

export function createUpstreamFailureGuard(res: http.ServerResponse): UpstreamFailureGuard {
  let settled = false;
  return {
    isSettled: () => settled,
    complete: () => { settled = true; },
    fail(error, message, options = {}) {
      if (settled) return;
      settled = true;
      if (res.destroyed || res.writableEnded || res.headersSent) return;
      const body = JSON.stringify({ error, message });
      try {
        res.writeHead(options.status ?? 502, {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          ...(options.headers ?? {}),
        });
        res.end(body);
      } catch {
        if (!res.destroyed) res.destroy();
      }
    },
  };
}

function isTimeoutFailure(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const message = current instanceof Error ? current.message : "";
    const code = (current as { code?: unknown }).code;
    if (/timed out|timeout/i.test(message) || code === "ETIMEDOUT" || code === "ESOCKETTIMEDOUT") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function mapUpstreamErrorStatus(status: number, upstreamRes: http.IncomingMessage): {
  status: number;
  error: string;
  message: string;
  headers?: Record<string, string>;
} {
  if (status === 429) {
    const retryAfter = upstreamRes.headers["retry-after"];
    const headers = typeof retryAfter === "string" && /^\d{1,4}$/.test(retryAfter.trim())
      ? { "Retry-After": retryAfter.trim() }
      : undefined;
    return {
      status: 429,
      error: "Upstream Rate Limited",
      message: "The upstream provider rate-limited the request.",
      ...(headers ? { headers } : {}),
    };
  }
  if (status >= 500) {
    return {
      status: 502,
      error: "Upstream Server Error",
      message: "The upstream provider returned a server error.",
    };
  }
  return {
    status: 502,
    error: "Upstream Rejected Request",
    message: "The upstream provider rejected the request.",
  };
}

export function respondUpstreamStatus(
  status: number,
  upstreamRes: http.IncomingMessage,
  failure: UpstreamFailureGuard,
): void {
  const mapped = mapUpstreamErrorStatus(status, upstreamRes);
  console.warn(`[DIRGHA GATEWAY] Upstream returned HTTP ${status}; refusing to forward its body.`);
  failure.fail(mapped.error, mapped.message, { status: mapped.status, headers: mapped.headers });
  if (!upstreamRes.destroyed) upstreamRes.destroy();
}

export function writeGatewayError(
  res: http.ServerResponse,
  status: number,
  error: string,
  message: string,
  headers?: Record<string, string>,
): void {
  if (res.destroyed || res.writableEnded || res.headersSent) return;
  const body = JSON.stringify({ error, message });
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
    ...(headers ?? {}),
  });
  res.end(body);
}

export function handleRouterFailure(error: unknown, res: http.ServerResponse, context: string): void {
  if (res.destroyed || res.writableEnded || res.headersSent) return;
  console.error(`[DIRGHA GATEWAY] ${context}: ${redactError(error)}`);
  if (error instanceof ProviderRouterError) {
    if (error.kind === "http_status" && error.statusCode === 429) {
      const retryAfter = error.retryAfter && /^\d{1,4}$/.test(error.retryAfter.trim())
        ? { "Retry-After": error.retryAfter.trim() }
        : undefined;
      writeGatewayError(
        res,
        429,
        "Upstream Rate Limited",
        "The upstream provider rate-limited the request.",
        retryAfter,
      );
      return;
    }
    if (error.kind === "http_status" && (error.statusCode ?? 0) >= 500) {
      writeGatewayError(res, 502, "Upstream Server Error", "The upstream provider returned a server error.");
      return;
    }
    if (error.kind === "no_healthy_provider") {
      writeGatewayError(res, 503, "Upstream Unavailable", "No healthy upstream provider is available.");
      return;
    }
    if (isTimeoutFailure(error)) {
      writeGatewayError(res, 504, "Upstream Timeout", "The upstream provider did not respond in time.");
      return;
    }
  }
  writeGatewayError(res, 502, "Upstream Proxy Error", "The gateway could not complete the upstream request.");
}

export function providerCredentialFromHeader(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value.length === 1 ? value[0] : "";
  return typeof value === "string" ? value : "";
}

export interface WireRouteDecision {
  providerId: string;
  router: ProviderRouter<http.IncomingMessage>;
  model: string;
}

export type WireRouteOutcome =
  | { ok: true; route: WireRouteDecision }
  | { ok: false; status: number; error: string; message: string; errorClass: string };

/**
 * Resolves the upstream provider and model for one wire request. Without a
 * routing table the wire's default provider and the requested model are used;
 * with a table the model routes to its target provider/model, and unknown
 * models, unknown providers, and cross-wire targets fail closed with a 400.
 */
export function resolveWireRoute(
  context: ProxyContext,
  wire: GatewayWire,
  requestedModel: string,
): WireRouteOutcome {
  const defaultRouter = wire === "anthropic" ? context.anthropicRouter : context.openaiRouter;
  const defaultRuntime = context.providers?.get(wire);
  const legacyRoute: WireRouteDecision = {
    providerId: defaultRuntime?.id ?? wire,
    router: defaultRuntime?.router ?? defaultRouter,
    model: requestedModel,
  };

  if (!context.modelRouting) return { ok: true, route: legacyRoute };

  let resolved;
  try {
    resolved = resolveModelRoute(context.modelRouting, requestedModel);
  } catch (error) {
    if (error instanceof ModelRoutingError) {
      return { ok: false, status: 400, error: "Unknown Model", message: error.message, errorClass: error.code };
    }
    throw error;
  }
  const runtime = context.providers?.get(resolved.provider);
  if (!runtime) {
    return {
      ok: false,
      status: 400,
      error: "Model Route Unavailable",
      message: `Model route target provider '${resolved.provider}' is not configured.`,
      errorClass: "unknown_provider",
    };
  }
  if (runtime.wire !== wire) {
    return {
      ok: false,
      status: 400,
      error: "Model Route Unsupported",
      message: `Model '${resolved.requestedModel}' routes to provider '${resolved.provider}' on the ${runtime.wire} wire; this endpoint serves the ${wire} wire.`,
      errorClass: "wire_mismatch",
    };
  }
  return {
    ok: true,
    route: { providerId: runtime.id, router: runtime.router, model: resolved.model },
  };
}

export type ProviderSecretOutcome =
  | { ok: true; secret: string; legacy: boolean }
  | { ok: false; error: string; message: string; errorClass: string };

/**
 * Resolves the upstream provider secret. When the provider has a named
 * credential map the documented selection rule applies (explicit
 * `x-dirgha-credential` name, then tenant/environment/default) and every
 * failure mode fails closed. Without a map the legacy env/caller-header
 * behaviour is preserved (`legacy: true`, empty `secret`).
 */
export function resolveProviderSecret(
  context: ProxyContext,
  providerId: string,
  req: http.IncomingMessage,
): ProviderSecretOutcome {
  const credentialMap = context.credentialMaps?.[providerId];
  if (!credentialMap) return { ok: true, secret: "", legacy: true };
  const requested = providerCredentialFromHeader(req.headers["x-dirgha-credential"]).trim();
  try {
    const resolved = selectProviderCredential(providerId, credentialMap, {
      tenant: context.tenant,
      environment: context.credentialEnvironment,
      ...(requested ? { requested } : {}),
    });
    return { ok: true, secret: resolved.secret, legacy: false };
  } catch (error) {
    if (error instanceof ProviderCredentialError) {
      // `error.message` names only the provider/credential, never the secret.
      return { ok: false, error: "Provider Credential Unavailable", message: error.message, errorClass: error.code };
    }
    throw error;
  }
}

/** Scans inbound messages and applies the configured action, logging rule ids only. */
export function applyInboundInjectionPolicy(
  context: ProxyContext,
  payload: Record<string, unknown>,
): InjectionPolicyResult {
  const action = context.injectionAction ?? "log";
  const result = applyInjectionActionToPayload(payload, action);
  if (result.findings.length > 0) {
    // Never log snippets or raw prompt text: rule ids and severities only.
    const summary = result.findings
      .map((finding) => `${finding.ruleId}[${finding.severity}]`)
      .join(", ");
    console.warn(`[DIRGHA GATEWAY] Prompt-injection findings (action=${action}): ${summary}`);
  }
  return result;
}

export interface ResponseInjectionPolicyResult {
  action: ResponseInjectionAction;
  findings: InjectionFinding[];
  ruleIds: string[];
  /** True when `block` is configured and the response must be refused. */
  blocked: boolean;
}

/**
 * Applies the configured action to response-side findings. `log` (default) is
 * non-invasive: the response is forwarded unchanged, rule ids are logged, and a
 * marker header is added when the response headers are still writable. `block`
 * leaves the decision to the caller (refuse the JSON body, or destroy the
 * stream), so detection is never silently dropped.
 */
export function applyResponseInjectionPolicy(
  context: ProxyContext,
  wire: ResponseWire,
  findings: InjectionFinding[],
  res?: http.ServerResponse,
): ResponseInjectionPolicyResult {
  const action = context.responseInjectionAction ?? "log";
  const ruleIds = [...new Set(findings.map((finding) => finding.ruleId))].sort();
  if (findings.length === 0) return { action, findings, ruleIds, blocked: false };

  // Never log snippets or raw model text: rule ids and severities only.
  const summary = findings
    .map((finding) => `${finding.ruleId}[${finding.severity}]`)
    .join(", ");
  console.warn(`[DIRGHA GATEWAY] Response-side injection findings (wire=${wire}, action=${action}): ${summary}`);

  if (res && !res.headersSent && !res.writableEnded && !res.destroyed) {
    res.setHeader(RESPONSE_INJECTION_HEADER, ruleIds.join(","));
  }
  return { action, findings, ruleIds, blocked: action === "block" };
}

/** Writes a refusal and records it in metrics/ledger with an error class. */
export function rejectWireRequest(
  context: ProxyContext,
  res: http.ServerResponse,
  provider: string,
  model: string,
  startedAt: number,
  status: number,
  error: string,
  message: string,
  errorClass: string,
): void {
  writeGatewayError(res, status, error, message);
  if (context.instrumentation) {
    recordCompletedRequest(context.instrumentation, {
      requestId: context.requestId || "unknown",
      tenant: context.tenant || "default",
      provider,
      model,
      promptTokens: 0,
      completionTokens: 0,
      latencyMs: Date.now() - startedAt,
      status,
      errorClass,
    });
  }
}
