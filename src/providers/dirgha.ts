/**
 * Dirgha gateway provider.
 *
 * Uses the device-code auth token from ~/.dirgha/credentials.json to
 * call the Dirgha gateway (api.dirgha.ai) which proxies to OpenRouter.
 * This gives signed-in users access to all 300+ OpenRouter models without
 * managing their own OPENROUTER_API_KEY.
 *
 * Falls back to OPENROUTER_API_KEY env var when no token is found,
 * so BYOK users still work through the same code path.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { readFileSync, existsSync } from "node:fs";
import type { AgentEvent } from "../kernel/types.js";
import type { Provider, StreamRequest, ProviderConfig } from "./iface.js";
import { ProviderError } from "./iface.js";
import { streamChatCompletions } from "./openai-compat.js";

const DEFAULT_API_BASE = "https://api.dirgha.ai";

interface CachedToken {
  token: string;
  userId: string;
  email: string;
  expiresAt: string;
}

function loadToken(): string | null {
  try {
    const credPath = join(homedir(), ".dirgha", "credentials.json");
    if (!existsSync(credPath)) return null;
    const raw = readFileSync(credPath, "utf8");
    const parsed = JSON.parse(raw) as CachedToken;
    if (parsed.token && parsed.token.length > 0) {
      // Check expiry — give 5 min buffer
      const expires = new Date(parsed.expiresAt).getTime();
      if (expires > Date.now() + 300_000) return parsed.token;
    }
  } catch {
    // corrupt or missing — fall through
  }
  return null;
}

export class DirghaProvider implements Provider {
  readonly id = "dirgha";

  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(config: ProviderConfig = {}) {
    // An empty string is not a value. `??` used to keep `DIRGHA_API_BASE=''`
    // (and an empty `config.baseUrl`), so the adapter built a relative
    // "/v1/chat/completions" URL that fetch cannot resolve. Treat blank as unset
    // and fall back to the default gateway.
    const configuredBase = (config.baseUrl || process.env["DIRGHA_API_BASE"] || "").trim();
    this.baseUrl = configuredBase || DEFAULT_API_BASE;
    this.timeoutMs = config.timeoutMs ?? 120_000;
  }

  /** Resolve the bearer token: auth token first, then env var. */
  private resolveApiKey(): string {
    const token = loadToken();
    if (token) return token;
    const envKey = process.env["OPENROUTER_API_KEY"] ?? "";
    if (envKey) return envKey;
    throw new ProviderError(
      "No Dirgha auth token or OPENROUTER_API_KEY found. Run `dirgha login` or set your key.",
      this.id,
    );
  }

  supportsTools(_modelId: string): boolean {
    return true; // OpenRouter proxies all tool-supporting models
  }

  supportsThinking(modelId: string): boolean {
    // Normalise exactly as stream() does. stream() strips a leading `dirgha/`
    // before forwarding to the gateway, so the model that actually runs is the
    // bare id - but this predicate used to test the caller-facing id, which meant
    // supportsThinking("dirgha/deepseek-ai/deepseek-r1") returned false for a
    // model the gateway would run with reasoning available. Anything gating
    // thinking on a prefixed id silently disabled it.
    const bare = modelId.replace(/^dirgha\//, "");
    return (
      bare.startsWith("deepseek-ai/") ||
      bare.startsWith("anthropic/claude-opus") ||
      /^openai\/o[1-9]/.test(bare)
    );
  }

  async *stream(req: StreamRequest): AsyncIterable<AgentEvent> {
    const apiKey = this.resolveApiKey();
    const endpoint = `${this.baseUrl.replace(/\/+$/, "")}/v1/chat/completions`;

    // Strip dirgha/ prefix before forwarding to the gateway
    const model = req.model.replace(/^dirgha\//, "");

    try {
      yield* streamChatCompletions({
        providerName: this.id,
        endpoint,
        apiKey,
        model,
        messages: req.messages,
        tools: req.tools,
        temperature: req.temperature,
        maxTokens: req.maxTokens,
        signal: req.signal,
        timeoutMs: this.timeoutMs,
        extraHeaders: {
          "HTTP-Referer": "https://dirgha.ai",
          "X-Title": "dirgha-cli",
        },
      });
    } catch (err) {
      // A failure after HTTP 200 - a stalled socket, a reset connection, a broken
      // SSE frame from the shared transport - used to reach the caller as a raw
      // Error, while an HTTP-status failure arrived as a ProviderError. Wrap it
      // so the agent loop sees one error type; a ProviderError from the transport
      // is re-thrown unchanged so its retryable classification is preserved.
      if (err instanceof ProviderError) throw err;
      throw new ProviderError(
        `Dirgha gateway stream failed: ${err instanceof Error ? err.message : String(err)}`,
        this.id,
      );
    }
  }
}
