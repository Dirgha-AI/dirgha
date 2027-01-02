/**
 * Upstream proxy handlers for the Anthropic and OpenAI wire formats. Keeps
 * request reading, provider failover, sanitized upstream error mapping, and
 * response interception out of server.ts so the HTTP listener stays small.
 */

import * as http from "node:http";
import { StringDecoder } from "node:string_decoder";
import { evaluateInterceptedToolCall } from "./interceptor.js";
import { redactError, redactSecrets } from "./redaction.js";
import {
  DEFAULT_MAX_BODY_BYTES,
  RequestRejectedError,
} from "./security.js";
import {
  handleAnthropicSSEStream,
  handleOpenAISSEStream,
} from "./streaming.js";
import { recordCompletedRequest } from "./observability/instrumentation.js";
import { estimateUsdCost } from "./observability/prices.js";
import { UNKNOWN_COST, type BudgetUsage } from "./observability/budget.js";
import {
  createStreamUsageCollector,
  withOpenAIStreamUsageRequest,
} from "./hardening/stream-usage.js";
import {
  applyInboundInjectionPolicy,
  applyResponseInjectionPolicy,
  createUpstreamFailureGuard,
  handleRouterFailure,
  providerCredentialFromHeader,
  rejectWireRequest,
  resolveProviderSecret,
  resolveWireRoute,
  respondUpstreamStatus,
  writeGatewayError,
  type ProxyContext,
  type UpstreamFailureGuard,
} from "./hardening/wire-policy.js";
import {
  createResponseInjectionWatcher,
  RESPONSE_INJECTION_SCAN_LIMIT_RULE,
  ResponseInjectionBlockedError,
  scanResponsePayload,
  type ResponseInjectionWatcher,
} from "./hardening/response-injection.js";
import type { InjectionFinding } from "./hardening/injection.js";

export type {
  GatewayProviderRuntime,
  GatewayWire,
  ProxyContext,
} from "./hardening/wire-policy.js";

const MAX_UPSTREAM_RESPONSE_BYTES = 10 * 1024 * 1024;
const SAFE_VERSION_PATTERN = /^[0-9A-Za-z._-]{1,64}$/;

export class PayloadTooLargeError extends Error {
  constructor() {
    super("Request payload exceeds the 10 MB limit");
    this.name = "PayloadTooLargeError";
  }
}

function readNonStreamingUpstream(
  upstreamRes: http.IncomingMessage,
  res: http.ServerResponse,
  failure: UpstreamFailureGuard,
  transform: (body: string) => { status: number; body: string },
): void {
  const decoder = new StringDecoder("utf8");
  const chunks: string[] = [];
  let responseBytes = 0;
  let upstreamEnded = false;

  function fail(error: string, message: string, detail?: unknown): void {
    if (detail !== undefined) {
      console.error(`[DIRGHA GATEWAY] ${redactSecrets(`${error}: ${redactError(detail)}`)}`);
    }
    failure.fail(error, message);
    if (!upstreamRes.destroyed) upstreamRes.destroy();
  }

  upstreamRes.on("data", (chunk: Buffer) => {
    if (failure.isSettled()) return;
    responseBytes += chunk.length;
    if (responseBytes > MAX_UPSTREAM_RESPONSE_BYTES) {
      fail("Upstream Response Rejected", "The upstream response exceeded the gateway limit.");
      return;
    }
    chunks.push(decoder.write(chunk));
  });

  upstreamRes.on("end", () => {
    upstreamEnded = true;
    if (failure.isSettled()) return;
    chunks.push(decoder.end());
    const responseBody = chunks.join("");
    try {
      const transformed = transform(responseBody);
      if (res.destroyed || res.writableEnded || res.headersSent) {
        failure.complete();
        return;
      }
      res.writeHead(transformed.status, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(transformed.body),
      });
      res.end(transformed.body);
      failure.complete();
    } catch (error) {
      console.error(`[DIRGHA GATEWAY] Upstream response rejected: ${redactError(error)}`);
      fail(
        "Upstream Response Rejected",
        "The gateway could not validate the upstream response; no tool calls were forwarded.",
      );
    }
  });

  upstreamRes.on("aborted", () => {
    if (!upstreamEnded) fail("Upstream Proxy Error", "The upstream response aborted before completion.");
  });
  upstreamRes.on("error", (error) => {
    if (!upstreamEnded) fail("Upstream Proxy Error", "The upstream request failed.", error);
  });
  upstreamRes.on("close", () => {
    if (!upstreamEnded) fail("Upstream Proxy Error", "The upstream response closed before completion.");
  });
}

function parseJsonObject(body: string): Record<string, any> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  return parsed as Record<string, any>;
}

function requestModel(payload: Record<string, any>): string {
  return typeof payload.model === "string" && payload.model.trim() !== "" ? payload.model : "unknown";
}

function budgetDenyMessage(reason: string): string {
  switch (reason) {
    case "rate_limited":
      return "The tenant has exceeded its request rate limit.";
    case "token_budget_exceeded":
      return "The tenant has exceeded its token budget.";
    case "cost_budget_exceeded":
      return "The tenant has exceeded its cost budget.";
    case "budget_store_busy":
      return "The durable budget store is temporarily busy; retry shortly.";
    case "unknown_tenant":
    default:
      return "This tenant has no configured budget and is denied (fail-closed).";
  }
}

interface BudgetLease {
  allowed: true;
  reservationId?: string;
  /** Settle with null on abort/upstream error so the reserved estimate is charged. */
  settleAbort: () => void;
  /** Mark reservation as settled by recordWireCompletion so close handlers do not double-charge. */
  markSettled: () => void;
}

type BudgetEnforcementResult = BudgetLease | { allowed: false };

function estimatePreFlightBudget(
  payload: Record<string, any>,
  bodyBytes: number,
  model: string,
  context: ProxyContext,
): { estimatedTokens: number; estimatedUsd: number | typeof UNKNOWN_COST } {
  const promptTokens = Math.max(1, Math.ceil(bodyBytes / 4));
  const rawMax = payload.max_tokens ?? payload.max_completion_tokens;
  const completionTokens =
    typeof rawMax === "number" && Number.isFinite(rawMax) && rawMax >= 0
      ? Math.floor(rawMax)
      : 1024;
  const priceTable = context.instrumentation?.priceTable;
  const estimatedUsd = priceTable
    ? estimateUsdCost(priceTable, model, promptTokens, completionTokens)
    : UNKNOWN_COST;
  return { estimatedTokens: promptTokens + completionTokens, estimatedUsd };
}

/**
 * Enforces the tenant budget before any upstream work. When a durable SQLite
 * `budgetStore` is configured, atomically reserves a slot + pre-flight estimate
 * (BEGIN IMMEDIATE) and returns a lease settled on completion or abort.
 */
function enforceTenantBudget(
  context: ProxyContext,
  res: http.ServerResponse,
  provider: string,
  model: string,
  payload: Record<string, any>,
  bodyBytes: number,
): BudgetEnforcementResult {
  const tenant = context.tenant || "default";
  const store = context.instrumentation?.budgetStore;
  if (store && store.enabled()) {
    const estimates = estimatePreFlightBudget(payload, bodyBytes, model, context);
    const decision = store.reserve(tenant, estimates);
    if (!decision.allowed) {
      const status = decision.reason === "budget_store_busy" ? 503 : 429;
      writeGatewayError(
        res,
        status,
        status === 503 ? "Budget Store Busy" : "Tenant Budget Exceeded",
        budgetDenyMessage(decision.reason),
        { "Retry-After": String(decision.retryAfterSec) },
      );
      if (context.instrumentation) {
        recordCompletedRequest(context.instrumentation, {
          requestId: context.requestId || "unknown",
          tenant,
          provider,
          model,
          promptTokens: 0,
          completionTokens: 0,
          latencyMs: 0,
          status,
          errorClass: decision.reason,
        });
      }
      return { allowed: false };
    }
    let settled = false;
    const reservationId = decision.reservationId;
    return {
      allowed: true,
      reservationId,
      settleAbort: () => {
        if (settled) return;
        settled = true;
        store.settle(reservationId, null as BudgetUsage | null);
      },
      markSettled: () => {
        settled = true;
      },
    };
  }

  const budgets = context.instrumentation?.budgets;
  if (!budgets || !budgets.enabled()) {
    return { allowed: true, settleAbort: () => {}, markSettled: () => {} };
  }
  const decision = budgets.admit(tenant);
  if (decision.allowed) {
    return { allowed: true, settleAbort: () => {}, markSettled: () => {} };
  }
  writeGatewayError(
    res,
    429,
    "Tenant Budget Exceeded",
    budgetDenyMessage(decision.reason),
    { "Retry-After": String(decision.retryAfterSec) },
  );
  if (context.instrumentation) {
    recordCompletedRequest(context.instrumentation, {
      requestId: context.requestId || "unknown",
      tenant,
      provider,
      model,
      promptTokens: 0,
      completionTokens: 0,
      latencyMs: 0,
      status: 429,
      errorClass: decision.reason,
    });
  }
  return { allowed: false };
}

type TokenCount = number | "unknown";

function recordWireCompletion(
  context: ProxyContext,
  provider: string,
  model: string,
  status: number,
  startedAt: number,
  promptTokens: TokenCount,
  completionTokens: TokenCount,
  errorClass?: string,
  budget?: BudgetLease,
): void {
  budget?.markSettled();
  if (!context.instrumentation) return;
  recordCompletedRequest(
    context.instrumentation,
    {
      requestId: context.requestId || "unknown",
      tenant: context.tenant || "default",
      provider,
      model,
      promptTokens,
      completionTokens,
      latencyMs: Date.now() - startedAt,
      status,
      ...(errorClass ? { errorClass } : {}),
    },
    budget?.reservationId ? { reservationId: budget.reservationId } : undefined,
  );
}

/**
 * Observes one parsed SSE event for response-side injection. Accumulated
 * scanning detects splits across any number of events; reaching the scan cap
 * is a synthetic `scan-limit` finding so `block` fails closed instead of
 * forwarding unscanned text. Under `log` the warning is emitted once and the
 * stream continues (documented limit).
 */
function scanStreamResponseEvent(
  context: ProxyContext,
  wire: "anthropic" | "openai",
  watcher: ResponseInjectionWatcher,
  parsed: unknown,
  truncation: { reported: boolean },
): void {
  const findings = watcher.observeEvent(parsed);
  let combined: InjectionFinding[] = findings;
  if (watcher.snapshot().truncated && !truncation.reported) {
    truncation.reported = true;
    const limitFinding: InjectionFinding = {
      ruleId: RESPONSE_INJECTION_SCAN_LIMIT_RULE,
      severity: "high",
      messageIndex: 0,
      role: "assistant",
      // Fixed label only; never raw model text.
      snippet: "response scan limit reached",
    };
    combined = [...findings, limitFinding];
  }
  if (combined.length === 0) return;
  const decision = applyResponseInjectionPolicy(context, wire, combined);
  if (decision.blocked) {
    throw new ResponseInjectionBlockedError(decision.ruleIds);
  }
}

/**
 * Flushes tool-argument accumulators that never received their terminating
 * event (cut stream, missing `content_block_stop`/`finish_reason`). Wired to
 * message_stop / [DONE] / end-of-stream by the streaming handlers.
 */
function scanStreamResponseFinish(
  context: ProxyContext,
  wire: "anthropic" | "openai",
  watcher: ResponseInjectionWatcher,
): void {
  const findings = watcher.finish();
  if (findings.length === 0) return;
  const decision = applyResponseInjectionPolicy(context, wire, findings);
  if (decision.blocked) {
    throw new ResponseInjectionBlockedError(decision.ruleIds);
  }
}

/**
 * Response-side scan for assembled JSON responses. Runs after tool-call
 * interception and before headers are written, so the marker header is always
 * available on the `log` path. Under `block` the model text is never forwarded.
 */
function applyResponseScan(
  context: ProxyContext,
  wire: "anthropic" | "openai",
  respData: Record<string, any>,
  res: http.ServerResponse,
): { blocked: boolean; ruleIds: string[] } {
  const findings = scanResponsePayload(wire, respData);
  if (findings.length === 0) return { blocked: false, ruleIds: [] };
  const decision = applyResponseInjectionPolicy(context, wire, findings, res);
  return { blocked: decision.blocked, ruleIds: decision.ruleIds };
}

/** Body returned instead of model output when response-side injection is blocked. */
function responseInjectionRefusal(ruleIds: string[]): string {
  return JSON.stringify({
    error: "Response Injection Detected",
    message:
      "The gateway refused a model response that matched prompt-injection rules; no model text was forwarded.",
    rules: ruleIds,
  });
}

function usageFromAnthropic(respData: any): {
  promptTokens: TokenCount;
  completionTokens: TokenCount;
  model: string;
} {
  const usage = respData?.usage ?? {};
  return {
    promptTokens: typeof usage.input_tokens === "number" ? usage.input_tokens : "unknown",
    completionTokens: typeof usage.output_tokens === "number" ? usage.output_tokens : "unknown",
    model: typeof respData?.model === "string" ? respData.model : "unknown",
  };
}

function usageFromOpenAI(respData: any): {
  promptTokens: TokenCount;
  completionTokens: TokenCount;
  model: string;
} {
  const usage = respData?.usage ?? {};
  return {
    promptTokens: typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : "unknown",
    completionTokens: typeof usage.completion_tokens === "number" ? usage.completion_tokens : "unknown",
    model: typeof respData?.model === "string" ? respData.model : "unknown",
  };
}

function attachClientDisconnect(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  abort: AbortController,
): void {
  const onAborted = (): void => {
    if (!res.writableEnded) abort.abort();
  };
  req.once("aborted", onAborted);
  res.once("close", onAborted);
}

/**
 * Handles reverse proxying for the Anthropic `/v1/messages` wire format.
 */
export async function handleAnthropicProxy(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  context: ProxyContext,
): Promise<void> {
  const body = await readRequestBody(req);
  const payload = parseJsonObject(body);
  if (!payload) {
    writeGatewayError(res, 400, "Malformed JSON body", "Request body must be a JSON object.");
    return;
  }
  const startedAt = Date.now();
  const requestedModel = requestModel(payload);

  // Inbound prompt-injection scan (system + user + tool_result text).
  const injection = applyInboundInjectionPolicy(context, payload);
  if (injection.blocked) {
    const ruleIds = [...new Set(injection.findings.map((finding) => finding.ruleId))].join(", ");
    rejectWireRequest(
      context,
      res,
      "anthropic",
      requestedModel,
      startedAt,
      400,
      "Prompt Injection Detected",
      `The request matched prompt-injection rules (${ruleIds}) and was refused by the gateway.`,
      "prompt_injection",
    );
    return;
  }
  if (injection.sanitised) res.setHeader("x-dirgha-injection-action", "sanitised");
  let activePayload = injection.sanitised ? injection.payload : payload;

  const routeOutcome = resolveWireRoute(context, "anthropic", requestedModel);
  if (!routeOutcome.ok) {
    rejectWireRequest(
      context,
      res,
      "anthropic",
      requestedModel,
      startedAt,
      routeOutcome.status,
      routeOutcome.error,
      routeOutcome.message,
      routeOutcome.errorClass,
    );
    return;
  }
  const route = routeOutcome.route;
  const model = route.model;
  if (context.modelRouting) activePayload = { ...activePayload, model };
  const bodyToSend = activePayload === payload ? body : JSON.stringify(activePayload);

  const budget = enforceTenantBudget(context, res, route.providerId, model, activePayload, Buffer.byteLength(bodyToSend));
  if (!budget.allowed) return;

  const credential = resolveProviderSecret(context, route.providerId, req);
  if (!credential.ok) {
    budget.settleAbort();
    rejectWireRequest(
      context,
      res,
      route.providerId,
      model,
      startedAt,
      503,
      credential.error,
      credential.message,
      credential.errorClass,
    );
    return;
  }
  const providerKey = credential.legacy
    ? context.gatewayAuthConfigured
      ? process.env.ANTHROPIC_API_KEY || ""
      : providerCredentialFromHeader(req.headers["x-api-key"]) || process.env.ANTHROPIC_API_KEY || ""
    : credential.secret;
  if (credential.legacy && context.gatewayAuthConfigured && !providerKey) {
    budget.settleAbort();
    writeGatewayError(res, 503, "Provider Credential Missing", "The gateway has no Anthropic provider credential configured.");
    return;
  }
  const requestedVersion = providerCredentialFromHeader(req.headers["anthropic-version"]);
  const anthropicVersion = SAFE_VERSION_PATTERN.test(requestedVersion) ? requestedVersion : "2023-06-01";
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "x-api-key": providerKey,
    "anthropic-version": anthropicVersion,
  };

  const failure = createUpstreamFailureGuard(res);
  const abort = new AbortController();
  attachClientDisconnect(req, res, abort);
  let activeUpstreamRes: http.IncomingMessage | undefined;

  res.once("close", () => {
    if (!res.writableEnded) budget.settleAbort();
    if (res.writableEnded || failure.isSettled()) return;
    failure.complete();
    if (activeUpstreamRes && !activeUpstreamRes.destroyed) activeUpstreamRes.destroy();
  });

  let routed;
  try {
    routed = await route.router.send({
      method: "POST",
      path: "/v1/messages",
      headers,
      body: bodyToSend,
      signal: abort.signal,
    });
  } catch (error) {
    budget.settleAbort();
    if (abort.signal.aborted || res.destroyed || res.writableEnded) return;
    handleRouterFailure(error, res, "Anthropic upstream request failed");
    return;
  }

  const upstreamRes = routed.response;
  activeUpstreamRes = upstreamRes;
  if (failure.isSettled() || res.destroyed || res.writableEnded) {
    budget.settleAbort();
    if (!upstreamRes.destroyed) upstreamRes.destroy();
    return;
  }

  const status = upstreamRes.statusCode ?? 0;
  if (status < 200 || status >= 300) {
    budget.settleAbort();
    respondUpstreamStatus(status, upstreamRes, failure);
    return;
  }

  const isStream =
    activePayload.stream === true ||
    Boolean(upstreamRes.headers["content-type"]?.includes("text/event-stream"));
  if (isStream) {
    // Streaming usage capture: when the upstream reports usage
    // (`message_start` input tokens / `message_delta` output tokens) real
    // counts are recorded; otherwise the ledger stays honestly `unknown`.
    const collector = createStreamUsageCollector("anthropic");
    const responseWatcher = createResponseInjectionWatcher("anthropic");
    const truncation = { reported: false };
    let blockedRecorded = false;
    res.once("finish", () => {
      if (blockedRecorded) return;
      const usage = collector.snapshot();
      recordWireCompletion(
        context,
        route.providerId,
        usage.model ?? model,
        status,
        startedAt,
        usage.promptTokens,
        usage.completionTokens,
        undefined,
        budget,
      );
    });
    handleAnthropicSSEStream(upstreamRes, res, context.cwd, {
      onParsedEvent: (parsed) => {
        collector.observe(parsed);
        scanStreamResponseEvent(context, "anthropic", responseWatcher, parsed, truncation);
      },
      onStreamFinish: () => scanStreamResponseFinish(context, "anthropic", responseWatcher),
      onResponseInjectionBlocked: ({ ruleIds, partialDelivered }) => {
        blockedRecorded = true;
        const usage = collector.snapshot();
        console.warn(
          `[DIRGHA GATEWAY] Response-side injection blocked anthropic stream (rules: ${ruleIds.join(", ")}; partial_content_delivered=${partialDelivered}).`,
        );
        recordWireCompletion(
          context,
          route.providerId,
          usage.model ?? model,
          502,
          startedAt,
          usage.promptTokens,
          usage.completionTokens,
          "response_injection",
          budget,
        );
      },
    });
    return;
  }

  readNonStreamingUpstream(upstreamRes, res, failure, (respBody) => {
    const respData = JSON.parse(respBody);
    const usage = usageFromAnthropic(respData);
    const resolvedModel = usage.model === "unknown" ? model : usage.model;

    // Intercept tool calls in Anthropic response.
    if (Array.isArray(respData.content)) {
      let withheld = false;
      respData.content = respData.content.filter((block: any) => {
        if (block.type !== "tool_use") return true;
        if (!block.input || typeof block.input !== "object" || Array.isArray(block.input)) {
          throw new Error("Anthropic tool input must be a JSON object.");
        }
        const check = evaluateInterceptedToolCall(block.name, block.input, context.cwd);
        if (check.allowed && !check.requiresApproval) {
          console.info(`✓ [GATE ALLOWED] Tool '${block.name}' verified safe.`);
          return true;
        }
        withheld = true;
        const reason = check.requiresApproval
          ? `${check.reason} Human approval is not available in the stateless gateway; call withheld.`
          : check.reason;
        console.warn(`🛑 [GATE BLOCKED] Refused tool '${block.name}': ${redactSecrets(reason)}`);
        return false;
      });
      if (withheld && !respData.content.some((block: any) => block.type === "tool_use")) {
        respData.stop_reason = "end_turn";
      }
    }

    const responseScan = applyResponseScan(context, "anthropic", respData, res);
    if (responseScan.blocked) {
      recordWireCompletion(
        context,
        route.providerId,
        resolvedModel,
        502,
        startedAt,
        usage.promptTokens,
        usage.completionTokens,
        "response_injection",
        budget,
      );
      return { status: 502, body: responseInjectionRefusal(responseScan.ruleIds) };
    }

    recordWireCompletion(
      context,
      route.providerId,
      resolvedModel,
      status,
      startedAt,
      usage.promptTokens,
      usage.completionTokens,
      undefined,
      budget,
    );

    return {
      status,
      body: JSON.stringify(respData),
    };
  });
}

/**
 * Handles reverse proxying for the OpenAI `/v1/chat/completions` wire format.
 */
export async function handleOpenAIProxy(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  context: ProxyContext,
): Promise<void> {
  const body = await readRequestBody(req);
  const payload = parseJsonObject(body);
  if (!payload) {
    writeGatewayError(res, 400, "Malformed JSON body", "Request body must be a JSON object.");
    return;
  }

  if (payload.n !== undefined && payload.n !== 1) {
    writeGatewayError(res, 400, "Unsupported completion count", "The gateway only supports n=1.");
    return;
  }
  const startedAt = Date.now();
  const requestedModel = requestModel(payload);

  // Inbound prompt-injection scan (system/user/tool message content).
  const injection = applyInboundInjectionPolicy(context, payload);
  if (injection.blocked) {
    const ruleIds = [...new Set(injection.findings.map((finding) => finding.ruleId))].join(", ");
    rejectWireRequest(
      context,
      res,
      "openai",
      requestedModel,
      startedAt,
      400,
      "Prompt Injection Detected",
      `The request matched prompt-injection rules (${ruleIds}) and was refused by the gateway.`,
      "prompt_injection",
    );
    return;
  }
  if (injection.sanitised) res.setHeader("x-dirgha-injection-action", "sanitised");
  let activePayload = injection.sanitised ? injection.payload : payload;

  const routeOutcome = resolveWireRoute(context, "openai", requestedModel);
  if (!routeOutcome.ok) {
    rejectWireRequest(
      context,
      res,
      "openai",
      requestedModel,
      startedAt,
      routeOutcome.status,
      routeOutcome.error,
      routeOutcome.message,
      routeOutcome.errorClass,
    );
    return;
  }
  const route = routeOutcome.route;
  const model = route.model;
  if (context.modelRouting) activePayload = { ...activePayload, model };
  activePayload = withOpenAIStreamUsageRequest(activePayload, context.requestStreamUsage === true);
  const bodyToSend = activePayload === payload ? body : JSON.stringify(activePayload);

  const budget = enforceTenantBudget(context, res, route.providerId, model, activePayload, Buffer.byteLength(bodyToSend));
  if (!budget.allowed) return;

  const credential = resolveProviderSecret(context, route.providerId, req);
  if (!credential.ok) {
    budget.settleAbort();
    rejectWireRequest(
      context,
      res,
      route.providerId,
      model,
      startedAt,
      503,
      credential.error,
      credential.message,
      credential.errorClass,
    );
    return;
  }
  const providerKey = credential.legacy
    ? context.gatewayAuthConfigured
      ? process.env.OPENAI_API_KEY || ""
      : providerCredentialFromHeader(req.headers.authorization) || `Bearer ${process.env.OPENAI_API_KEY || ""}`
    : credential.secret;
  if (credential.legacy && context.gatewayAuthConfigured && !providerKey) {
    budget.settleAbort();
    writeGatewayError(res, 503, "Provider Credential Missing", "The gateway has no OpenAI provider credential configured.");
    return;
  }
  const authorization = providerKey.toLowerCase().startsWith("bearer ") ? providerKey : `Bearer ${providerKey}`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: authorization,
  };

  const failure = createUpstreamFailureGuard(res);
  const abort = new AbortController();
  attachClientDisconnect(req, res, abort);
  let activeUpstreamRes: http.IncomingMessage | undefined;

  res.once("close", () => {
    if (!res.writableEnded) budget.settleAbort();
    if (res.writableEnded || failure.isSettled()) return;
    failure.complete();
    if (activeUpstreamRes && !activeUpstreamRes.destroyed) activeUpstreamRes.destroy();
  });

  let routed;
  try {
    routed = await route.router.send({
      method: "POST",
      path: "/v1/chat/completions",
      headers,
      body: bodyToSend,
      signal: abort.signal,
    });
  } catch (error) {
    budget.settleAbort();
    if (abort.signal.aborted || res.destroyed || res.writableEnded) return;
    handleRouterFailure(error, res, "OpenAI upstream request failed");
    return;
  }

  const upstreamRes = routed.response;
  activeUpstreamRes = upstreamRes;
  if (failure.isSettled() || res.destroyed || res.writableEnded) {
    budget.settleAbort();
    if (!upstreamRes.destroyed) upstreamRes.destroy();
    return;
  }

  const status = upstreamRes.statusCode ?? 0;
  if (status < 200 || status >= 300) {
    budget.settleAbort();
    respondUpstreamStatus(status, upstreamRes, failure);
    return;
  }

  const isStream =
    activePayload.stream === true ||
    Boolean(upstreamRes.headers["content-type"]?.includes("text/event-stream"));
  if (isStream) {
    // Streaming usage capture: when the upstream reports usage in the final
    // chunk (OpenAI `stream_options.include_usage`) real counts are recorded;
    // otherwise the ledger stays honestly `unknown`, never zero.
    const collector = createStreamUsageCollector("openai");
    const responseWatcher = createResponseInjectionWatcher("openai");
    const truncation = { reported: false };
    let blockedRecorded = false;
    res.once("finish", () => {
      if (blockedRecorded) return;
      const usage = collector.snapshot();
      recordWireCompletion(
        context,
        route.providerId,
        usage.model ?? model,
        status,
        startedAt,
        usage.promptTokens,
        usage.completionTokens,
        undefined,
        budget,
      );
    });
    handleOpenAISSEStream(upstreamRes, res, context.cwd, {
      onParsedEvent: (parsed) => {
        collector.observe(parsed);
        scanStreamResponseEvent(context, "openai", responseWatcher, parsed, truncation);
      },
      onStreamFinish: () => scanStreamResponseFinish(context, "openai", responseWatcher),
      onResponseInjectionBlocked: ({ ruleIds, partialDelivered }) => {
        blockedRecorded = true;
        const usage = collector.snapshot();
        console.warn(
          `[DIRGHA GATEWAY] Response-side injection blocked openai stream (rules: ${ruleIds.join(", ")}; partial_content_delivered=${partialDelivered}).`,
        );
        recordWireCompletion(
          context,
          route.providerId,
          usage.model ?? model,
          502,
          startedAt,
          usage.promptTokens,
          usage.completionTokens,
          "response_injection",
          budget,
        );
      },
    });
    return;
  }

  readNonStreamingUpstream(upstreamRes, res, failure, (respBody) => {
    const respData = JSON.parse(respBody);
    const usage = usageFromOpenAI(respData);
    const resolvedModel = usage.model === "unknown" ? model : usage.model;

    // Intercept tool calls in OpenAI format.
    const choices = respData.choices;
    if (!Array.isArray(choices) || choices.length > 1) {
      throw new Error("The gateway only supports a single OpenAI response choice.");
    }
    for (const choice of choices) {
      if (
        Object.prototype.hasOwnProperty.call(choice, "function_call") ||
        (choice.message && Object.prototype.hasOwnProperty.call(choice.message, "function_call")) ||
        choice.finish_reason === "function_call"
      ) {
        throw new Error("Legacy OpenAI function_call responses are not supported by the gate.");
      }
      if (
        choice.message &&
        Object.prototype.hasOwnProperty.call(choice.message, "tool_calls") &&
        !Array.isArray(choice.message.tool_calls)
      ) {
        throw new Error("OpenAI tool_calls must be an array.");
      }
      const toolCalls = choice.message?.tool_calls || [];
      const allowedCalls = toolCalls.filter((call: any) => {
        if (!call.function) return false;
        let parsedArgs: unknown;
        try {
          parsedArgs = JSON.parse(call.function.arguments || "{}");
        } catch {
          parsedArgs = null;
        }

        const check =
          parsedArgs && typeof parsedArgs === "object" && !Array.isArray(parsedArgs)
            ? evaluateInterceptedToolCall(
                call.function.name,
                parsedArgs as Record<string, unknown>,
                context.cwd
              )
            : {
                allowed: false,
                requiresApproval: false,
                reason: "Tool arguments must be a valid JSON object.",
                target: call.function.name,
              };

        if (check.allowed && !check.requiresApproval) {
          call.function.arguments = JSON.stringify(parsedArgs);
          console.info(`✓ [GATE ALLOWED] Tool '${call.function.name}' verified safe.`);
          return true;
        }
        const reason = check.requiresApproval
          ? `${check.reason} Human approval is not available in the stateless gateway; call withheld.`
          : check.reason;
        console.warn(`🛑 [GATE BLOCKED] Refused tool '${call.function.name}': ${redactSecrets(reason)}`);
        return false;
      });
      if (allowedCalls.length !== toolCalls.length && choice.message) {
        if (allowedCalls.length > 0) {
          choice.message.tool_calls = allowedCalls;
        } else {
          delete choice.message.tool_calls;
          if (choice.finish_reason === "tool_calls") choice.finish_reason = "stop";
        }
      }
    }

    const responseScan = applyResponseScan(context, "openai", respData, res);
    if (responseScan.blocked) {
      recordWireCompletion(
        context,
        route.providerId,
        resolvedModel,
        502,
        startedAt,
        usage.promptTokens,
        usage.completionTokens,
        "response_injection",
        budget,
      );
      return { status: 502, body: responseInjectionRefusal(responseScan.ruleIds) };
    }

    recordWireCompletion(
      context,
      route.providerId,
      resolvedModel,
      status,
      startedAt,
      usage.promptTokens,
      usage.completionTokens,
      undefined,
      budget,
    );

    return {
      status,
      body: JSON.stringify(respData),
    };
  });
}

/**
 * Reads a request body with a hard byte limit enforced before buffering the
 * next chunk. Multi-byte UTF-8 sequences split across chunks are preserved via
 * StringDecoder. Content-Length is checked up front to reject oversized
 * requests without waiting for the body.
 */
export function readRequestBody(
  req: http.IncomingMessage,
  maxBytes: number = DEFAULT_MAX_BODY_BYTES,
): Promise<string> {
  const contentLengthHeader = req.headers["content-length"];
  if (typeof contentLengthHeader === "string" && /^\d+$/.test(contentLengthHeader.trim())) {
    if (Number(contentLengthHeader.trim()) > maxBytes) {
      return Promise.reject(new PayloadTooLargeError());
    }
  }
  return new Promise((resolve, reject) => {
    const decoder = new StringDecoder("utf8");
    const chunks: string[] = [];
    let bytes = 0;
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > maxBytes) {
        settled = true;
        req.pause();
        reject(new PayloadTooLargeError());
        return;
      }
      chunks.push(decoder.write(chunk));
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      chunks.push(decoder.end());
      resolve(chunks.join(""));
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    req.on("aborted", () => {
      if (settled) return;
      settled = true;
      reject(new RequestRejectedError(400, "ClientAborted", "Request was aborted by the client."));
    });
  });
}
