/**
 * Provider stall/timeout classification (SANC-640 D4).
 *
 * A slow-but-alive provider or a mid-run network stall used to end the run
 * as `stopReason: "aborted"` (or as a non-retryable unknown error). Only the
 * caller's own abort signal is a cancellation; stalls, TTFB timeouts and
 * per-turn stream timeouts are retryable `timeout` failures.
 */

import { describe, expect, it } from "vitest";
import { runAgentLoop } from "../agent-loop.js";
import { createEventStream } from "../event-stream.js";
import { createErrorClassifier } from "../../intelligence/error-classifier.js";
import { ProviderError } from "../../providers/iface.js";
import type { AgentEvent, Provider, StreamRequest } from "../types.js";
import { MockToolExecutor } from "../../__tests__/fixtures/mock-executor.js";

function textProvider(
  count: { calls: number },
  opts: { failFirst?: () => unknown } = {},
): Provider {
  return {
    id: "fake",
    supportsTools: () => true,
    supportsThinking: () => false,
    async *stream(): AsyncIterable<AgentEvent> {
      count.calls++;
      if (count.calls === 1 && opts.failFirst) throw opts.failFirst();
      yield { type: "text_start" };
      yield { type: "text_delta", delta: "answer" };
      yield { type: "text_end" };
      yield { type: "usage", inputTokens: 5, outputTokens: 3 };
    },
  };
}

function abortAwareProvider(
  count: { calls: number },
): Provider & { requests: StreamRequest[] } {
  const provider = {
    id: "fake",
    calls: count,
    requests: [] as StreamRequest[],
    supportsTools: () => true,
    supportsThinking: () => false,
    async *stream(req: StreamRequest): AsyncIterable<AgentEvent> {
      provider.requests.push(req);
      count.calls++;
      if (count.calls === 1) {
        await new Promise<never>((_resolve, reject) => {
          const fail = () => reject(new Error("aborted by transport"));
          if (req.signal?.aborted) fail();
          else req.signal?.addEventListener("abort", fail, { once: true });
        });
      }
      yield { type: "text_start" };
      yield { type: "text_delta", delta: "answer" };
      yield { type: "text_end" };
      yield { type: "usage", inputTokens: 5, outputTokens: 3 };
    },
  };
  return provider as Provider & { requests: StreamRequest[] };
}

async function run(
  provider: Provider,
  extra: Partial<Parameters<typeof runAgentLoop>[0]> = {},
) {
  const events = createEventStream();
  const seen: AgentEvent[] = [];
  events.subscribe((ev) => seen.push(ev));
  const result = await runAgentLoop({
    sessionId: "timeout-test",
    model: "fake/model",
    messages: [{ role: "user", content: "hello" }],
    tools: [],
    maxTurns: 3,
    provider,
    toolExecutor: new MockToolExecutor(),
    events,
    errorClassifier: createErrorClassifier(),
    ...extra,
  });
  return { result, seen };
}

describe("provider stall and timeout classification", () => {
  it("retries a stalled provider stream as a timeout instead of aborting", async () => {
    const calls = { calls: 0 };
    const provider = textProvider(calls, {
      failFirst: () =>
        new ProviderError(
          "Stream stalled: no bytes received in 30000ms",
          "fake",
          408,
          true,
        ),
    });
    const { result, seen } = await run(provider);

    expect(calls.calls).toBe(2);
    expect(result.stopReason).toBe("end_turn");
    const errorEvent = seen.find((e) => e.type === "error");
    expect(errorEvent).toBeDefined();
    expect(errorEvent && "reason" in errorEvent ? errorEvent.reason : undefined).toBe(
      "timeout",
    );
  });

  it("does not treat a provider abort without a user signal as a cancellation", async () => {
    const calls = { calls: 0 };
    const provider = textProvider(calls, {
      failFirst: () =>
        Object.assign(new Error("This operation was aborted"), {
          name: "AbortError",
        }),
    });
    const { result } = await run(provider);

    expect(calls.calls).toBe(2);
    expect(result.stopReason).toBe("end_turn");
  });

  it("treats only the caller's abort signal as a cancellation", async () => {
    const controller = new AbortController();
    const calls = { calls: 0 };
    const provider = abortAwareProvider(calls);
    setTimeout(() => controller.abort(), 5);
    const { result, seen } = await run(provider, { signal: controller.signal });

    expect(result.stopReason).toBe("aborted");
    expect(calls.calls).toBe(1);
    expect(seen.some((e) => e.type === "turn_end" && e.stopReason === "aborted")).toBe(
      true,
    );
  });

  it("times out a stream that never produces its first event and retries it", async () => {
    const calls = { calls: 0 };
    const provider = abortAwareProvider(calls);
    const { result, seen } = await run(provider, {
      streamTtfbTimeoutMs: 20,
      streamTimeoutMs: 10_000,
    });

    expect(calls.calls).toBe(2);
    expect(result.stopReason).toBe("end_turn");
    const errors = seen.filter((e) => e.type === "error");
    expect(errors.length).toBeGreaterThanOrEqual(1);
    const first = errors[0];
    expect(first && "reason" in first ? first.reason : undefined).toBe("timeout");
    expect(first && "message" in first ? first.message : "").toContain("TTFB");
  });
});
