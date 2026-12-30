/**
 * Regression for SANC-640 D4: provider timeouts and byte stalls are reported
 * as retryable ProviderError("timeout") instead of a user cancellation.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { streamSSE } from "../http.js";
import { ProviderError } from "../iface.js";
import { createErrorClassifier } from "../../intelligence/error-classifier.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

async function drain(req: Parameters<typeof streamSSE>[0]): Promise<unknown> {
  try {
    for await (const _ of streamSSE(req)) {
      /* consume */
    }
    return null;
  } catch (err) {
    return err;
  }
}

describe("provider timeout classification", () => {
  it("reports a total timeout as a retryable ProviderError, not an abort", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () =>
            reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })),
          );
        }),
      ),
    );
    const err = await drain({
      url: "https://api.example/v1/chat",
      apiKey: "k",
      body: {},
      providerName: "example",
      timeoutMs: 25,
    });
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).retryable).toBe(true);
    expect((err as ProviderError).message).toMatch(/timed out/i);
  });

  it("reports a byte stall as a retryable ProviderError", async () => {
    const body = new ReadableStream<Uint8Array>({ start() {} });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 200 })));
    const err = await drain({
      url: "https://api.example/v1/chat",
      apiKey: "k",
      body: {},
      providerName: "example",
      stallTimeoutMs: 25,
      timeoutMs: 5_000,
    });
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).retryable).toBe(true);
    expect((err as ProviderError).message).toMatch(/stalled/i);
  });

  it("classifies timeout and stall provider errors as retryable timeouts", () => {
    const classifier = createErrorClassifier();
    for (const message of [
      "Request timed out after 90000ms",
      "Stream stalled: no bytes received in 30000ms",
    ]) {
      const verdict = classifier.classify(
        new ProviderError(message, "example", undefined, true),
        "example",
        "model",
      );
      expect(verdict.reason).toBe("timeout");
    }
  });
});
