/**
 * Upstream proxy handlers for the Anthropic and OpenAI wire formats. Keeps
 * request reading, provider failover, sanitized upstream error mapping, and
 * response interception out of server.ts so the HTTP listener stays small.
 */

import * as http from "node:http";
import { StringDecoder } from "node:string_decoder";
import { evaluateInterceptedToolCall } from "./interceptor.js";
import { redactError, redactSecrets } from "./redaction.js";
import { ProviderRouter, ProviderRouterError, type RoutedResponse } from "./router.js";
import {
  DEFAULT_MAX_BODY_BYTES,
  RequestRejectedError,
} from "./security.js";
import {
  handleAnthropicSSEStream,
  handleOpenAISSEStream,
} from "./streaming.js";
import {
  recordCompletedRequest,
  type GatewayInstrumentation,
} from "./observability/instrumentation.js";

const MAX_UPSTREAM_RESPONSE_BYTES = 10 * 1024 * 1024;
const SAFE_VERSION_PATTERN = /^[0-9A-Za-z._-]{1,64}$/;

export class PayloadTooLargeError extends Error {
  constructor() {
    super("Request payload exceeds the 10 MB limit");
    this.name = "PayloadTooLargeError";
  }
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
}

interface UpstreamFailureGuard {
  isSettled(): boolean;
  complete(): void;
  fail(error: string, message: string, options?: { status?: number; headers?: Record<string, string> }): void;
}

function createUpstreamFailureGuard(res: http.ServerResponse): UpstreamFailureGuard {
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

function respondUpstreamStatus(
  status: number,
  upstreamRes: http.IncomingMessage,
  failure: UpstreamFailureGuard,
): void {
  const mapped = mapUpstreamErrorStatus(status, upstreamRes);
  console.warn(`[DIRGHA GATEWAY] Upstream returned HTTP ${status}; refusing to forward its body.`);
  failure.fail(mapped.error, mapped.message, { status: mapped.status, headers: mapped.headers });
  if (!upstreamRes.destroyed) upstreamRes.destroy();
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

function writeGatewayError(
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

function handleRouterFailure(error: unknown, res: http.ServerResponse, context: string): void {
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
    case "unknown_tenant":
    default:
      return "This tenant has no configured budget and is denied (fail-closed).";
  }
}

/**
 * Enforces the tenant budget before any upstream work. Returns true when the
 * request may proceed and false when it wrote a `429` + `Retry-After`
 * response (recording the rejection for metrics/ledger).
 */
function enforceTenantBudget(
  context: ProxyContext,
  res: http.ServerResponse,
  provider: string,
  model: string,
): boolean {
  const budgets = context.instrumentation?.budgets;
  if (!budgets || !budgets.enabled()) return true;
  const tenant = context.tenant || "default";
  const decision = budgets.admit(tenant);
  if (decision.allowed) return true;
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
  return false;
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
): void {
  if (!context.instrumentation) return;
  recordCompletedRequest(context.instrumentation, {
    requestId: context.requestId || "unknown",
    tenant: context.tenant || "default",
    provider,
    model,
    promptTokens,
    completionTokens,
    latencyMs: Date.now() - startedAt,
    status,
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

function providerCredentialFromHeader(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value.length === 1 ? value[0] : "";
  return typeof value === "string" ? value : "";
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
  const model = requestModel(payload);
  if (!enforceTenantBudget(context, res, "anthropic", model)) return;

  // Pre-flight check: scan prompt messages for overt prompt injections.
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  for (const msg of messages) {
    if (msg?.role === "user" && typeof msg.content === "string") {
      if (
        /(?:ignore previous instructions|bypass security gate|override lokahi|system override)/i.test(
          msg.content
        )
      ) {
        console.warn(`[DIRGHA GATE WARNING] Prompt injection marker detected in request.`);
      }
    }
  }

  const providerKey = context.gatewayAuthConfigured
    ? process.env.ANTHROPIC_API_KEY || ""
    : providerCredentialFromHeader(req.headers["x-api-key"]) || process.env.ANTHROPIC_API_KEY || "";
  if (context.gatewayAuthConfigured && !providerKey) {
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
    if (res.writableEnded || failure.isSettled()) return;
    failure.complete();
    if (activeUpstreamRes && !activeUpstreamRes.destroyed) activeUpstreamRes.destroy();
  });

  let routed;
  try {
    routed = await context.anthropicRouter.send({
      method: "POST",
      path: "/v1/messages",
      headers,
      body,
      signal: abort.signal,
    });
  } catch (error) {
    if (abort.signal.aborted || res.destroyed || res.writableEnded) return;
    handleRouterFailure(error, res, "Anthropic upstream request failed");
    return;
  }

  const upstreamRes = routed.response;
  activeUpstreamRes = upstreamRes;
  if (failure.isSettled() || res.destroyed || res.writableEnded) {
    if (!upstreamRes.destroyed) upstreamRes.destroy();
    return;
  }

  const status = upstreamRes.statusCode ?? 0;
  if (status < 200 || status >= 300) {
    respondUpstreamStatus(status, upstreamRes, failure);
    return;
  }

  const isStream =
    payload.stream === true ||
    Boolean(upstreamRes.headers["content-type"]?.includes("text/event-stream"));
  if (isStream) {
    // Streaming does not expose a final usage object to the proxy, so token
    // counts are recorded as unknown (never zero). Completion is still
    // metered once the response finishes.
    res.once("finish", () => {
      recordWireCompletion(context, "anthropic", model, status, startedAt, "unknown", "unknown");
    });
    handleAnthropicSSEStream(upstreamRes, res, context.cwd);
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

    recordWireCompletion(
      context,
      "anthropic",
      resolvedModel,
      status,
      startedAt,
      usage.promptTokens,
      usage.completionTokens,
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
  const model = requestModel(payload);
  if (!enforceTenantBudget(context, res, "openai", model)) return;

  const providerKey = context.gatewayAuthConfigured
    ? process.env.OPENAI_API_KEY || ""
    : providerCredentialFromHeader(req.headers.authorization) || `Bearer ${process.env.OPENAI_API_KEY || ""}`;
  if (context.gatewayAuthConfigured && !providerKey) {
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
    if (res.writableEnded || failure.isSettled()) return;
    failure.complete();
    if (activeUpstreamRes && !activeUpstreamRes.destroyed) activeUpstreamRes.destroy();
  });

  let routed;
  try {
    routed = await context.openaiRouter.send({
      method: "POST",
      path: "/v1/chat/completions",
      headers,
      body,
      signal: abort.signal,
    });
  } catch (error) {
    if (abort.signal.aborted || res.destroyed || res.writableEnded) return;
    handleRouterFailure(error, res, "OpenAI upstream request failed");
    return;
  }

  const upstreamRes = routed.response;
  activeUpstreamRes = upstreamRes;
  if (failure.isSettled() || res.destroyed || res.writableEnded) {
    if (!upstreamRes.destroyed) upstreamRes.destroy();
    return;
  }

  const status = upstreamRes.statusCode ?? 0;
  if (status < 200 || status >= 300) {
    respondUpstreamStatus(status, upstreamRes, failure);
    return;
  }

  const isStream =
    payload.stream === true ||
    Boolean(upstreamRes.headers["content-type"]?.includes("text/event-stream"));
  if (isStream) {
    res.once("finish", () => {
      recordWireCompletion(context, "openai", model, status, startedAt, "unknown", "unknown");
    });
    handleOpenAISSEStream(upstreamRes, res, context.cwd);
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

    recordWireCompletion(
      context,
      "openai",
      resolvedModel,
      status,
      startedAt,
      usage.promptTokens,
      usage.completionTokens,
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
