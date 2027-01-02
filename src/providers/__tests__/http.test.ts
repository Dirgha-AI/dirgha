import { describe, it, expect, vi, afterEach } from "vitest";
import { postJSON, streamSSE } from "../http.js";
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

async function collect(iterable: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("postJSON", () => {
  it("sends JSON content type only, with an Accept that cannot be overridden", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 })
    );
    vi.stubGlobal("fetch", fetchMock);

    await postJSON({
      url: "https://api.example/v1",
      apiKey: "sk-test",
      body: { model: "m" },
      extraHeaders: { Accept: "text/event-stream", "Content-Type": "text/plain", "X-Org": "o" },
      providerName: "example",
    });

    const init = fetchMock.mock.calls[0][1];
    expect(init.headers.Accept).toBe("application/json");
    expect(init.headers["Content-Type"]).toBe("application/json");
    expect(init.headers["X-Org"]).toBe("o");
    expect(init.headers.Authorization).toBe("Bearer sk-test");
    expect(init.body).toBe(JSON.stringify({ model: "m" }));
  });

  it("omits Content-Type when there is no body", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response("{}", { status: 200 })
    );
    vi.stubGlobal("fetch", fetchMock);

    await postJSON({
      url: "https://api.example/v1/models",
      apiKey: "k",
      body: undefined,
      providerName: "example",
    });

    expect(fetchMock.mock.calls[0][1].headers["Content-Type"]).toBeUndefined();
    expect(fetchMock.mock.calls[0][1].body).toBeUndefined();
  });

  it("marks 429, 408 and 5xx retryable but 400 not, preserving status", async () => {
    const cases: Array<[number, boolean]> = [
      [429, true],
      [408, true],
      [503, true],
      [400, false],
      [401, false],
    ];
    for (const [status, retryable] of cases) {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response("nope", { status, statusText: "X" })
        )
      );
      const err = await postJSON({
        url: "https://api.example/v1",
        apiKey: "k",
        body: {},
        providerName: "example",
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as ProviderError).status).toBe(status);
      expect((err as ProviderError).retryable).toBe(retryable);
      expect((err as ProviderError).provider).toBe("example");
    }
  });

  it("returns a retryable ProviderError on network failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new Error("fetch failed"))
    );
    const err = await postJSON({
      url: "https://api.example/v1",
      apiKey: "k",
      body: {},
      providerName: "example",
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).retryable).toBe(true);
    expect((err as ProviderError).message).toContain("check your internet connection");
  });
});

describe("streamSSE", () => {
  it("requests text/event-stream and never both content types", async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(["data: {}\n\n"]));
    vi.stubGlobal("fetch", fetchMock);

    await collect(
      streamSSE({
        url: "https://api.example/v1",
        apiKey: "k",
        body: { stream: true },
        extraHeaders: { Accept: "application/json" },
        providerName: "example",
      })
    );

    const headers = fetchMock.mock.calls[0][1].headers;
    expect(headers.Accept).toBe("text/event-stream");
    expect(headers["Content-Type"]).toBe("application/json");
  });

  it("yields data payloads across chunk boundaries and CRLF lines", async () => {
    const response = sseResponse([
      "data: hel",
      "lo\r\n\r\ndata: world\r\n:keepalive\r\nevent: ping\r\ndata:\n\n",
    ]);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));

    const payloads = await collect(
      streamSSE({
        url: "https://api.example/v1",
        apiKey: "k",
        body: {},
        providerName: "example",
      })
    );
    expect(payloads).toEqual(["hello", "world"]);
  });

  it("flushes a final data line without a trailing newline", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(sseResponse(["data: tail"]))
    );

    const payloads = await collect(
      streamSSE({
        url: "https://api.example/v1",
        apiKey: "k",
        body: {},
        providerName: "example",
      })
    );
    expect(payloads).toEqual(["tail"]);
  });

  it("marks streamed HTTP 429 retryable and includes the body", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("rate limited", { status: 429, statusText: "Too Many" })
      )
    );

    const err = await collect(
      streamSSE({
        url: "https://api.example/v1",
        apiKey: "k",
        body: {},
        providerName: "example",
      })
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).status).toBe(429);
    expect((err as ProviderError).retryable).toBe(true);
    expect((err as ProviderError).message).toContain("rate limited");
  });

  it("fails with a stall error when no bytes arrive in time", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        setTimeout(() => {
          controller.enqueue(new TextEncoder().encode("data: late\n"));
          controller.close();
        }, 100);
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(body, { status: 200 }))
    );

    const err = await collect(
      streamSSE({
        url: "https://api.example/v1",
        apiKey: "k",
        body: {},
        stallTimeoutMs: 10,
        providerName: "example",
      })
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ProviderError);
    expect((err as Error).message).toContain("Stream stalled");
    expect((err as ProviderError).status).toBe(408);
    expect((err as ProviderError).retryable).toBe(true);
  });

  it("classifies the connect/headers timeout as a retryable ProviderError", async () => {
    const fetchMock = vi.fn().mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise<never>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        })
    );
    vi.stubGlobal("fetch", fetchMock);

    const err = await collect(
      streamSSE({
        url: "https://api.example/v1",
        apiKey: "k",
        body: {},
        timeoutMs: 20,
        providerName: "example",
      })
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).status).toBe(408);
    expect((err as ProviderError).retryable).toBe(true);
    expect((err as ProviderError).code).toBe("PROVIDER_TIMEOUT");
    expect((err as Error).message).toContain("Request timed out after 20ms");
  });

  it("propagates a user abort instead of wrapping it as a timeout or network error", async () => {
    const fetchMock = vi.fn().mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise<never>((_resolve, reject) => {
          init.signal?.addEventListener(
            "abort",
            () => reject(new Error("cancelled by user")),
            { once: true }
          );
        })
    );
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("cancelled by user")), 5);

    const err = await collect(
      streamSSE({
        url: "https://api.example/v1",
        apiKey: "k",
        body: {},
        timeoutMs: 5_000,
        signal: controller.signal,
        providerName: "example",
      })
    ).catch((e: unknown) => e);

    expect(err).not.toBeInstanceOf(ProviderError);
    expect((err as Error).message).toContain("cancelled by user");
  });

  it("keeps reading a healthy stream whose body outlives the connect timeout", async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (let i = 0; i < 4; i++) {
          await new Promise((resolve) => setTimeout(resolve, 15));
          controller.enqueue(encoder.encode(`data: chunk-${i}\n`));
        }
        controller.close();
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(body, { status: 200 }))
    );

    const payloads = await collect(
      streamSSE({
        url: "https://api.example/v1",
        apiKey: "k",
        body: {},
        timeoutMs: 20,
        stallTimeoutMs: 100,
        providerName: "example",
      })
    );

    expect(payloads).toEqual(["chunk-0", "chunk-1", "chunk-2", "chunk-3"]);
  });
});

describe("credential redaction in network errors", () => {
  const key = ["AIza", "SySyntheticKeyForTests", "-0123456789"].join("");
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse&key=${key}`;
  const target =
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse";

  it("keeps the key out of the streamSSE network error and its target", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("fetch failed")));
    const err = await collect(
      streamSSE({ url, apiKey: key, auth: "none", body: {}, providerName: "gemini" }),
    ).catch((e: unknown) => e);
    const message = (err as ProviderError).message;
    expect(message).toContain("Network error: fetch failed");
    expect(message).toContain(`target: ${target}`);
    expect(message).not.toContain(key);
    expect(message).not.toContain("key=");
  });

  it("keeps the key out of a postJSON network error and its target", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("fetch failed")));
    const err = await postJSON({
      url,
      apiKey: key,
      auth: "none",
      body: {},
      providerName: "gemini",
    }).catch((e: unknown) => e);
    const message = (err as ProviderError).message;
    expect(message).toContain(`target: ${target}`);
    expect(message).not.toContain(key);
    expect(message).not.toContain("key=");
  });

  it("redacts the key and userinfo from a transport error that quotes the URL", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(
        new TypeError(`connect failed for https://user:${key}@api.example/v1?key=${key}&alt=sse`),
      ),
    );
    const err = await collect(
      streamSSE({
        url: `https://user:${key}@api.example/v1?key=${key}&alt=sse`,
        apiKey: key,
        auth: "none",
        body: {},
        providerName: "example",
      }),
    ).catch((e: unknown) => e);
    const message = (err as ProviderError).message;
    expect(message).not.toContain(key);
    expect(message).not.toContain("user:");
    expect(message).not.toContain("key=");
  });
});
