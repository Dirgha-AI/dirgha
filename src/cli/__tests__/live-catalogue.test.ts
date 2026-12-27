/**
 * Live OpenRouter catalogue validation for onboarding defaults.
 * Every fetch is injected — no network access.
 */

import { describe, expect, it, vi } from "vitest";
import {
  OPENROUTER_FREE_PREFERENCE,
  OPENROUTER_MODELS_URL,
  pickLiveOpenRouterModel,
  validateOpenRouterDefault,
} from "../live-catalogue.js";

function catalogueResponse(ids: string[]): Response {
  return new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("pickLiveOpenRouterModel", () => {
  it("keeps the candidate when it is live", () => {
    expect(
      pickLiveOpenRouterModel(
        ["nvidia/nemotron-3.5-lightning:free", "moonshotai/kimi-k2.6"],
        "moonshotai/kimi-k2.6",
      ),
    ).toBe("moonshotai/kimi-k2.6");
  });

  it("replaces a dead candidate with the first live preferred free model", () => {
    expect(
      pickLiveOpenRouterModel(
        [
          "moonshotai/kimi-k2.6",
          "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",
          "nvidia/nemotron-3.5-lightning:free",
        ],
        "qwen/qwen3-coder:free",
      ),
    ).toBe("nvidia/nemotron-3.5-lightning:free");
  });

  it("falls back to a live free catalogue model, then any live catalogue model", () => {
    expect(
      pickLiveOpenRouterModel(
        ["google/gemma-4-26b-a4b-it:free", "moonshotai/kimi-k2.6"],
        "qwen/qwen3-coder:free",
        ["qwen/qwen3-coder:free", "google/gemma-4-26b-a4b-it:free"],
      ),
    ).toBe("google/gemma-4-26b-a4b-it:free");
    expect(
      pickLiveOpenRouterModel(
        ["moonshotai/kimi-k2.6"],
        "qwen/qwen3-coder:free",
        ["qwen/qwen3-coder:free", "moonshotai/kimi-k2.6"],
      ),
    ).toBe("moonshotai/kimi-k2.6");
  });

  it("returns null when nothing matches", () => {
    expect(pickLiveOpenRouterModel(["other/model"], "qwen/qwen3-coder:free")).toBeNull();
  });

  it("preference list starts with the verified live default", () => {
    expect(OPENROUTER_FREE_PREFERENCE[0]).toBe("nvidia/nemotron-3.5-lightning:free");
  });
});

describe("validateOpenRouterDefault", () => {
  it("validates a live candidate without adjusting it", async () => {
    const fetchImpl = vi.fn(async () =>
      catalogueResponse([
        "nvidia/nemotron-3.5-lightning:free",
        "moonshotai/kimi-k2.6",
      ]),
    ) as unknown as typeof fetch;
    const result = await validateOpenRouterDefault({
      candidate: "nvidia/nemotron-3.5-lightning:free",
      apiKey: "sk-or-v1-test",
      fetchImpl,
      env: {},
    });
    expect(result).toEqual({
      model: "nvidia/nemotron-3.5-lightning:free",
      validated: true,
      adjusted: false,
      liveCount: 2,
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      OPENROUTER_MODELS_URL,
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer sk-or-v1-test",
        }),
      }),
    );
  });

  it("adjusts a dead candidate to a live free model", async () => {
    const fetchImpl = vi.fn(async () =>
      catalogueResponse([
        "moonshotai/kimi-k2.6",
        "nvidia/nemotron-3.5-lightning:free",
      ]),
    ) as unknown as typeof fetch;
    const result = await validateOpenRouterDefault({
      candidate: "qwen/qwen3-coder:free",
      fetchImpl,
      env: {},
    });
    expect(result.model).toBe("nvidia/nemotron-3.5-lightning:free");
    expect(result.validated).toBe(true);
    expect(result.adjusted).toBe(true);
  });

  it("keeps the candidate when the catalogue returns an HTTP error", async () => {
    const fetchImpl = vi.fn(async () => new Response("nope", { status: 503 })) as unknown as typeof fetch;
    const result = await validateOpenRouterDefault({
      candidate: "nvidia/nemotron-3.5-lightning:free",
      fetchImpl,
      env: {},
    });
    expect(result).toEqual({
      model: "nvidia/nemotron-3.5-lightning:free",
      validated: false,
      adjusted: false,
      reason: "HTTP 503",
    });
  });

  it("keeps the candidate when fetch throws", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const result = await validateOpenRouterDefault({
      candidate: "nvidia/nemotron-3.5-lightning:free",
      fetchImpl,
      env: {},
    });
    expect(result.validated).toBe(false);
    expect(result.adjusted).toBe(false);
    expect(result.model).toBe("nvidia/nemotron-3.5-lightning:free");
    expect(result.reason).toContain("ECONNREFUSED");
  });

  it("makes no fetch call in offline mode", async () => {
    const fetchImpl = vi.fn(async () => catalogueResponse([])) as unknown as typeof fetch;
    const result = await validateOpenRouterDefault({
      candidate: "nvidia/nemotron-3.5-lightning:free",
      fetchImpl,
      env: { DIRGHA_OFFLINE: "1" },
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.validated).toBe(false);
    expect(result.reason).toBe("offline");
  });

  it("keeps the candidate when the live catalogue is empty", async () => {
    const fetchImpl = vi.fn(async () => catalogueResponse([])) as unknown as typeof fetch;
    const result = await validateOpenRouterDefault({
      candidate: "nvidia/nemotron-3.5-lightning:free",
      fetchImpl,
      env: {},
    });
    expect(result.validated).toBe(false);
    expect(result.reason).toBe("empty catalogue");
  });
});
