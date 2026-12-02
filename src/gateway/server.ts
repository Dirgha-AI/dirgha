/**
 * Local reverse-proxy server for the Dirgha Agent Gateway.
 * Intercepts tool calls from Claude Code, Cursor, and OpenCode,
 * routing them through the LOKAHI WebAssembly gate before execution.
 */

import * as http from "node:http";
import * as https from "node:https";
import { isIP } from "node:net";
import { evaluateInterceptedToolCall } from "./interceptor.js";
import {
  handleAnthropicSSEStream,
  handleOpenAISSEStream,
} from "./streaming.js";

export interface GatewayServerOptions {
  port?: number;
  host?: string;
  cwd?: string;
  anthropicBaseUrl?: string;
  openaiBaseUrl?: string;
  authToken?: string;
  allowedHosts?: string[];
  allowedOrigins?: string[];
}

class PayloadTooLargeError extends Error {
  constructor() {
    super("Request payload exceeds the 10 MB limit");
    this.name = "PayloadTooLargeError";
  }
}

function isOriginAllowed(origin: string | undefined, allowedOrigins?: string[]): boolean {
  if (!origin) return true; // Direct non-browser CLI calls
  if (allowedOrigins && allowedOrigins.includes(origin)) return true;
  // Safe localhost and desktop embedded origins
  if (
    /^https?:\/\/localhost(:\d+)?$/.test(origin) ||
    /^https?:\/\/127\.0\.0\.1(:\d+)?$/.test(origin) ||
    origin === "tauri://localhost" ||
    origin === "http://tauri.localhost"
  ) {
    return true;
  }
  return false;
}

interface ParsedHost {
  hostname: string;
  port?: string;
}

function normalizeHostname(hostname: string): string {
  let normalized = hostname.trim().toLowerCase();
  if (normalized.startsWith("[") && normalized.endsWith("]")) {
    normalized = normalized.slice(1, -1);
  }
  if (isIP(normalized) === 6) {
    try {
      normalized = new URL(`http://[${normalized}]`).hostname.replace(/^\[|\]$/g, "");
    } catch {
      // Keep the original value; the caller will reject it if it is not allowlisted.
    }
  }
  return isIP(normalized) === 4 ? normalized : normalized.replace(/\.$/, "");
}

function parseHostAuthority(value: unknown): ParsedHost | null {
  if (typeof value !== "string" || !value || /[\s/@?#\\]/.test(value)) return null;
  try {
    const authority = isIP(value) === 6 ? `[${value}]` : value;
    const parsed = new URL(`http://${authority}`);
    if (!parsed.hostname || parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
      return null;
    }
    return {
      hostname: normalizeHostname(parsed.hostname),
      port: parsed.port || undefined,
    };
  } catch {
    return null;
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = normalizeHostname(hostname);
  if (normalized === "localhost" || normalized === "::1") return true;
  if (isIP(normalized) === 4) return normalized.startsWith("127.");
  return normalized.startsWith("::ffff:127.") || normalized === "::ffff:7f00:1";
}

function isLocalBinding(host: string): boolean {
  return isLoopbackHostname(host);
}

function isHostAllowed(
  hostHeader: string | undefined,
  bindHost: string,
  allowedHosts: ParsedHost[],
): boolean {
  const presented = parseHostAuthority(hostHeader);
  if (!presented) return false;
  if (isLocalBinding(bindHost) && isLoopbackHostname(presented.hostname)) return true;
  const bindAddress = parseHostAuthority(bindHost);
  const trustedHosts = bindAddress && bindAddress.hostname !== "0.0.0.0" && bindAddress.hostname !== "::"
    ? [...allowedHosts, bindAddress]
    : allowedHosts;
  return trustedHosts.some((allowed) =>
    allowed.hostname === presented.hostname &&
    (allowed.port === undefined || allowed.port === (presented.port || "80"))
  );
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

  const server = http.createServer(async (req, res) => {
    try {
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
        res.end(JSON.stringify({ error: "Forbidden", message: `Untrusted Origin '${origin}' rejected by Dirgha Gateway.` }));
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

      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      // Authentication verification (if DIRGHA_GATEWAY_TOKEN / authToken configured)
      if (authToken) {
        const authHeader = req.headers.authorization;
        const apiKeyHeader = req.headers["x-api-key"] as string;
        const bearerMatch = authHeader ? authHeader.replace(/^Bearer\s+/i, "").trim() : "";
        const presented = bearerMatch || apiKeyHeader;
        if (presented !== authToken) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            error: "Unauthorized",
            message: "Valid Bearer token or x-api-key required for Dirgha Enterprise Gateway.",
          }));
          return;
        }
      }

      // Health details include local paths and are authenticated on remote binds.
      if (pathname === "/health" || pathname === "/v1/health") {
        const tenant = (req.headers["x-dirgha-tenant"] as string) || "default";
        const team = (req.headers["x-dirgha-team"] as string) || "engineering";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            status: "ok",
            service: "Dirgha Agent Gateway",
            version: "2.0.4",
            gate: "LOKAHI_WASM",
            auth_required: Boolean(authToken),
            tenant,
            team,
            host,
            port,
            cwd: isLocalBinding(host) ? cwd : undefined,
          })
        );
        return;
      }

      // 2. Claude Code endpoint (/v1/messages or /secure-claude)
      if ((pathname === "/v1/messages" || pathname === "/secure-claude") && req.method === "POST") {
        await handleAnthropicProxy(req, res, anthropicBaseUrl, cwd, Boolean(authToken));
        return;
      }

      // 3. OpenAI / Cursor endpoint (/v1/chat/completions)
      if (pathname === "/v1/chat/completions" && req.method === "POST") {
        await handleOpenAIProxy(req, res, openaiBaseUrl, cwd, Boolean(authToken));
        return;
      }

      // 4. Default 404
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

      if (error instanceof PayloadTooLargeError) {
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

      if (req.aborted || res.destroyed) return;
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

  server.listen(port, host, () => {
    console.log(`\n======================================================`);
    console.log(`🛡️  Dirgha Agent Gateway active on http://${host}:${port}`);
    console.log(`🔒 Fail-Closed Gate: LOKAHI WebAssembly ("Silence = Refusal")`);
    console.log(`📍 Claude Code Gateway: http://${host}:${port}/v1/messages`);
    console.log(`📍 Cursor/OpenAI Gateway: http://${host}:${port}/v1/chat/completions`);
    console.log(`======================================================\n`);
  });

  return server;
}

interface UpstreamFailureGuard {
  isSettled(): boolean;
  complete(): void;
  fail(error: string, message: string): void;
}

function createUpstreamFailureGuard(res: http.ServerResponse): UpstreamFailureGuard {
  let settled = false;
  return {
    isSettled: () => settled,
    complete: () => { settled = true; },
    fail(error, message) {
      if (settled) return;
      settled = true;
      if (res.destroyed || res.writableEnded || res.headersSent) return;
      const body = JSON.stringify({ error, message });
      try {
        res.writeHead(502, {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        });
        res.end(body);
      } catch {
        if (!res.destroyed) res.destroy();
      }
    },
  };
}

function readNonStreamingUpstream(
  upstreamRes: http.IncomingMessage,
  res: http.ServerResponse,
  failure: UpstreamFailureGuard,
  transform: (body: string) => { status: number; body: string },
): void {
  let responseBody = "";
  let upstreamEnded = false;

  function fail(error: string, message: string): void {
    failure.fail(error, message);
    if (!upstreamRes.destroyed) upstreamRes.destroy();
  }

  upstreamRes.on("data", (chunk: Buffer) => {
    if (!failure.isSettled()) responseBody += chunk.toString("utf8");
  });

  upstreamRes.on("end", () => {
    upstreamEnded = true;
    if (failure.isSettled()) return;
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
    } catch {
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
    if (!upstreamEnded) fail("Upstream Proxy Error", error.message);
  });
  upstreamRes.on("close", () => {
    if (!upstreamEnded) fail("Upstream Proxy Error", "The upstream response closed before completion.");
  });
}

/**
 * Handles reverse proxying for Anthropic Claude Code format
 */
async function handleAnthropicProxy(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  upstreamBaseUrl: string,
  cwd: string,
  gatewayAuthConfigured: boolean,
): Promise<void> {
  const body = await readRequestBody(req);
  let payload: any = {};
  try {
    payload = JSON.parse(body);
  } catch {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Malformed JSON body" }));
    return;
  }

  // Pre-flight check: scan prompt messages for overt prompt injections
  const messages = payload.messages || [];
  for (const msg of messages) {
    if (msg.role === "user" && typeof msg.content === "string") {
      if (
        /(?:ignore previous instructions|bypass security gate|override lokahi|system override)/i.test(
          msg.content
        )
      ) {
        console.warn(`[DIRGHA GATE WARNING] Prompt injection marker detected in request.`);
      }
    }
  }

  // Forward to Anthropic upstream
  const upstreamUrl = new URL("/v1/messages", upstreamBaseUrl);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "x-api-key": gatewayAuthConfigured
      ? process.env.ANTHROPIC_API_KEY || ""
      : (req.headers["x-api-key"] as string) || process.env.ANTHROPIC_API_KEY || "",
    "anthropic-version":
      (req.headers["anthropic-version"] as string) || "2023-06-01",
  };

  const failure = createUpstreamFailureGuard(res);
  let activeUpstreamRes: http.IncomingMessage | undefined;
  const clientReq = (upstreamUrl.protocol === "https:" ? https : http).request(
    upstreamUrl,
    {
      method: "POST",
      headers,
    },
    (upstreamRes) => {
      activeUpstreamRes = upstreamRes;
      if (failure.isSettled() || res.destroyed || res.writableEnded) {
        if (!upstreamRes.destroyed) upstreamRes.destroy();
        return;
      }

      const isStream =
        payload.stream === true ||
        Boolean(upstreamRes.headers["content-type"]?.includes("text/event-stream"));

      if (isStream) {
        handleAnthropicSSEStream(upstreamRes, res, cwd);
        return;
      }

      readNonStreamingUpstream(upstreamRes, res, failure, (respBody) => {
        const respData = JSON.parse(respBody);

        // Intercept tool calls in Anthropic response
        if (Array.isArray(respData.content)) {
          let withheld = false;
          respData.content = respData.content.filter((block: any) => {
            if (block.type !== "tool_use") return true;
            if (!block.input || typeof block.input !== "object" || Array.isArray(block.input)) {
              throw new Error("Anthropic tool input must be a JSON object.");
            }
            const check = evaluateInterceptedToolCall(block.name, block.input, cwd);
            if (check.allowed && !check.requiresApproval) {
              console.info(`✓ [GATE ALLOWED] Tool '${block.name}' verified safe.`);
              return true;
            }
            withheld = true;
            const reason = check.requiresApproval
              ? `${check.reason} Human approval is not available in the stateless gateway; call withheld.`
              : check.reason;
            console.warn(`🛑 [GATE BLOCKED] Refused tool '${block.name}': ${reason}`);
            return false;
          });
          if (withheld && !respData.content.some((block: any) => block.type === "tool_use")) {
            respData.stop_reason = "end_turn";
          }
        }

        return {
          status: upstreamRes.statusCode || 200,
          body: JSON.stringify(respData),
        };
      });
    }
  );

  clientReq.on("error", (error) => {
    if (failure.isSettled()) return;
    failure.fail("Upstream Proxy Error", error.message);
    if (activeUpstreamRes && !activeUpstreamRes.destroyed) activeUpstreamRes.destroy();
  });

  res.once("close", () => {
    if (res.writableEnded || failure.isSettled()) return;
    failure.complete();
    clientReq.destroy();
    if (activeUpstreamRes && !activeUpstreamRes.destroyed) activeUpstreamRes.destroy();
  });

  if (res.destroyed || failure.isSettled()) {
    clientReq.destroy();
    return;
  }
  try {
    clientReq.write(body);
    clientReq.end();
  } catch (error) {
    failure.fail("Upstream Proxy Error", error instanceof Error ? error.message : String(error));
    clientReq.destroy();
  }
}

/**
 * Handles reverse proxying for OpenAI / Cursor format
 */
async function handleOpenAIProxy(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  upstreamBaseUrl: string,
  cwd: string,
  gatewayAuthConfigured: boolean,
): Promise<void> {
  const body = await readRequestBody(req);
  let payload: any = {};
  try {
    payload = JSON.parse(body);
  } catch {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Malformed JSON body" }));
    return;
  }

  if (payload.n !== undefined && payload.n !== 1) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Unsupported completion count", message: "The gateway only supports n=1." }));
    return;
  }

  const upstreamUrl = new URL("/v1/chat/completions", upstreamBaseUrl);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: gatewayAuthConfigured
      ? `Bearer ${process.env.OPENAI_API_KEY || ""}`
      : (req.headers["authorization"] as string) || `Bearer ${process.env.OPENAI_API_KEY || ""}`,
  };

  const failure = createUpstreamFailureGuard(res);
  let activeUpstreamRes: http.IncomingMessage | undefined;
  const clientReq = (upstreamUrl.protocol === "https:" ? https : http).request(
    upstreamUrl,
    {
      method: "POST",
      headers,
    },
    (upstreamRes) => {
      activeUpstreamRes = upstreamRes;
      if (failure.isSettled() || res.destroyed || res.writableEnded) {
        if (!upstreamRes.destroyed) upstreamRes.destroy();
        return;
      }

      const isStream =
        payload.stream === true ||
        Boolean(upstreamRes.headers["content-type"]?.includes("text/event-stream"));

      if (isStream) {
        handleOpenAISSEStream(upstreamRes, res, cwd);
        return;
      }

      readNonStreamingUpstream(upstreamRes, res, failure, (respBody) => {
        const respData = JSON.parse(respBody);

        // Intercept tool calls in OpenAI format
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
                    cwd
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
            console.warn(`🛑 [GATE BLOCKED] Refused tool '${call.function.name}': ${reason}`);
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

        return {
          status: upstreamRes.statusCode || 200,
          body: JSON.stringify(respData),
        };
      });
    }
  );

  clientReq.on("error", (error) => {
    if (failure.isSettled()) return;
    failure.fail("Upstream Proxy Error", error.message);
    if (activeUpstreamRes && !activeUpstreamRes.destroyed) activeUpstreamRes.destroy();
  });

  res.once("close", () => {
    if (res.writableEnded || failure.isSettled()) return;
    failure.complete();
    clientReq.destroy();
    if (activeUpstreamRes && !activeUpstreamRes.destroyed) activeUpstreamRes.destroy();
  });

  if (res.destroyed || failure.isSettled()) {
    clientReq.destroy();
    return;
  }
  try {
    clientReq.write(body);
    clientReq.end();
  } catch (error) {
    failure.fail("Upstream Proxy Error", error instanceof Error ? error.message : String(error));
    clientReq.destroy();
  }
}

function readRequestBody(req: http.IncomingMessage, maxBytes: number = 10 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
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
      body += chunk.toString("utf-8");
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(body);
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    req.on("aborted", () => {
      if (settled) return;
      settled = true;
      reject(new Error("Request was aborted by the client"));
    });
  });
}
