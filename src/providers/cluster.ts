/**
 * Dirgha Cluster provider — Peer-to-Peer (P2P) distributed inference runtime.
 *
 * Directs inference calls for `cluster/*` and `local/*` models to the local
 * Dirgha Cluster coordinator node (default: http://localhost:54125/v1), which executes
 * pipeline-parallel layer forward passes across pooled local workstations.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { AgentEvent } from "../kernel/types.js";
import type { Provider, StreamRequest, ProviderConfig } from "./iface.js";
import { ProviderError } from "./iface.js";
import { streamChatCompletions } from "./openai-compat.js";

const DEFAULT_CLUSTER_BASE = "http://localhost:54125/v1";
/** The coordinator's default shared secret. Override with DIRGHA_CLUSTER_TOKEN. */
const DEFAULT_CLUSTER_TOKEN = "dirgha-cluster-local";

export class ClusterProvider implements Provider {
  readonly id = "cluster";
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly token: string;

  constructor(config: ProviderConfig = {}) {
    this.baseUrl = (config.baseUrl ?? DEFAULT_CLUSTER_BASE).replace(/\/+$/, "");
    this.timeoutMs = config.timeoutMs ?? 180_000;
    // Sent as the API key because the endpoint is OpenAI-compatible. It is a
    // shared bearer secret, NOT a signature, and the daemon only checks it when
    // DIRGHA_CLUSTER_TOKEN is set - it binds 127.0.0.1 by default and refuses a
    // routable bind without one. Set the same value on both sides to require it.
    this.token = process.env.DIRGHA_CLUSTER_TOKEN ?? DEFAULT_CLUSTER_TOKEN;
  }

  supportsTools(_modelId: string): boolean {
    return true;
  }

  supportsThinking(_modelId: string): boolean {
    return false;
  }

  async *stream(req: StreamRequest): AsyncIterable<AgentEvent> {
    const model = req.model.replace(/^(cluster|local)\//, "");
    try {
      yield* streamChatCompletions({
        providerName: this.id,
        endpoint: `${this.baseUrl}/chat/completions`,
        apiKey: this.token,
        model,
        messages: req.messages,
        tools: req.tools,
        temperature: req.temperature,
        maxTokens: req.maxTokens,
        signal: req.signal,
        timeoutMs: this.timeoutMs,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);

      // http.ts wraps a fetch failure using `err.message` only, never `err.cause`,
      // and under Node/undici a refused connection is TypeError("fetch failed")
      // with the errno on `.cause`. So the word ECONNREFUSED never reached this
      // string and this whole branch was dead: a coordinator that was simply not
      // running reported a generic inference_error with no remedy. Inspect the
      // cause as well.
      const cause = err instanceof Error ? (err as { cause?: unknown }).cause : undefined;
      const causeText =
        cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
      const isConnectionRefused =
        /ECONNREFUSED|fetch failed|ENOTFOUND|EHOSTUNREACH/i.test(`${message} ${causeText}`);

      // Carry the transport's own classification. http.ts already marks network
      // errors retryable and uses isRetryableStatus for HTTP statuses, but this
      // catch used to recompute the flag from the message text, so a 429 or 5xx
      // surfacing here reported retryable: false and the agent loop never backed
      // off a transient coordinator rate limit.
      const retryable = err instanceof ProviderError ? err.retryable : isConnectionRefused;

      yield {
        type: "error",
        message: isConnectionRefused
          ? `Dirgha Cluster coordinator not reachable at ${this.baseUrl}. Run \`dirgha cluster serve\` to start the coordinator on port 54125.`
          : `Cluster inference failed: ${message}`,
        reason: isConnectionRefused ? "coordinator_unreachable" : "inference_error",
        retryable,
        userMessage: isConnectionRefused
          ? "The local cluster coordinator is not running. Start it with 'dirgha cluster serve' and try again."
          : "Cluster inference encountered an error. Please try again.",
      } satisfies AgentEvent;
    }
  }
}
