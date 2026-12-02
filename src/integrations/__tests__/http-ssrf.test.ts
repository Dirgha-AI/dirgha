/**
 * T-74 (handoff): the integration HTTP helpers must dial a pinned address,
 * never follow a redirect, and treat `allowPrivateFetch` as an explicit policy.
 *
 * Every case injects both a resolver and a connector, so no test contacts a real
 * endpoint, a cloud metadata service, or third-party infrastructure.
 */
import { describe, expect, it } from "vitest";
import { Readable } from "node:stream";
import { jsonRequest, sseRequest } from "../http.js";
import type { ConnectorFn, ConnectorRequest, StreamConnectorFn } from "../../utils/safe-fetch.js";

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

function bufferedConnector(status: number, body: string, headers: Record<string, string> = {}) {
  const calls: ConnectorRequest[] = [];
  const connector: ConnectorFn = async (req) => {
    calls.push(req);
    return { status, headers, body: Buffer.from(body) };
  };
  return { connector, calls };
}

function streamingConnector(status: number, chunks: string[], headers: Record<string, string> = {}) {
  const calls: ConnectorRequest[] = [];
  const connector: StreamConnectorFn = async (req) => {
    calls.push(req);
    return { status, headers, stream: Readable.from(chunks.map((c) => Buffer.from(c))) };
  };
  return { connector, calls };
}

describe("integrations jsonRequest - SSRF (T-74)", () => {
  it("makes exactly one request to a public endpoint and dials the validated address", async () => {
    const { connector, calls } = bufferedConnector(200, JSON.stringify({ ok: true }), {
      "content-type": "application/json",
    });
    const out = await jsonRequest<{ ok: boolean }>({
      baseUrl: "https://api.example.com",
      path: "/v1/thing",
      method: "POST",
      token: "secret-token",
      body: { a: 1 },
      lookupFn: publicLookup,
      connector,
    });

    expect(out).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].url.toString()).toBe("https://api.example.com/v1/thing");
    expect(calls[0].address).toEqual({ address: "93.184.216.34", family: 4 });
    expect(calls[0].headers.Authorization).toBe("Bearer secret-token");
    expect(JSON.parse(calls[0].body as string)).toEqual({ a: 1 });
  });

  it("refuses a 302 to loopback and makes no second request", async () => {
    const { connector, calls } = bufferedConnector(302, "", { location: "http://127.0.0.1/latest/meta-data/" });
    await expect(
      jsonRequest({
        baseUrl: "https://api.example.com",
        path: "/v1/thing",
        token: "secret-token",
        lookupFn: publicLookup,
        connector,
      }),
    ).rejects.toThrow(/redirect refused/);
    // One dial only: the redirect was not followed, so the token never reached
    // the private destination.
    expect(calls).toHaveLength(1);
  });

  it("refuses a 302 to a public host outside the validated set", async () => {
    const { connector, calls } = bufferedConnector(302, "", { location: "https://evil.example.net/" });
    await expect(
      jsonRequest({
        baseUrl: "https://api.example.com",
        path: "/v1/thing",
        lookupFn: publicLookup,
        connector,
      }),
    ).rejects.toThrow(/redirect refused/);
    expect(calls).toHaveLength(1);
  });

  it("refuses a loopback target unless the policy explicitly allows private fetch", async () => {
    const refused = bufferedConnector(200, "{}");
    await expect(
      jsonRequest({
        baseUrl: "http://127.0.0.1:9099",
        path: "/health",
        allowPrivateFetch: false,
        connector: refused.connector,
      }),
    ).rejects.toThrow(/Request failed|SSRF/);
    expect(refused.calls).toHaveLength(0);

    const allowed = bufferedConnector(200, JSON.stringify({ ok: true }));
    const out = await jsonRequest<{ ok: boolean }>({
      baseUrl: "http://127.0.0.1:9099",
      path: "/health",
      allowPrivateFetch: true,
      policyReason: "local service allowed by enterprise policy",
      connector: allowed.connector,
    });
    expect(out).toEqual({ ok: true });
    expect(allowed.calls[0].address).toEqual({ address: "127.0.0.1", family: 4 });
  });

  it("refuses when DNS rebinds from public at validation to private", async () => {
    const { connector, calls } = bufferedConnector(200, "{}");
    const rebindLookup = async () => [{ address: "10.0.0.5", family: 4 }];
    await expect(
      jsonRequest({
        baseUrl: "https://rebind.example.com",
        path: "/v1",
        lookupFn: rebindLookup,
        connector,
      }),
    ).rejects.toThrow(/Request failed|SSRF|RFC1918/);
    expect(calls).toHaveLength(0);
  });

  it("aborts a hung request via the timeout and surfaces an IntegrationError", async () => {
    const hanging: ConnectorFn = (req) =>
      new Promise((_resolve, reject) => {
        req.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    await expect(
      jsonRequest({
        baseUrl: "https://api.example.com",
        path: "/v1",
        timeoutMs: 20,
        lookupFn: publicLookup,
        connector: hanging,
      }),
    ).rejects.toThrow(/Request failed/);
  });
});

describe("integrations sseRequest - SSRF (T-74)", () => {
  it("streams data events from a public endpoint", async () => {
    const { connector, calls } = streamingConnector(200, ["data: hello\n", "data: world\n\n"], {
      "content-type": "text/event-stream",
    });
    const events: string[] = [];
    for await (const event of await sseRequest({
      baseUrl: "https://api.example.com",
      path: "/events",
      lookupFn: publicLookup,
      streamConnector: connector,
    })) {
      events.push(event);
    }
    expect(events).toEqual(["hello", "world"]);
    expect(calls).toHaveLength(1);
    expect(calls[0].address).toEqual({ address: "93.184.216.34", family: 4 });
  });

  it("refuses a redirect and makes no second request", async () => {
    const { connector, calls } = streamingConnector(302, [], { location: "http://127.0.0.1/" });
    await expect(
      sseRequest({
        baseUrl: "https://api.example.com",
        path: "/events",
        token: "secret-token",
        lookupFn: publicLookup,
        streamConnector: connector,
      }),
    ).rejects.toThrow(/redirect refused/);
    expect(calls).toHaveLength(1);
  });

  it("refuses a loopback target unless the policy explicitly allows private fetch", async () => {
    const refused = streamingConnector(200, []);
    await expect(
      sseRequest({
        baseUrl: "http://127.0.0.1:9099",
        path: "/events",
        allowPrivateFetch: false,
        streamConnector: refused.connector,
      }),
    ).rejects.toThrow(/Request failed|SSRF/);
    expect(refused.calls).toHaveLength(0);
  });
});
