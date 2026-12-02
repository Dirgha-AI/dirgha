import { afterEach, describe, expect, it, vi } from "vitest";
import { NvidiaProvider } from "../nvidia.js";
import { ProviderError } from "../iface.js";

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

async function collect(iterable: AsyncIterable<unknown>): Promise<void> {
  for await (const _item of iterable) {
    // Consume the stream so the request is made.
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("NvidiaProvider NIM request shaping", () => {
  it("forwards the canonical catalogue model id and disables default-on thinking in the actual body", async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(["data: [DONE]\n\n"]));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new NvidiaProvider({ apiKey: "nvapi-test" });

    await collect(
      provider.stream({
        model: "moonshotai/kimi-k2.6",
        messages: [{ role: "user", content: "hello" }],
        thinking: "high",
      }),
    );

    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.model).toBe("moonshotai/kimi-k2.6");
    expect(body.chat_template_kwargs).toEqual({ thinking: false });
  });

  it("leaves opt-in thinking absent by default and enables it only when requested", async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(["data: [DONE]\n\n"]));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new NvidiaProvider({ apiKey: "nvapi-test" });
    const model = "qwen/qwen3-coder-480b-a35b-instruct";

    await collect(provider.stream({ model, messages: [{ role: "user", content: "hello" }] }));
    const defaultBody = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(defaultBody.chat_template_kwargs).toBeUndefined();

    await collect(
      provider.stream({ model, messages: [{ role: "user", content: "hello" }], thinking: "high" }),
    );
    const optedInBody = JSON.parse(fetchMock.mock.calls[1][1].body as string);
    expect(optedInBody.chat_template_kwargs).toEqual({ enable_thinking: true });
  });

  it("does not inject a thinking override for an always-on model", async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(["data: [DONE]\n\n"]));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new NvidiaProvider({ apiKey: "nvapi-test" });

    await collect(
      provider.stream({
        model: "moonshotai/kimi-k2-thinking",
        messages: [{ role: "user", content: "hello" }],
        thinking: "off",
      }),
    );

    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.model).toBe("moonshotai/kimi-k2-thinking");
    expect(body.chat_template_kwargs).toBeUndefined();
  });

  it("refuses a deprecated NIM id before making a request", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const provider = new NvidiaProvider({ apiKey: "nvapi-test" });

    expect(() =>
      provider.stream({
        model: "moonshotai/kimi-k2-instruct",
        messages: [{ role: "user", content: "hello" }],
      }),
    ).toThrow(ProviderError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
