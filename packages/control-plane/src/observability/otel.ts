/**
 * Optional OpenTelemetry OTLP/HTTP (JSON) trace export for control-plane HTTP
 * requests. Zero dependencies: built-in `fetch`, `node:crypto` and
 * `AbortSignal.timeout`. Disabled unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set
 * to a valid http(s) URL, and every failure is swallowed — observability is a
 * passenger, never the driver.
 */

import { createHash, randomBytes } from "node:crypto";

export interface OTelSpanInput {
  method: string;
  route: string;
  status: number;
  durationMs: number;
  requestId: string;
  traceparent?: string | null;
}

export interface ParsedTraceparent {
  traceId: string;
  parentSpanId: string;
  flags: string;
}

const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;
const ZERO_TRACE_ID = "0".repeat(32);
const ZERO_SPAN_ID = "0".repeat(16);

/** Parse a W3C `traceparent` header; null unless it has the valid `00` form. */
export function parseTraceparent(value: string | null | undefined): ParsedTraceparent | null {
  if (typeof value !== "string") return null;
  const match = TRACEPARENT_RE.exec(value.trim());
  if (!match) return null;
  const traceId = (match[1] as string).toLowerCase();
  const parentSpanId = (match[2] as string).toLowerCase();
  const flags = (match[3] as string).toLowerCase();
  if (traceId === ZERO_TRACE_ID || parentSpanId === ZERO_SPAN_ID) return null;
  return { traceId, parentSpanId, flags };
}

/** The configured OTLP base endpoint, read at call time; null when unset/invalid. */
export function otelEndpoint(): string | null {
  const raw = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  return trimmed.replace(/\/+$/, "");
}

function deriveTraceId(requestId: string): string {
  const stripped = requestId.toLowerCase().replace(/[^0-9a-f]/g, "");
  if (stripped.length >= 32) {
    const candidate = stripped.slice(0, 32);
    if (candidate !== ZERO_TRACE_ID) return candidate;
  }
  return createHash("sha256").update(requestId).digest("hex").slice(0, 32);
}

function authorizationFromEnv(): string | null {
  const raw = process.env.OTEL_EXPORTER_OTLP_HEADERS;
  if (!raw) return null;
  for (const pair of raw.split(",")) {
    const index = pair.indexOf("=");
    if (index <= 0) continue;
    const key = pair.slice(0, index).trim().toLowerCase();
    const value = pair.slice(index + 1).trim();
    if (key === "authorization" && value.length > 0) return value;
  }
  return null;
}

function attrString(key: string, value: string): Record<string, unknown> {
  return { key, value: { stringValue: value } };
}

function attrInt(key: string, value: number): Record<string, unknown> {
  return { key, value: { intValue: String(Math.trunc(value)) } };
}

function statusClass(status: number): string {
  return `${Math.floor(status / 100)}xx`;
}

/**
 * Emit one OTLP/HTTP JSON span for a completed HTTP request. Fire-and-forget:
 * never awaited, never throws, never leaves an unhandled rejection.
 */
export function emitOtelSpan(input: OTelSpanInput): void {
  try {
    if (process.env.OTEL_SDK_DISABLED === "true") return;
    const endpoint = otelEndpoint();
    if (!endpoint) return;

    const parsed = parseTraceparent(input.traceparent);
    const traceId = parsed ? parsed.traceId : deriveTraceId(input.requestId);
    const spanId = randomBytes(8).toString("hex");

    const durationMs = Number.isFinite(input.durationMs) ? Math.max(0, input.durationMs) : 0;
    const endUnixNano = BigInt(Date.now()) * 1_000_000n;
    const startUnixNano = endUnixNano - BigInt(Math.round(durationMs)) * 1_000_000n;

    const method = input.method || "GET";
    const span: Record<string, unknown> = {
      traceId,
      spanId,
      name: `${method} ${input.route}`,
      kind: 2,
      startTimeUnixNano: startUnixNano.toString(),
      endTimeUnixNano: endUnixNano.toString(),
      attributes: [
        attrString("http.request.method", method),
        attrString("http.route", input.route),
        attrInt("http.response.status_code", input.status),
        attrString("http.response.status_class", statusClass(input.status)),
        attrString("request.id", input.requestId),
      ],
      status: { code: input.status >= 500 ? 2 : 0 },
    };
    if (parsed) span.parentSpanId = parsed.parentSpanId;

    const payload = {
      resourceSpans: [
        {
          resource: {
            attributes: [attrString("service.name", "dirgha-control-plane")],
          },
          scopeSpans: [
            {
              scope: { name: "dirgha-control-plane" },
              spans: [span],
            },
          ],
        },
      ],
    };

    const headers: Record<string, string> = { "content-type": "application/json" };
    const authorization = authorizationFromEnv();
    if (authorization) headers.authorization = authorization;

    void fetch(`${endpoint}/v1/traces`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(1500),
    }).catch(() => {});
  } catch {
    // Observability is a passenger, never the driver.
  }
}
