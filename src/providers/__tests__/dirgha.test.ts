/**
 * Dirgha gateway adapter tests.
 *
 * No network and no real key: the transport is `fetch`, so it is stubbed and
 * fed canned SSE — the same approach http.test.ts already uses. The bearer
 * token is read from ~/.dirgha/credentials.json, and under this suite
 * os.homedir() points at a throwaway per-file sandbox (see
 * src/__tests__/setup/hermetic-home.ts), so these tests plant and delete a
 * credentials file inside that sandbox and never touch the real home.
 *
 * The value here is in the conditionals, not the happy path: which token
 * source wins, when an on-disk token counts as expired (the five-minute
 * buffer), which gateway failures are retryable, and what a stream that dies
 * mid-frame looks like to the kernel.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { DirghaProvider } from "../dirgha.js";
import { ProviderError } from "../iface.js";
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

/**
 * Collect events; if the stream dies mid-frame, keep the events seen so far
 * plus the raw thrown value. Generator `finally` blocks run during unwind,
 * so closing events (text_end) are still delivered before the rejection
 * surfaces.
 */
async function collectOutcome(
  iterable: AsyncIterable<AgentEvent>,
): Promise<{ events: AgentEvent[]; error?: unknown }> {
  const events: AgentEvent[] = [];
  try {
    for await (const event of iterable) events.push(event);
  } catch (error) {
    return { events, error };
  }
  return { events };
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
    model: "dirgha/openai/gpt-4o",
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

// -------------------------------------------------------- sandbox credentials

/** A fixture, never a real credential. */
const VALID_TOKEN = "tok-file-4f8a21";

function sandboxCredPath(): string {
  return join(homedir(), ".dirgha", "credentials.json");
}

function plantCredentials(credentials: unknown): void {
  mkdirSync(join(homedir(), ".dirgha"), { recursive: true });
  writeFileSync(
    sandboxCredPath(),
    typeof credentials === "string" ? credentials : JSON.stringify(credentials),
  );
}

function clearCredentials(): void {
  rmSync(join(homedir(), ".dirgha"), { recursive: true, force: true });
}

beforeEach(() => {
  clearCredentials();
  // Never let the developer's real environment leak into a test: both the
  // BYOK fallback and the gateway base URL can be set in the real shell.
  vi.stubEnv("OPENROUTER_API_KEY", undefined);
  vi.stubEnv("DIRGHA_API_BASE", undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  clearCredentials();
});

describe("DirghaProvider bearer resolution", () => {
  beforeEach(() => {
    // Expiry is compared against Date.now() with a five-minute buffer; pin the
    // clock so the boundary cases below are exact instead of lucky.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-02T12:00:00.000Z"));
  });

  it("prefers the credentials-file token over the environment key", async () => {
    plantCredentials({
      token: VALID_TOKEN,
      userId: "u_1",
      email: "a@b.test",
      expiresAt: "2026-12-02T12:10:00.000Z",
    });
    vi.stubEnv("OPENROUTER_API_KEY", "sk-test-env-unused");
    const fetchMock = healthyStream();
    vi.stubGlobal("fetch", fetchMock);

    await collect(new DirghaProvider({}).stream(req()));

    expect(outgoing(fetchMock).headers["Authorization"]).toBe(`Bearer ${VALID_TOKEN}`);
  });

  it("sends OPENROUTER_API_KEY as the bearer when there is no credentials file", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "sk-test-env");
    const fetchMock = healthyStream();
    vi.stubGlobal("fetch", fetchMock);

    await collect(new DirghaProvider({}).stream(req()));

    expect(outgoing(fetchMock).headers["Authorization"]).toBe("Bearer sk-test-env");
  });

  it("falls back to the environment key for every expired or unusable token", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "sk-test-env");
    // now is pinned to 12:00:00; a token only counts when it outlives the
    // five-minute buffer (expires > now + 300_000).
    const cases: unknown[] = [
      { token: "tok-expired", userId: "u", email: "e", expiresAt: "2026-12-02T11:00:00.000Z" },
      { token: "tok-in-buffer", userId: "u", email: "e", expiresAt: "2026-12-02T12:04:59.999Z" },
      // Exactly on the edge: the check is a strict `>`, so this is rejected.
      { token: "tok-on-edge", userId: "u", email: "e", expiresAt: "2026-12-02T12:05:00.000Z" },
      // Unparseable expiry: the comparison is with NaN, which is never `>`.
      { token: "tok-bad-clock", userId: "u", email: "e", expiresAt: "not-a-timestamp" },
      { token: "", userId: "u", email: "e", expiresAt: "2027-01-01T00:00:00.000Z" },
      { userId: "u", email: "e", expiresAt: "2027-01-01T00:00:00.000Z" },
      // A non-string token is truthy, but `.length` is undefined and so it
      // never passes the `length > 0` half of the guard.
      { token: 12345, userId: "u", email: "e", expiresAt: "2027-01-01T00:00:00.000Z" },
    ];
    for (const credentials of cases) {
      plantCredentials(credentials);
      const fetchMock = healthyStream();
      vi.stubGlobal("fetch", fetchMock);

      await collect(new DirghaProvider({}).stream(req()));

      expect(outgoing(fetchMock).headers["Authorization"], JSON.stringify(credentials)).toBe(
        "Bearer sk-test-env",
      );
    }
  });

  it("keeps a token that outlives the buffer by a single millisecond", async () => {
    plantCredentials({
      token: VALID_TOKEN,
      userId: "u_1",
      email: "a@b.test",
      expiresAt: "2026-12-02T12:05:00.001Z",
    });
    const fetchMock = healthyStream();
    vi.stubGlobal("fetch", fetchMock);

    await collect(new DirghaProvider({}).stream(req()));

    expect(outgoing(fetchMock).headers["Authorization"]).toBe(`Bearer ${VALID_TOKEN}`);
  });

  it("falls back to the environment key when the file is unreadable or not JSON", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "sk-test-env");
    const fetchMock = healthyStream();

    // A directory squatting on the file path makes readFileSync throw EISDIR,
    // which the try/catch in loadToken must swallow.
    mkdirSync(sandboxCredPath(), { recursive: true });
    vi.stubGlobal("fetch", fetchMock);
    await collect(new DirghaProvider({}).stream(req()));
    expect(outgoing(fetchMock).headers["Authorization"]).toBe("Bearer sk-test-env");

    rmSync(sandboxCredPath(), { recursive: true, force: true });
    plantCredentials("this is not json {{{");
    await collect(new DirghaProvider({}).stream(req()));
    expect(outgoing(fetchMock, 1).headers["Authorization"]).toBe("Bearer sk-test-env");
  });
});

describe("DirghaProvider without any credential", () => {
  it("constructs lazily, then fails on first stream with both remedies in the message", async () => {
    expect(() => new DirghaProvider({})).not.toThrow();

    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await collectOutcome(new DirghaProvider({}).stream(req()));
    expect(outcome.error).toBeInstanceOf(ProviderError);
    const err = outcome.error as ProviderError;
    expect(err.provider).toBe("dirgha");
    expect(err.retryable).toBe(false);
    expect(err.message).toContain("dirgha login");
    expect(err.message).toContain("OPENROUTER_API_KEY");
    // No key means no request ever leaves the process.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("treats an empty-string OPENROUTER_API_KEY as no key at all", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await collectOutcome(new DirghaProvider({}).stream(req()));
    expect(outcome.error).toBeInstanceOf(ProviderError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("DirghaProvider request shape", () => {
  it("posts to the default gateway with dirgha/ stripped and OpenRouter attribution headers", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "sk-test");
    const fetchMock = healthyStream();
    vi.stubGlobal("fetch", fetchMock);

    await collect(new DirghaProvider({}).stream(req()));

    const sent = outgoing(fetchMock);
    expect(sent.url).toBe("https://api.dirgha.ai/v1/chat/completions");
    expect(sent.method).toBe("POST");
    expect(sent.headers).toEqual({
      Authorization: "Bearer sk-test",
      Accept: "text/event-stream",
      "Content-Type": "application/json",
      "HTTP-Referer": "https://dirgha.ai",
      "X-Title": "dirgha-cli",
    });
    expect(sent.body).toEqual({
      model: "openai/gpt-4o",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "hi" },
      ],
      stream: true,
      stream_options: { include_usage: true },
    });
  });

  it("forwards a model id that carries no dirgha/ prefix unchanged", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "sk-test");
    const fetchMock = healthyStream();
    vi.stubGlobal("fetch", fetchMock);

    await collect(new DirghaProvider({}).stream(req({ model: "mistral/mistral-large" })));

    expect(outgoing(fetchMock).body.model).toBe("mistral/mistral-large");
  });

  it("prefers config.baseUrl over DIRGHA_API_BASE over the default, trimming trailing slashes", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "sk-test");
    vi.stubEnv("DIRGHA_API_BASE", "https://gw.env.example/");

    const both = healthyStream();
    vi.stubGlobal("fetch", both);
    await collect(new DirghaProvider({ baseUrl: "https://gw.config.example///" }).stream(req()));
    expect(outgoing(both).url).toBe("https://gw.config.example/v1/chat/completions");

    const fromEnv = healthyStream();
    vi.stubGlobal("fetch", fromEnv);
    await collect(new DirghaProvider({}).stream(req()));
    expect(outgoing(fromEnv).url).toBe("https://gw.env.example/v1/chat/completions");

    vi.stubEnv("DIRGHA_API_BASE", undefined);
    const fallback = healthyStream();
    vi.stubGlobal("fetch", fallback);
    await collect(new DirghaProvider({}).stream(req()));
    expect(outgoing(fallback).url).toBe("https://api.dirgha.ai/v1/chat/completions");
  });

  /**
   * An empty-string DIRGHA_API_BASE used to be kept by `??` (it is not null), so
   * the adapter built a relative "/v1/chat/completions" URL that fetch cannot
   * resolve. A blank value is now treated as unset and falls back to the default.
   */
  it("falls back to the default gateway when DIRGHA_API_BASE is an empty string", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "sk-test");
    vi.stubEnv("DIRGHA_API_BASE", "");
    const fetchMock = healthyStream();
    vi.stubGlobal("fetch", fetchMock);

    await collect(new DirghaProvider({}).stream(req()));

    expect(outgoing(fetchMock).url).toBe("https://api.dirgha.ai/v1/chat/completions");
  });

  it("falls back to the default gateway when config.baseUrl is an empty string", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "sk-test");
    vi.stubEnv("DIRGHA_API_BASE", undefined);
    const fetchMock = healthyStream();
    vi.stubGlobal("fetch", fetchMock);

    await collect(new DirghaProvider({ baseUrl: "" }).stream(req()));

    expect(outgoing(fetchMock).url).toBe("https://api.dirgha.ai/v1/chat/completions");
  });

  it("sends temperature, max_tokens and tools only when the request carries them", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "sk-test");
    const fetchMock = healthyStream();
    vi.stubGlobal("fetch", fetchMock);

    await collect(new DirghaProvider({}).stream(req()));
    const bare = outgoing(fetchMock).body;
    expect(bare).not.toHaveProperty("temperature");
    expect(bare).not.toHaveProperty("max_tokens");
    expect(bare).not.toHaveProperty("tools");

    await collect(
      new DirghaProvider({}).stream(
        req({
          temperature: 0.4,
          maxTokens: 512,
          tools: [
            {
              name: "read_file",
              description: "read a file",
              inputSchema: { type: "object", properties: { path: { type: "string" } } },
            },
          ],
        }),
      ),
    );
    const full = outgoing(fetchMock, 1).body;
    expect(full.temperature).toBe(0.4);
    expect(full.max_tokens).toBe(512);
    expect(full.tools).toEqual([
      {
        type: "function",
        function: {
          name: "read_file",
          description: "read a file",
          parameters: { type: "object", properties: { path: { type: "string" } } },
        },
      },
    ]);
  });
});

describe("DirghaProvider capability advertisement", () => {
  it("supports tools for every model behind the gateway", () => {
    const provider = new DirghaProvider({});
    expect(provider.supportsTools("openai/gpt-4o")).toBe(true);
    expect(provider.supportsTools("anything-at-all")).toBe(true);
  });

  it("limits thinking support to deepseek, claude-opus and openai o-series models", () => {
    const provider = new DirghaProvider({});
    expect(provider.supportsThinking("deepseek-ai/deepseek-r1")).toBe(true);
    expect(provider.supportsThinking("anthropic/claude-opus-4")).toBe(true);
    expect(provider.supportsThinking("openai/o1")).toBe(true);
    expect(provider.supportsThinking("openai/o3-mini")).toBe(true);
    expect(provider.supportsThinking("openai/gpt-4o")).toBe(false);
    expect(provider.supportsThinking("anthropic/claude-sonnet-4")).toBe(false);
    expect(provider.supportsThinking("meta-llama/llama-3.3")).toBe(false);
    // stream() strips a leading `dirgha/` before forwarding to the gateway, so the
    // model that actually runs is the bare id. This predicate normalises the same
    // way; it used to test the caller-facing id and advertise "no thinking" for a
    // model the gateway would run with reasoning available.
    expect(provider.supportsThinking("dirgha/deepseek-ai/deepseek-r1")).toBe(true);
    expect(provider.supportsThinking("dirgha/openai/o3-mini")).toBe(true);
    expect(provider.supportsThinking("dirgha/meta-llama/llama-3.3")).toBe(false);
  });
});

describe("DirghaProvider failure classification", () => {
  it("marks 429, 408 and 5xx retryable but 400/401/403/404 not, preserving status", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "sk-test");
    const cases: Array<[number, string, boolean]> = [
      [429, "Too Many Requests", true],
      [408, "Request Timeout", true],
      [503, "Service Unavailable", true],
      [400, "Bad Request", false],
      [401, "Unauthorized", false],
      [403, "Forbidden", false],
      [404, "Not Found", false],
    ];
    for (const [status, statusText, retryable] of cases) {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(`gateway said ${status}`, { status, statusText }),
        ),
      );

      const outcome = await collectOutcome(new DirghaProvider({}).stream(req()));

      expect(outcome.error, `status ${status}`).toBeInstanceOf(ProviderError);
      const err = outcome.error as ProviderError;
      expect(err.status, `status ${status}`).toBe(status);
      expect(err.retryable, `status ${status}`).toBe(retryable);
      expect(err.provider, `status ${status}`).toBe("dirgha");
      // The stream died before any text was emitted.
      expect(outcome.events, `status ${status}`).toEqual([]);
    }
  });

  it("carries the gateway's error body into the refusal message", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "sk-test");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ error: { message: "unknown model: nope/nope" } }),
          { status: 404, statusText: "Not Found" },
        ),
      ),
    );

    const outcome = await collectOutcome(new DirghaProvider({}).stream(req()));

    expect(outcome.error).toBeInstanceOf(ProviderError);
    const err = outcome.error as ProviderError;
    expect(err.message).toContain("HTTP 404 Not Found");
    expect(err.message).toContain("unknown model: nope/nope");
  });

  it("rejects a 200 with no body as a non-retryable error", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "sk-test");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 200 })));

    const outcome = await collectOutcome(new DirghaProvider({}).stream(req()));

    expect(outcome.error).toBeInstanceOf(ProviderError);
    const err = outcome.error as ProviderError;
    expect(err.message).toBe("Empty response body");
    expect(err.provider).toBe("dirgha");
    expect(err.retryable).toBe(false);
    expect(err.status).toBeUndefined();
  });

  it("skips gateway frames that are not valid JSON and keeps streaming", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "sk-test");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        sseResponse(["### not json ###", chunk({ content: "still fine" }), "[DONE]"]),
      ),
    );

    const events = await collect(new DirghaProvider({}).stream(req()));

    expect(events).toEqual([
      { type: "text_start" },
      { type: "text_delta", delta: "still fine" },
      { type: "text_end" },
    ]);
  });

  it("flushes open events, then wraps a mid-frame transport failure in a ProviderError", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "sk-test");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        streamThatDies([chunk({ content: "Hel" })], new Error("connection reset mid-frame")),
      ),
    );

    const outcome = await collectOutcome(new DirghaProvider({}).stream(req()));

    expect(outcome.events).toEqual([
      { type: "text_start" },
      { type: "text_delta", delta: "Hel" },
      { type: "text_end" },
    ]);
    // The events seen so far are still delivered, but the failure is a typed
    // ProviderError - the same surface the HTTP-status path already used - not a
    // raw Error the agent loop would have to special-case.
    expect(outcome.error).toBeInstanceOf(ProviderError);
    expect((outcome.error as ProviderError).provider).toBe("dirgha");
    expect((outcome.error as Error).message).toContain("connection reset mid-frame");
  });

  it("aborts a hung gateway request at the default 120s and marks it retryable", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "sk-test");
    vi.stubGlobal("fetch", hangingFetch());
    vi.useFakeTimers();

    const pending = collectOutcome(new DirghaProvider({}).stream(req()));
    await vi.advanceTimersByTimeAsync(120_000);
    const outcome = await pending;

    expect(outcome.error).toBeInstanceOf(ProviderError);
    const err = outcome.error as ProviderError;
    expect(err.retryable).toBe(true);
    // The default is observable through the abort message: 120_000 reached
    // the transport verbatim.
    expect(err.message).toContain("Request timed out after 120000ms");
  });

  it("honours a custom timeoutMs", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "sk-test");
    vi.stubGlobal("fetch", hangingFetch());

    const outcome = await collectOutcome(new DirghaProvider({ timeoutMs: 25 }).stream(req()));

    expect(outcome.error).toBeInstanceOf(ProviderError);
    expect((outcome.error as ProviderError).message).toContain("Request timed out after 25ms");
  });
});