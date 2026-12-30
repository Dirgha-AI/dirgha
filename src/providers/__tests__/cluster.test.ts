/**
 * Dirgha Cluster provider tests — the local coordinator adapter.
 *
 * No network and no key: the transport is `fetch`, so it is stubbed and fed
 * canned SSE (the http.test.ts pattern). The coordinator itself
 * (src/cluster/daemon.ts) is a plain OpenAI-compatible SSE server on port
 * 54125; there is no frame transport and no token signing on this path —
 * the adapter just posts /v1/chat/completions with a fixed local bearer.
 *
 * The branches that matter live in the catch: a dead coordinator must be
 * told apart from any other inference failure, because the "run
 * `dirgha cluster serve`" remedy is only right for one of them. These tests
 * pin both the reachable classification and the real-Node shape where it
 * fails (see the `fetch failed` case).
 */
import { describe, it, expect, vi, afterEach } from "vitest";

import { ClusterProvider } from "../cluster.js";
import type { StreamRequest } from "../iface.js";
import type { AgentEvent } from "../../kernel/types.js";

// --------------------------------------------------------------- SSE helpers

/** A well-formed 200 SSE response carrying each payload as one `data:` frame. */
function sseResponse(payloads: Array<string | Record<string, unknown>>): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const p of payloads)
        controller.enqueue(
          encoder.encode(`data: ${typeof p === "string" ? p : JSON.stringify(p)}\n\n`),
        );
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

/** One OpenAI-compatible chat completion chunk. */
function chunk(
  delta: Record<string, unknown>,
  finish: string | null = null,
  usage?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    choices: [{ delta, finish_reason: finish, index: 0 }],
    ...(usage ? { usage } : {}),
  };
}

async function collect(iterable: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const event of iterable) out.push(event);
  return out;
}

/** A stream that yields the given payloads one frame at a time, then dies. */
function streamThatDies(
  payloads: Array<string | Record<string, unknown>>,
  failure: unknown,
): Response {
  const encoder = new TextEncoder();
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < payloads.length) {
        const p = payloads[i++];
        controller.enqueue(
          encoder.encode(`data: ${typeof p === "string" ? p : JSON.stringify(p)}\n\n`),
        );
      } else controller.error(failure);
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

/** A fetch mock that hangs until the request's abort signal fires. */
function hangingFetch() {
  return vi.fn().mockImplementation(
    (_url: string, init: RequestInit) =>
      new Promise<never>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
          once: true,
        });
      }),
  );
}

function req(over: Partial<StreamRequest> = {}): StreamRequest {
  return {
    model: "cluster/llama-3.3-70b",
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
    ],
    ...over,
  };
}

/** The URL, method, headers and parsed JSON body actually sent on call `n`. */
function outgoing(fetchMock: ReturnType<typeof vi.fn>, call = 0) {
  const [url, init] = fetchMock.mock.calls[call] as [string, RequestInit];
  return {
    url,
    method: init.method,
    headers: init.headers as Record<string, string>,
    body: JSON.parse(String(init.body)) as Record<string, unknown>,
  };
}

/** A minimal response that lets one stream finish. */
const healthyStream = () =>
  vi.fn().mockResolvedValue(sseResponse([chunk({}, "stop"), "[DONE]"]));

/** The shape of every cluster error event that is not a dead coordinator. */
const INFERENCE_ERROR = {
  reason: "inference_error",
  retryable: false,
  userMessage: "Cluster inference encountered an error. Please try again.",
} as const;

/**
 * The same event when the transport classified the failure as retryable.
 * http.ts marks a network error retryable and uses isRetryableStatus (408, 429,
 * 5xx) for HTTP statuses; the cluster catch now carries that flag through instead
 * of recomputing it from the message text, so these cases report true.
 */
const INFERENCE_ERROR_RETRYABLE = {
  reason: "inference_error",
  retryable: true,
  userMessage: "Cluster inference encountered an error. Please try again.",
} as const;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("ClusterProvider construction", () => {
  it("targets the loopback coordinator by default and trims trailing slashes from a custom base", async () => {
    const fetchMock = healthyStream();
    vi.stubGlobal("fetch", fetchMock);

    await collect(new ClusterProvider({}).stream(req()));
    expect(outgoing(fetchMock).url).toBe("http://localhost:54125/v1/chat/completions");

    await collect(new ClusterProvider({ baseUrl: "http://10.1.2.3:6000/v1///" }).stream(req()));
    expect(outgoing(fetchMock, 1).url).toBe("http://10.1.2.3:6000/v1/chat/completions");
  });

  it("supports tools for every model and never reports thinking support", () => {
    const provider = new ClusterProvider({});
    expect(provider.id).toBe("cluster");
    expect(provider.supportsTools("llama-3.3-70b")).toBe(true);
    expect(provider.supportsTools("anything-at-all")).toBe(true);
    expect(provider.supportsThinking("deepseek-ai/deepseek-r1")).toBe(false);
    expect(provider.supportsThinking("qwen3-32b")).toBe(false);
  });
});

describe("ClusterProvider request shape", () => {
  it("authenticates with the fixed local bearer and strips both cluster/ and local/ prefixes", async () => {
    const fetchMock = healthyStream();
    vi.stubGlobal("fetch", fetchMock);

    await collect(new ClusterProvider({}).stream(req()));

    const sent = outgoing(fetchMock);
    expect(sent.method).toBe("POST");
    expect(sent.headers).toEqual({
      Authorization: "Bearer dirgha-cluster-local",
      Accept: "text/event-stream",
      "Content-Type": "application/json",
    });
    expect(sent.body).toEqual({
      model: "llama-3.3-70b",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "hi" },
      ],
      stream: true,
      stream_options: { include_usage: true },
    });

    await collect(new ClusterProvider({}).stream(req({ model: "local/qwen3-32b" })));
    expect(outgoing(fetchMock, 1).body.model).toBe("qwen3-32b");

    // No prefix to strip: the id must pass through untouched.
    await collect(new ClusterProvider({}).stream(req({ model: "mistral-7b" })));
    expect(outgoing(fetchMock, 2).body.model).toBe("mistral-7b");
  });

  /**
   * The bearer is a shared secret the operator sets, not a fixed literal. The
   * daemon enforces it only when DIRGHA_CLUSTER_TOKEN is set (it binds loopback
   * by default and refuses a routable bind without one), so both sides read the
   * same variable.
   */
  it("sends DIRGHA_CLUSTER_TOKEN when it is set, and the local default otherwise", async () => {
    const fetchMock = healthyStream();
    vi.stubGlobal("fetch", fetchMock);

    await collect(new ClusterProvider({}).stream(req()));
    expect(outgoing(fetchMock, 0).headers.Authorization).toBe("Bearer dirgha-cluster-local");

    process.env.DIRGHA_CLUSTER_TOKEN = "operator-secret";
    try {
      await collect(new ClusterProvider({}).stream(req()));
      expect(outgoing(fetchMock, 1).headers.Authorization).toBe("Bearer operator-secret");
    } finally {
      delete process.env.DIRGHA_CLUSTER_TOKEN;
    }
  });

  it("sends temperature, max_tokens and tools only when the request carries them", async () => {
    const fetchMock = healthyStream();
    vi.stubGlobal("fetch", fetchMock);

    await collect(new ClusterProvider({}).stream(req()));
    const bare = outgoing(fetchMock).body;
    expect(bare).not.toHaveProperty("temperature");
    expect(bare).not.toHaveProperty("max_tokens");
    expect(bare).not.toHaveProperty("tools");

    await collect(
      new ClusterProvider({}).stream(
        req({
          temperature: 0.2,
          maxTokens: 128,
          tools: [
            {
              name: "list_nodes",
              description: "list cluster nodes",
              inputSchema: { type: "object", properties: {} },
            },
          ],
        }),
      ),
    );
    const full = outgoing(fetchMock, 1).body;
    expect(full.temperature).toBe(0.2);
    expect(full.max_tokens).toBe(128);
    expect(full.tools).toEqual([
      {
        type: "function",
        function: {
          name: "list_nodes",
          description: "list cluster nodes",
          parameters: { type: "object", properties: {} },
        },
      },
    ]);
  });
});

describe("ClusterProvider streaming", () => {
  it("maps coordinator SSE into the canonical event sequence", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        sseResponse([
          chunk({ content: "Hel" }),
          chunk({ content: "lo" }),
          chunk({}, "stop", {
            prompt_tokens: 3,
            completion_tokens: 2,
            prompt_tokens_details: { cached_tokens: 1 },
          }),
          "[DONE]",
        ]),
      ),
    );

    expect(await collect(new ClusterProvider({}).stream(req()))).toEqual([
      { type: "text_start" },
      { type: "text_delta", delta: "Hel" },
      { type: "text_delta", delta: "lo" },
      { type: "text_end" },
      { type: "stop_reason", reason: "end_turn" },
      { type: "usage", inputTokens: 3, outputTokens: 2, cachedTokens: 1 },
    ]);
  });

  it("ignores coordinator frames that are not valid JSON instead of dying", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        sseResponse(["### not json ###", chunk({ content: "still fine" }), "[DONE]"]),
      ),
    );

    expect(await collect(new ClusterProvider({}).stream(req()))).toEqual([
      { type: "text_start" },
      { type: "text_delta", delta: "still fine" },
      { type: "text_end" },
    ]);
  });
});

describe("ClusterProvider failure handling", () => {
  it("converts coordinator HTTP failures into error events, not rejections, preserving the body", async () => {
    // A 5xx is retryable per isRetryableStatus; 4xx is not. The event carries the
    // transport's classification rather than a recomputed one.
    const cases: Array<[number, string, string, boolean]> = [
      [401, "Unauthorized", "invalid cluster credential", false],
      [404, "Not Found", "unknown model: cluster/nope", false],
      [400, "Bad Request", "missing required field: messages", false],
      [403, "Forbidden", "policy denied: model not allowed on this cluster", false],
      [503, "Service Unavailable", "coordinator warming up", true],
    ];
    for (const [status, statusText, text, retryable] of cases) {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(new Response(text, { status, statusText })),
      );

      const events = await collect(new ClusterProvider({}).stream(req()));

      expect(events, `status ${status}`).toEqual([
        {
          type: "error",
          message: `Cluster inference failed: HTTP ${status} ${statusText}: ${text}`,
          ...(retryable ? INFERENCE_ERROR_RETRYABLE : INFERENCE_ERROR),
        },
      ]);
    }
  });

  /**
   * The transport classifies a 429 as retryable (http.ts isRetryableStatus), and
   * the catch now carries that flag instead of rebuilding it from the message
   * text. It used to land as not-retryable, so the agent loop never backed off a
   * transient coordinator rate limit.
   */
  it("carries the transport's retryable classification: a 429 from the coordinator is retryable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("slow down", { status: 429, statusText: "Too Many Requests" })),
    );

    const events = await collect(new ClusterProvider({}).stream(req()));

    expect(events).toEqual([
      {
        type: "error",
        message: "Cluster inference failed: HTTP 429 Too Many Requests: slow down",
        ...INFERENCE_ERROR_RETRYABLE,
      },
    ]);
  });

  it("reports an empty response body as an inference error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 200 })));

    const events = await collect(new ClusterProvider({}).stream(req()));

    expect(events).toEqual([
      {
        type: "error",
        message: "Cluster inference failed: Empty response body",
        ...INFERENCE_ERROR,
      },
    ]);
  });

  it("recognises a refused connection as the coordinator being down, and makes it retryable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new Error("connect ECONNREFUSED 127.0.0.1:54125")),
    );

    const events = await collect(new ClusterProvider({}).stream(req()));

    expect(events).toEqual([
      {
        type: "error",
        message:
          "Dirgha Cluster coordinator not reachable at http://localhost:54125/v1. " +
          "Run `dirgha cluster serve` to start the coordinator on port 54125.",
        reason: "coordinator_unreachable",
        retryable: true,
        userMessage:
          "The local cluster coordinator is not running. Start it with 'dirgha cluster serve' and try again.",
      },
    ]);
  });

  /**
   * What a dead coordinator ACTUALLY looks like under Node: undici rejects with
   * TypeError("fetch failed") and puts the errno on `.cause`, never on `.message`.
   * http.ts inspects only `.message`, so the string this catch matches on never
   * carried ECONNREFUSED - the branch above was dead in production and a
   * coordinator that was simply not running reported a generic inference error
   * with no remedy. The catch now reads `.cause` too, so this is recognised.
   */
  it("recognises a real Node fetch failure: 'fetch failed' with the errno only on error.cause", async () => {
    const failure = Object.assign(new TypeError("fetch failed"), {
      cause: new Error("connect ECONNREFUSED 127.0.0.1:54125"),
    });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(failure));

    const events = await collect(new ClusterProvider({}).stream(req()));

    expect(events).toEqual([
      {
        type: "error",
        message:
          "Dirgha Cluster coordinator not reachable at http://localhost:54125/v1. " +
          "Run `dirgha cluster serve` to start the coordinator on port 54125.",
        reason: "coordinator_unreachable",
        retryable: true,
        userMessage:
          "The local cluster coordinator is not running. Start it with 'dirgha cluster serve' and try again.",
      },
    ]);
  });

  it("keeps the events already streamed and appends the error when the coordinator dies mid-frame", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        streamThatDies([chunk({ content: "Hel" })], new Error("connection reset mid-frame")),
      ),
    );

    const events = await collect(new ClusterProvider({}).stream(req()));

    expect(events).toEqual([
      { type: "text_start" },
      { type: "text_delta", delta: "Hel" },
      { type: "text_end" },
      {
        type: "error",
        message: "Cluster inference failed: connection reset mid-frame",
        ...INFERENCE_ERROR,
      },
    ]);
  });

  it("stringifies a non-Error failure instead of crashing on `.message`", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        streamThatDies([chunk({ content: "Hel" })], "frame truncated at 70 bytes"),
      ),
    );

    const events = await collect(new ClusterProvider({}).stream(req()));

    expect(events).toEqual([
      { type: "text_start" },
      { type: "text_delta", delta: "Hel" },
      { type: "text_end" },
      {
        type: "error",
        message: "Cluster inference failed: frame truncated at 70 bytes",
        ...INFERENCE_ERROR,
      },
    ]);
  });

  it("aborts a hung coordinator request at the default 180s and converts it to an error event", async () => {
    vi.stubGlobal("fetch", hangingFetch());
    vi.useFakeTimers();

    const pending = collect(new ClusterProvider({}).stream(req()));
    await vi.advanceTimersByTimeAsync(180_000);

    expect(await pending).toEqual([
      {
        type: "error",
        message: "Cluster inference failed: Network error: Request timed out after 180000ms",
        ...INFERENCE_ERROR_RETRYABLE,
      },
    ]);
  });

  it("honours a custom timeoutMs", async () => {
    vi.stubGlobal("fetch", hangingFetch());

    const events = await collect(new ClusterProvider({ timeoutMs: 25 }).stream(req()));

    expect(events).toEqual([
      {
        type: "error",
        message: "Cluster inference failed: Network error: Request timed out after 25ms",
        ...INFERENCE_ERROR_RETRYABLE,
      },
    ]);
  });
});