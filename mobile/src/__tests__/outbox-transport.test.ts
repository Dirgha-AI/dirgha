import { describe, expect, it } from "vitest";
import {
  ATTEMPT_HEADER,
  createFetchTransport,
  IDEMPOTENCY_HEADER,
  parseRetryAfter,
  REQUEST_HASH_HEADER,
  type FetchLike,
} from "../outbox/transport";
import type { OutboxSendRequest } from "../outbox/types";

function response(
  status: number,
  body: string | undefined,
  headers: Record<string, string> = {},
): Response {
  const lower = new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  return {
    status,
    headers: { get: (name: string) => lower.get(name.toLowerCase()) ?? null },
    json: async () => JSON.parse(body ?? "null"),
    text: async () => body ?? "",
  } as unknown as Response;
}

const request: OutboxSendRequest = {
  itemId: "ob_1",
  idempotencyKey: "idem-1",
  requestHash: "hash-1",
  kind: "prompt",
  method: "POST",
  url: "https://api.example.test/runs",
  body: { text: "hello" },
  attempt: 2,
};

describe("parseRetryAfter", () => {
  it("parses seconds", () => {
    expect(parseRetryAfter("3")).toBe(3_000);
    expect(parseRetryAfter(" 0 ")).toBe(0);
  });

  it("parses an HTTP date relative to now", () => {
    const now = Date.parse("2026-12-19T12:00:00.000Z");
    expect(parseRetryAfter("Sat, 19 Dec 2026 12:00:05 GMT", now)).toBe(5_000);
  });

  it("ignores empty, negative-past and malformed values", () => {
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter("")).toBeUndefined();
    expect(parseRetryAfter("soon")).toBeUndefined();
    expect(parseRetryAfter("Sat, 19 Dec 2026 11:00:00 GMT", Date.parse("2026-12-19T12:00:00.000Z"))).toBe(0);
  });
});

describe("createFetchTransport", () => {
  it("sends the idempotency, hash and attempt headers with a JSON body", async () => {
    const calls: Array<{ input: string; init?: RequestInit }> = [];
    const fetchImpl: FetchLike = async (input, init) => {
      calls.push({ input, init });
      return response(200, JSON.stringify({ ok: true }), { "content-type": "application/json" });
    };

    const result = await createFetchTransport(fetchImpl).send(request);
    expect(result).toEqual({ status: 200, body: { ok: true }, retryAfterMs: undefined });
    expect(calls).toHaveLength(1);
    expect(calls[0].input).toBe("https://api.example.test/runs");
    expect(calls[0].init?.method).toBe("POST");
    const headers = calls[0].init?.headers as Record<string, string>;
    expect(headers[IDEMPOTENCY_HEADER]).toBe("idem-1");
    expect(headers[REQUEST_HASH_HEADER]).toBe("hash-1");
    expect(headers[ATTEMPT_HEADER]).toBe("2");
    expect(headers["Content-Type"]).toBe("application/json");
    expect(calls[0].init?.body).toBe('{"text":"hello"}');
  });

  it("omits the content type when there is no body", async () => {
    let headers: Record<string, string> = {};
    const fetchImpl: FetchLike = async (_input, init) => {
      headers = init?.headers as Record<string, string>;
      return response(204, undefined);
    };
    const result = await createFetchTransport(fetchImpl).send({ ...request, body: undefined });
    expect(result.body).toBeUndefined();
    expect(headers["Content-Type"]).toBeUndefined();
  });

  it("surfaces Retry-After in milliseconds", async () => {
    const fetchImpl: FetchLike = async () =>
      response(429, JSON.stringify({ message: "slow down" }), {
        "content-type": "application/json",
        "retry-after": "2",
      });
    const result = await createFetchTransport(fetchImpl).send(request);
    expect(result.status).toBe(429);
    expect(result.retryAfterMs).toBe(2_000);
    expect(result.body).toEqual({ message: "slow down" });
  });

  it("returns plain text bodies untouched", async () => {
    const fetchImpl: FetchLike = async () => response(500, "upstream exploded");
    const result = await createFetchTransport(fetchImpl).send(request);
    expect(result.body).toBe("upstream exploded");
  });

  it("propagates transport errors so the outbox can back off", async () => {
    const fetchImpl: FetchLike = async () => {
      throw new Error("network down");
    };
    await expect(createFetchTransport(fetchImpl).send(request)).rejects.toThrow("network down");
  });
});
