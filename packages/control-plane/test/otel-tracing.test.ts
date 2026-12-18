/**
 * Optional OTLP/HTTP trace export for control-plane HTTP requests.
 *
 * Boots the real app on an ephemeral port and points it at a local `node:http`
 * capture server: enabled export sends one span to `/v1/traces`, while an
 * unset or invalid endpoint sends nothing and never breaks the request.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { api, startTestServer } from "./support.ts";
import { emitOtelSpan, otelEndpoint, parseTraceparent } from "../src/observability/otel.ts";

const ENV_ENDPOINT = "OTEL_EXPORTER_OTLP_ENDPOINT";
const ENV_HEADERS = "OTEL_EXPORTER_OTLP_HEADERS";
const ENV_DISABLED = "OTEL_SDK_DISABLED";

const savedEnv = {
  endpoint: process.env[ENV_ENDPOINT],
  headers: process.env[ENV_HEADERS],
  disabled: process.env[ENV_DISABLED],
};

function restoreEnv(): void {
  for (const [name, value] of [
    [ENV_ENDPOINT, savedEnv.endpoint],
    [ENV_HEADERS, savedEnv.headers],
    [ENV_DISABLED, savedEnv.disabled],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

after(() => {
  restoreEnv();
});

interface CaptureRequest {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

interface CaptureServer {
  url: string;
  captured: CaptureRequest[];
  next(timeoutMs?: number): Promise<CaptureRequest>;
  close(): Promise<void>;
}

async function startCapture(): Promise<CaptureServer> {
  const captured: CaptureRequest[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      captured.push({
        method: req.method ?? "",
        path: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    captured,
    async next(timeoutMs = 2000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (captured.length > 0) return captured[0] as CaptureRequest;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error(`no OTLP request captured within ${timeoutMs}ms`);
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function attributes(list: Array<{ key: string; value: OtlpAttributeValue }>): Record<string, OtlpAttributeValue> {
  return Object.fromEntries(list.map((entry) => [entry.key, entry.value]));
}

interface OtlpAttributeValue {
  stringValue?: string;
  intValue?: string;
  [key: string]: unknown;
}

interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: Array<{ key: string; value: OtlpAttributeValue }>;
  status: { code: number };
}

interface OtlpPayload {
  resourceSpans: Array<{
    resource: { attributes: Array<{ key: string; value: OtlpAttributeValue }> };
    scopeSpans: Array<{ scope: { name: string }; spans: OtlpSpan[] }>;
  }>;
}

describe("otel tracing", () => {
  it("exports one OTLP span for a real control-plane request and respects traceparent", async () => {
    const capture = await startCapture();
    const server = await startTestServer();
    try {
      process.env[ENV_ENDPOINT] = `${capture.url}/`;
      process.env[ENV_HEADERS] = "x-other=ignored, authorization=Bearer otel-test-token";
      delete process.env[ENV_DISABLED];

      const traceparent = "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01";
      const response = await api(server.baseUrl, "GET", "/api/v1/health", {
        headers: { traceparent },
      });
      assert.equal(response.status, 200);

      const request = await capture.next(2000);
      assert.equal(request.method, "POST");
      assert.equal(request.path, "/v1/traces");
      assert.equal(request.headers["content-type"], "application/json");
      assert.equal(request.headers.authorization, "Bearer otel-test-token");

      const payload = JSON.parse(request.body) as OtlpPayload;
      assert.equal(payload.resourceSpans.length, 1);
      const resourceSpan = payload.resourceSpans[0]!;
      const resourceAttrs = attributes(resourceSpan.resource.attributes);
      assert.equal(resourceAttrs["service.name"]?.stringValue, "dirgha-control-plane");

      assert.equal(resourceSpan.scopeSpans.length, 1);
      const scopeSpan = resourceSpan.scopeSpans[0]!;
      assert.equal(scopeSpan.scope.name, "dirgha-control-plane");
      assert.equal(scopeSpan.spans.length, 1);
      const span = scopeSpan.spans[0]!;

      assert.equal(span.name, "GET /api/v1/health");
      assert.equal(span.kind, 2);
      assert.equal(span.traceId, "0123456789abcdef0123456789abcdef");
      assert.equal(span.parentSpanId, "0123456789abcdef");
      assert.match(span.spanId, /^[0-9a-f]{16}$/);
      assert.match(span.traceId, /^[0-9a-f]{32}$/);
      assert.match(span.startTimeUnixNano, /^\d+$/);
      assert.match(span.endTimeUnixNano, /^\d+$/);
      const deltaNanos = BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano);
      assert.ok(deltaNanos >= 0n && deltaNanos % 1_000_000n === 0n, "duration is a whole number of ms");

      const attrs = attributes(span.attributes);
      assert.equal(attrs["http.request.method"]?.stringValue, "GET");
      assert.equal(attrs["http.route"]?.stringValue, "/api/v1/health");
      assert.equal(attrs["http.response.status_code"]?.intValue, "200");
      assert.equal(attrs["http.response.status_class"]?.stringValue, "2xx");
      assert.equal((attrs["request.id"]?.stringValue as string).length > 0, true);
      assert.deepEqual(span.status, { code: 0 });
    } finally {
      restoreEnv();
      await server.close();
      await capture.close();
    }
  });

  it("sends nothing when the endpoint is unset", async () => {
    const capture = await startCapture();
    const server = await startTestServer();
    try {
      delete process.env[ENV_ENDPOINT];
      delete process.env[ENV_HEADERS];
      delete process.env[ENV_DISABLED];

      const response = await api(server.baseUrl, "GET", "/api/v1/health");
      assert.equal(response.status, 200);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(capture.captured.length, 0);
    } finally {
      restoreEnv();
      await server.close();
      await capture.close();
    }
  });

  it("ignores an invalid endpoint without throwing or breaking the request", async () => {
    const capture = await startCapture();
    const server = await startTestServer();
    try {
      process.env[ENV_ENDPOINT] = "not a url";
      delete process.env[ENV_DISABLED];

      assert.equal(otelEndpoint(), null);
      const response = await api(server.baseUrl, "GET", "/api/v1/health");
      assert.equal(response.status, 200);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(capture.captured.length, 0);
    } finally {
      restoreEnv();
      await server.close();
      await capture.close();
    }
  });

  it("derives a trace id when no traceparent is sent and marks 5xx spans as errors", async () => {
    const capture = await startCapture();
    try {
      process.env[ENV_ENDPOINT] = capture.url;
      delete process.env[ENV_HEADERS];
      delete process.env[ENV_DISABLED];

      emitOtelSpan({
        method: "POST",
        route: "/api/v1/workspaces/:id/things",
        status: 503,
        durationMs: 12,
        requestId: "req-alpha-001",
      });

      const request = await capture.next(2000);
      const payload = JSON.parse(request.body) as OtlpPayload;
      const span = payload.resourceSpans[0]!.scopeSpans[0]!.spans[0]!;
      assert.match(span.traceId, /^[0-9a-f]{32}$/);
      assert.equal(span.parentSpanId, undefined);
      assert.equal(span.name, "POST /api/v1/workspaces/:id/things");
      assert.equal(span.status.code, 2);
      const attrs = attributes(span.attributes);
      assert.equal(attrs["http.response.status_code"]?.intValue, "503");
      assert.equal(attrs["http.response.status_class"]?.stringValue, "5xx");
      assert.equal(
        BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano),
        12_000_000n,
      );
    } finally {
      restoreEnv();
      await capture.close();
    }
  });

  it("parses only a valid 00 traceparent", () => {
    assert.deepEqual(parseTraceparent("00-0123456789abcdef0123456789abcdef-0123456789abcdef-01"), {
      traceId: "0123456789abcdef0123456789abcdef",
      parentSpanId: "0123456789abcdef",
      flags: "01",
    });
    assert.equal(parseTraceparent("00-00000000000000000000000000000000-0123456789abcdef-01"), null);
    assert.equal(parseTraceparent("01-0123456789abcdef0123456789abcdef-0123456789abcdef-01"), null);
    assert.equal(parseTraceparent("garbage"), null);
    assert.equal(parseTraceparent(null), null);
  });
});
