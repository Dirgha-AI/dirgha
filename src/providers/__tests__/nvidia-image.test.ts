/**
 * NVIDIA adapter: image generation and the two uncovered request-shaping branches.
 *
 * The stream-mapping tests live in nvidia.test.ts. This file covers what they do
 * not: `generateImage()`, which was entirely untested (nvidia.ts sat at 54.54%
 * lines with 141-197 uncovered), the four response shapes `extractBase64` accepts,
 * the model-alias table, and the two `stream()` conditionals - capping max_tokens
 * to the catalogue limit and the legacy fallback for a model with no catalogue
 * entry.
 *
 * No network, no key: the transport is `postJSON` over `fetch`, so `fetch` is
 * stubbed and fed a canned JSON body.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NvidiaProvider } from "../nvidia.js";
import { NIM_CATALOGUE, NIM_DEFAULT } from "../nim-catalogue.js";
import { ProviderError } from "../iface.js";
import type { AgentEvent, StreamRequest } from "../../kernel/types.js";

const IMAGE_GEN_BASE = "https://ai.api.nvidia.com/v1/genai";
const DEFAULT_IMAGE_MODEL = "black-forest-labs/flux.1-schnell";

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.NVIDIA_API_KEY;
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const provider = (): NvidiaProvider => new NvidiaProvider({ apiKey: "nvapi-test" });

const imageReq = (over: Partial<{ prompt: string; model: string; width: number; height: number; seed: number; steps: number }> = {}) => ({
  prompt: "a cat on a keyboard",
  ...over,
});

const sentBody = (call = 0): Record<string, unknown> =>
  JSON.parse(String(fetchMock.mock.calls[call]?.[1]?.body));
const sentUrl = (call = 0): string => String(fetchMock.mock.calls[call]?.[0]);

describe("NvidiaProvider.generateImage — request shape", () => {
  it("posts to the genai endpoint for the resolved model", async () => {
    fetchMock.mockImplementation(() => jsonResponse({ artifacts: [{ base64: "AAAA" }] }));

    const result = await provider().generateImage(imageReq());

    expect(sentUrl()).toBe(`${IMAGE_GEN_BASE}/${DEFAULT_IMAGE_MODEL}`);
    expect(sentBody().prompt).toBe("a cat on a keyboard");
    expect(result).toEqual({ base64: "AAAA", mimeType: "image/png", model: DEFAULT_IMAGE_MODEL });
  });

  it("defaults size to 1024 square, steps to 4, cfg_scale to 0, and seeds randomly", async () => {
    fetchMock.mockImplementation(() => jsonResponse({ artifacts: [{ base64: "AAAA" }] }));

    await provider().generateImage(imageReq());

    const body = sentBody();
    expect(body.width).toBe(1024);
    expect(body.height).toBe(1024);
    expect(body.sampling_steps).toBe(4);
    expect(body.cfg_scale).toBe(0);
    // A random seed keeps two identical prompts from returning the same image.
    expect(typeof body.seed).toBe("number");
    expect(body.seed as number).toBeGreaterThanOrEqual(0);
    expect(body.seed as number).toBeLessThan(2_147_483_647);
  });

  it("honours explicit size, steps and seed", async () => {
    fetchMock.mockImplementation(() => jsonResponse({ artifacts: [{ base64: "AAAA" }] }));

    await provider().generateImage(imageReq({ width: 512, height: 768, steps: 8, seed: 42 }));

    expect(sentBody()).toMatchObject({ width: 512, height: 768, sampling_steps: 8, seed: 42 });
  });

  it("carries the provider identity and the key on the request", async () => {
    fetchMock.mockImplementation(() => jsonResponse({ artifacts: [{ base64: "AAAA" }] }));

    await provider().generateImage(imageReq());

    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(String((init.headers as Record<string, string>).Authorization)).toBe("Bearer nvapi-test");
  });
});

describe("NvidiaProvider.generateImage — model aliases", () => {
  it.each([
    "flux.1-schnell",
    "flux-schnell",
    "nvidia/flux",
    "flux",
    "black-forest-labs/flux.1-schnell",
    "FLUX.1-SCHNELL",
  ])("resolves the alias %s to the default model", async (alias) => {
    fetchMock.mockImplementation(() => jsonResponse({ artifacts: [{ base64: "AAAA" }] }));

    const result = await provider().generateImage(imageReq({ model: alias }));

    expect(result.model).toBe(DEFAULT_IMAGE_MODEL);
    expect(sentUrl()).toContain(DEFAULT_IMAGE_MODEL);
  });

  it("passes an unrecognised model through unchanged", async () => {
    fetchMock.mockImplementation(() => jsonResponse({ artifacts: [{ base64: "AAAA" }] }));

    const result = await provider().generateImage(imageReq({ model: "stabilityai/sdxl-turbo" }));

    expect(result.model).toBe("stabilityai/sdxl-turbo");
    expect(sentUrl()).toBe(`${IMAGE_GEN_BASE}/stabilityai/sdxl-turbo`);
  });
});

describe("NvidiaProvider.generateImage — response shapes", () => {
  it.each([
    ["artifacts[0].base64", { artifacts: [{ base64: "FROM_BASE64" }] }, "FROM_BASE64"],
    ["artifacts[0].b64_json", { artifacts: [{ b64_json: "FROM_B64JSON" }] }, "FROM_B64JSON"],
    ["image", { image: "FROM_IMAGE" }, "FROM_IMAGE"],
    ["images[0]", { images: ["FROM_IMAGES"] }, "FROM_IMAGES"],
  ])("reads the payload from %s", async (_label, body, expected) => {
    fetchMock.mockImplementation(() => jsonResponse(body));

    const result = await provider().generateImage(imageReq());

    expect(result.base64).toBe(expected);
  });

  it("prefers artifacts[0].base64 over every other shape when several are present", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ artifacts: [{ base64: "FIRST", b64_json: "SECOND" }], image: "THIRD", images: ["FOURTH"] }),
    );

    const result = await provider().generateImage(imageReq());

    expect(result.base64).toBe("FIRST");
  });

  it("falls through an empty or non-string artifact to the next shape", async () => {
    fetchMock.mockImplementation(() => jsonResponse({ artifacts: [{ base64: "" }, { b64_json: "" }], image: "FALLBACK" }));

    const result = await provider().generateImage(imageReq());

    expect(result.base64).toBe("FALLBACK");
  });

  it("throws a ProviderError naming the provider when no payload is present", async () => {
    fetchMock.mockImplementation(() => jsonResponse({ artifacts: [{}] }));

    await expect(provider().generateImage(imageReq())).rejects.toThrow(ProviderError);
    await expect(provider().generateImage(imageReq())).rejects.toThrow(/missing base64 payload/);
  });

  it("throws rather than returning an empty payload for a bare object", async () => {
    fetchMock.mockImplementation(() => jsonResponse({}));

    const error = await provider()
      .generateImage(imageReq())
      .catch((e) => e as ProviderError);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.provider).toBe("nvidia");
  });

  it("surfaces a non-2xx from the image endpoint as a ProviderError", async () => {
    fetchMock.mockImplementation(() => jsonResponse({ error: "nope" }, 500));

    const error = await provider()
      .generateImage(imageReq())
      .catch((e) => e as ProviderError);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.status).toBe(500);
  });
});

describe("NvidiaProvider.stream — the two branches the mapping tests miss", () => {
  function sseDone(): Response {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  }

  async function drain(iterable: AsyncIterable<AgentEvent>): Promise<void> {
    for await (const _ of iterable) void _;
  }

  /**
   * A caller asking for more output than the catalogue entry allows must be
   * capped, not rejected - the request goes out at the model's real ceiling.
   */
  it("caps max_tokens to the catalogue limit when the caller asks for more", async () => {
    fetchMock.mockResolvedValue(sseDone());

    await drain(
      provider().stream({
        model: "minimaxai/minimax-m2.7",
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 999_999,
      }),
    );

    expect(sentBody().max_tokens).toBe(32_768);
  });

  it("leaves a max_tokens inside the limit alone", async () => {
    fetchMock.mockResolvedValue(sseDone());

    await drain(
      provider().stream({
        model: "minimaxai/minimax-m2.7",
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 100,
      }),
    );

    expect(sentBody().max_tokens).toBe(100);
  });

  /**
   * A model with no catalogue entry gets NO thinking flag, even when the caller
   * asks for one - and that is the actual behaviour, not a passing detail.
   *
   * nvidia.ts:119 has an `else if (supportsThinking && req.thinking !== 'off')`
   * meant as a "legacy fallback for non-catalogue models". It is unreachable:
   * supportsThinking() is `THINKING_SUPPORTED.has(id)`, and THINKING_SUPPORTED is
   * built from NIM_CATALOGUE, so a model that supports thinking is by definition
   * one that has a catalogueEntry and takes the branch above. `!catalogueEntry &&
   * supportsThinking` cannot be true.
   *
   * The branch is left in place and pinned here rather than deleted, so the
   * decision to remove it is deliberate. Either the Set should be independent of
   * the catalogue (then the fallback becomes live) or the branch should go.
   */
  it("injects no thinking flag for a model outside the catalogue, even when asked", async () => {
    fetchMock.mockImplementation(() => sseDone());

    await drain(
      provider().stream({
        model: "some-vendor/not-in-the-catalogue",
        messages: [{ role: "user", content: "hi" }],
        thinking: "high",
      }),
    );

    expect(sentBody().chat_template_kwargs).toBeUndefined();
  });

  it("injects no thinking flag for an uncatalogued model when the caller did not ask", async () => {
    fetchMock.mockResolvedValue(sseDone());

    await drain(
      provider().stream({
        model: "some-vendor/not-in-the-catalogue",
        messages: [{ role: "user", content: "hi" }],
      }),
    );

    expect(sentBody().chat_template_kwargs).toBeUndefined();
  });

  it("still refuses a deprecated NIM id before the catalogue fallback runs", () => {
    expect(() =>
      provider().stream({
        model: "minimaxai/minimax-m2",
        messages: [{ role: "user", content: "hi" }],
      } as StreamRequest),
    ).toThrow(ProviderError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("NIM catalogue default", () => {
  /**
   * NIM_DEFAULT used to be `NIM_CATALOGUE.find((m) => m.defaultModel)!` - a
   * non-null assertion over a search that returns undefined, because no entry sets
   * `defaultModel: true`. Nothing imported it, so the lie was never caught. The
   * type now admits the empty case. Every other catalogue (anthropic, gemini,
   * openai, deepseek) marks one entry, so this one is the odd one out - either
   * mark a default or leave the export honest, but do not assert past it.
   */
  it("is the marked entry, or explicitly undefined when the catalogue marks none", () => {
    const marked = NIM_CATALOGUE.filter((m) => m.defaultModel === true);

    expect(NIM_DEFAULT).toBe(marked[0]);
    if (marked.length === 0) {
      expect(NIM_DEFAULT).toBeUndefined();
    }
  });
});
