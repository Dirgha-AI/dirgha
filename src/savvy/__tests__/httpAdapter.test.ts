import { describe, expect, it } from "vitest";
import {
  SavvyBridgeError,
  SavvyHttpAdapter,
  resolveSavvyEndpoint,
  type FetchLike,
  type FetchResponseLike,
} from "../bridge.js";

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

function jsonResponse(value: unknown, status = 200): FetchResponseLike {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof value === "string" ? value : JSON.stringify(value)),
  };
}

function scriptedFetch(
  responder: (call: RecordedCall) => FetchResponseLike | Promise<FetchResponseLike>,
): { fetchFn: FetchLike; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchFn: FetchLike = async (url, init) => {
    const call: RecordedCall = {
      url,
      method: init.method,
      headers: init.headers,
      body: init.body,
    };
    calls.push(call);
    return responder(call);
  };
  return { fetchFn, calls };
}

const SNAPSHOT = {
  taskId: "t-1",
  phase: "running",
  intent: "open settings",
  target: "desktop",
  currentStep: null,
  detail: null,
  updatedAt: null,
};

describe("resolveSavvyEndpoint", () => {
  it("accepts loopback endpoints and refuses non-local ones by default", () => {
    expect(resolveSavvyEndpoint("http://127.0.0.1:8765/").baseUrl).toBe(
      "http://127.0.0.1:8765",
    );
    expect(resolveSavvyEndpoint("http://localhost:8765/api").baseUrl).toBe(
      "http://localhost:8765/api",
    );
    expect(() => resolveSavvyEndpoint("http://192.168.1.20:8765")).toThrowError(
      /refusing non-local Savvy endpoint/,
    );
    expect(() => resolveSavvyEndpoint("https://savvy.example.com")).toThrowError(
      /refusing non-local Savvy endpoint/,
    );
    expect(
      resolveSavvyEndpoint("https://savvy.example.com", {
        allowNonLocalEndpoints: true,
      }).loopback,
    ).toBe(false);
  });

  it("refuses credentials in URLs and non-HTTP schemes", () => {
    expect(() => resolveSavvyEndpoint("http://user:pass@127.0.0.1:8765")).toThrowError(
      /credentials/,
    );
    expect(() => resolveSavvyEndpoint("file:///tmp/savvy.sock")).toThrowError(
      /unsupported protocol/,
    );
    expect(() => resolveSavvyEndpoint("not a url")).toThrowError(/not a valid URL/);
  });
});

describe("SavvyHttpAdapter", () => {
  it("maps operations onto the local API and sends the bearer token", async () => {
    const { fetchFn, calls } = scriptedFetch((call) => {
      if (call.url.endsWith("/v1/tasks") && call.method === "POST") {
        return jsonResponse(SNAPSHOT);
      }
      if (call.url.includes("/events")) {
        return jsonResponse({ events: [] });
      }
      if (call.url.endsWith("/screenshots")) {
        return jsonResponse({ screenshots: [] });
      }
      if (call.url.endsWith("/capabilities")) {
        return jsonResponse({
          engine: "savvy",
          version: "0.2.0",
          dryRunDefault: true,
          taskControl: true,
          approvals: true,
          screenshots: true,
          surfaces: ["desktop", "browser"],
        });
      }
      if (call.url.endsWith("/health")) {
        return jsonResponse({ ok: true, engine: "savvy", version: "0.2.0" });
      }
      return jsonResponse(SNAPSHOT);
    });
    const adapter = new SavvyHttpAdapter({
      baseUrl: "http://127.0.0.1:8765",
      token: "local-token",
      fetchFn,
    });

    const health = await adapter.health();
    expect(health).toMatchObject({ available: true, engine: "savvy", version: "0.2.0" });
    const caps = await adapter.capabilities();
    expect(caps.taskControl).toBe(true);

    await adapter.startTask({ intent: "open settings", target: "desktop" });
    await adapter.status("t-1");
    await adapter.pause("t-1");
    await adapter.stop("t-1");
    await adapter.inject({ taskId: "t-1", text: "click save" });
    await adapter.respond({ taskId: "t-1", approvalId: "a-1", decision: "approve" });
    await adapter.events("t-1", { after: 3 });
    await adapter.screenshots("t-1");

    const summary = calls.map((call) => `${call.method} ${new URL(call.url).pathname}${new URL(call.url).search}`);
    expect(summary).toEqual([
      "GET /health",
      "GET /capabilities",
      "POST /v1/tasks",
      "GET /v1/tasks/t-1",
      "POST /v1/tasks/t-1/pause",
      "POST /v1/tasks/t-1/stop",
      "POST /v1/tasks/t-1/inject",
      "POST /v1/tasks/t-1/respond",
      "GET /v1/tasks/t-1/events?after=3",
      "GET /v1/tasks/t-1/screenshots",
    ]);
    expect(calls[2]!.body).toBe(JSON.stringify({ intent: "open settings", target: "desktop" }));
    expect(calls[6]!.body).toBe(JSON.stringify({ text: "click save" }));
    expect(calls[7]!.body).toBe(
      JSON.stringify({ approvalId: "a-1", decision: "approve" }),
    );
    expect(calls[0]!.headers["Authorization"]).toBe("Bearer local-token");
  });

  it("reports an unreachable engine as an honest unavailable health state", async () => {
    const adapter = new SavvyHttpAdapter({
      baseUrl: "http://127.0.0.1:8765",
      fetchFn: async () => {
        throw new Error("connect ECONNREFUSED 127.0.0.1:8765");
      },
    });
    const health = await adapter.health();
    expect(health.available).toBe(false);
    expect(health.reason).toContain("Savvy engine unreachable");
    await expect(adapter.status("t-1")).rejects.toMatchObject({
      code: "engine_unavailable",
    });
  });

  it("surfaces HTTP errors with reason and redacts the body", async () => {
    const { fetchFn } = scriptedFetch(() =>
      jsonResponse("failed with token=abcdef123456", 500),
    );
    const adapter = new SavvyHttpAdapter({ baseUrl: "http://127.0.0.1:8765", fetchFn });
    let caught: unknown;
    try {
      await adapter.status("t-1");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SavvyBridgeError);
    expect((caught as SavvyBridgeError).code).toBe("http_error");
    expect((caught as SavvyBridgeError).reason).toContain("returned 500");
    expect((caught as SavvyBridgeError).reason).not.toContain("abcdef123456");
  });

  it("maps 404 to not_found and malformed JSON to invalid_response", async () => {
    const notFound = new SavvyHttpAdapter({
      baseUrl: "http://127.0.0.1:8765",
      fetchFn: scriptedFetch(() => jsonResponse("missing", 404)).fetchFn,
    });
    await expect(notFound.status("t-1")).rejects.toMatchObject({ code: "not_found" });

    const malformed = new SavvyHttpAdapter({
      baseUrl: "http://127.0.0.1:8765",
      fetchFn: scriptedFetch(() => jsonResponse("not json")).fetchFn,
    });
    await expect(malformed.status("t-1")).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it("redacts events and decodes screenshots", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
    const { fetchFn } = scriptedFetch((call) => {
      if (call.url.includes("/events")) {
        return jsonResponse({
          events: [
            {
              seq: 1,
              taskId: "t-1",
              kind: "log",
              level: "info",
              message: "password=hunter2secret",
              at: null,
              approval: null,
            },
          ],
        });
      }
      return jsonResponse({
        screenshots: [
          {
            id: "s-1",
            taskId: "t-1",
            mediaType: "image/png",
            width: 10,
            height: 20,
            base64: png,
            capturedAt: null,
          },
        ],
      });
    });
    const adapter = new SavvyHttpAdapter({ baseUrl: "http://127.0.0.1:8765", fetchFn });
    const events = await adapter.events("t-1");
    expect(events[0]!.message).toBe("password=[REDACTED]");
    const shots = await adapter.screenshots("t-1");
    expect(shots[0]!.data).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  });

  it("fails closed when events or screenshots payloads have the wrong shape", async () => {
    const adapter = new SavvyHttpAdapter({
      baseUrl: "http://127.0.0.1:8765",
      fetchFn: scriptedFetch(() => jsonResponse({ events: "nope" })).fetchFn,
    });
    await expect(adapter.events("t-1")).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it("refuses to construct against a non-local endpoint", () => {
    expect(
      () => new SavvyHttpAdapter({ baseUrl: "http://10.0.0.5:8765", fetchFn: async () => jsonResponse({}) }),
    ).toThrowError(/refusing non-local/);
  });
});
