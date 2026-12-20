import { describe, expect, it } from "vitest";
import {
  ProviderRouter,
  ProviderRouterError,
  type RoutedProvider,
  type RoutedRequest,
  type RoutedResponse,
} from "../router.js";

interface FakeResponse extends RoutedResponse {
  statusCode: number;
  headers: Record<string, string>;
  destroyed: boolean;
}

function fakeResponse(statusCode: number): FakeResponse {
  const response: FakeResponse = {
    statusCode,
    headers: {},
    destroyed: false,
    destroy() {
      response.destroyed = true;
    },
  };
  return response;
}

const request: RoutedRequest = {
  method: "POST",
  path: "/v1/messages",
  headers: { "Content-Type": "application/json" },
  body: "{}",
};

const providers: RoutedProvider[] = [
  { id: "primary", baseUrl: "https://primary.example" },
  { id: "secondary", baseUrl: "https://secondary.example" },
];

describe("gateway provider router", () => {
  it("returns the first successful provider without touching fallbacks", async () => {
    const seen: string[] = [];
    const router = new ProviderRouter<FakeResponse>({
      providers,
      transport: async (provider) => {
        seen.push(provider.id);
        return fakeResponse(200);
      },
    });
    const result = await router.send(request);
    expect(result.provider.id).toBe("primary");
    expect(result.attempts).toBe(1);
    expect(seen).toEqual(["primary"]);
  });

  it("falls back in order on 429 and 5xx responses and destroys failed bodies", async () => {
    const seen: string[] = [];
    const destroyed: boolean[] = [];
    const cascade: RoutedProvider[] = [
      { id: "primary", baseUrl: "https://primary.example" },
      { id: "secondary", baseUrl: "https://secondary.example" },
      { id: "tertiary", baseUrl: "https://tertiary.example" },
    ];
    const router = new ProviderRouter<FakeResponse>({
      providers: cascade,
      backoffMs: 0,
      sleep: async () => {},
      transport: async (provider) => {
        seen.push(provider.id);
        if (provider.id === "primary") {
          const response = fakeResponse(429);
          const originalDestroy = response.destroy.bind(response);
          response.destroy = () => {
            originalDestroy();
            destroyed.push(true);
          };
          return response;
        }
        if (provider.id === "secondary") {
          const response = fakeResponse(503);
          const originalDestroy = response.destroy.bind(response);
          response.destroy = () => {
            originalDestroy();
            destroyed.push(true);
          };
          return response;
        }
        return fakeResponse(200);
      },
    });
    const result = await router.send(request);
    expect(seen).toEqual(["primary", "secondary", "tertiary"]);
    expect(result.provider.id).toBe("tertiary");
    expect(result.attempts).toBe(3);
    expect(destroyed).toEqual([true, true]);
  });

  it("retries network errors up to maxAttempts and reports the attempt count", async () => {
    const seen: string[] = [];
    const router = new ProviderRouter<FakeResponse>({
      providers,
      maxAttempts: 2,
      failureThreshold: 10,
      backoffMs: 0,
      sleep: async () => {},
      transport: async (provider) => {
        seen.push(provider.id);
        throw new Error("connect ECONNREFUSED");
      },
    });
    await expect(router.send(request)).rejects.toMatchObject({
      name: "ProviderRouterError",
      kind: "network",
      attempts: 2,
    });
    expect(seen).toEqual(["primary", "secondary"]);
  });

  it("does not retry 4xx auth or validation errors", async () => {
    const seen: string[] = [];
    const router = new ProviderRouter<FakeResponse>({
      providers,
      backoffMs: 0,
      sleep: async () => {},
      transport: async (provider) => {
        seen.push(provider.id);
        return fakeResponse(401);
      },
    });
    const result = await router.send(request);
    expect(result.provider.id).toBe("primary");
    expect(result.response.statusCode).toBe(401);
    expect(seen).toEqual(["primary"]);
  });

  it("throws when every provider is exhausted with a retryable status", async () => {
    const router = new ProviderRouter<FakeResponse>({
      providers: [providers[0]],
      maxAttempts: 3,
      failureThreshold: 5,
      backoffMs: 0,
      sleep: async () => {},
      transport: async () => fakeResponse(502),
    });
    await expect(router.send(request)).rejects.toMatchObject({
      kind: "http_status",
      statusCode: 502,
      attempts: 3,
    });
  });

  it("cools down repeatedly failing providers and fails closed when none are healthy", async () => {
    let now = 1_000;
    const seen: string[] = [];
    const router = new ProviderRouter<FakeResponse>({
      providers: [providers[0]],
      maxAttempts: 1,
      failureThreshold: 1,
      cooldownMs: 5_000,
      now: () => now,
      sleep: async () => {},
      transport: async (provider) => {
        seen.push(provider.id);
        return fakeResponse(503);
      },
    });
    await expect(router.send(request)).rejects.toBeInstanceOf(ProviderRouterError);
    expect(router.describeProviders()[0]).toMatchObject({ healthy: false, failures: 1 });

    await expect(router.send(request)).rejects.toMatchObject({ kind: "no_healthy_provider", attempts: 0 });
    expect(seen).toEqual(["primary"]);

    now += 5_001;
    expect(router.describeProviders()[0].healthy).toBe(true);
    await expect(router.send(request)).rejects.toMatchObject({ kind: "http_status" });
    expect(seen).toEqual(["primary", "primary"]);
  });

  it("uses deterministic injected sleep delays for retries", async () => {
    const delays: number[] = [];
    const router = new ProviderRouter<FakeResponse>({
      providers,
      maxAttempts: 3,
      failureThreshold: 10,
      backoffMs: 25,
      sleep: async (ms) => { delays.push(ms); },
      transport: async () => fakeResponse(500),
    });
    await expect(router.send(request)).rejects.toMatchObject({ kind: "http_status" });
    expect(delays).toEqual([25, 50]);
  });

  it("validates provider URLs and rejects empty provider lists", () => {
    expect(() => new ProviderRouter({ providers: [] })).toThrow(/at least one provider/);
    expect(() => new ProviderRouter({ providers: [{ id: "a", baseUrl: "http://api.example.com" }] }))
      .toThrow(/https/);
    expect(() => new ProviderRouter({
      providers: [
        { id: "a", baseUrl: "https://api.example.com" },
        { id: "a", baseUrl: "https://backup.example.com" },
      ],
    })).toThrow(/unique/);
  });

  it("stops before a new attempt when the request is aborted", async () => {
    const controller = new AbortController();
    let calls = 0;
    const router = new ProviderRouter<FakeResponse>({
      providers,
      backoffMs: 0,
      sleep: async () => {},
      transport: async () => {
        calls += 1;
        controller.abort();
        return fakeResponse(503);
      },
    });
    await expect(router.send({ ...request, signal: controller.signal })).rejects.toMatchObject({
      kind: "network",
    });
    expect(calls).toBe(1);
  });
});
