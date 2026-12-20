/**
 * Minimal OpenTelemetry-compatible span model with offline exporters.
 *
 * No network exporter exists. Spans are emitted as JSON lines either to a
 * local file (default) or to a caller-provided console sink. Field names
 * follow OTLP/JSON: traceId/spanId/parentSpanId hex ids, kind as
 * SPAN_KIND_*, start/endTimeUnixNano as decimal strings, attributes as
 * OTel KeyValue arrays, and status.code as STATUS_CODE_*.
 *
 * Telemetry is off unless explicitly enabled (see config.ts).
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";

export type SpanKind =
  | "SPAN_KIND_INTERNAL"
  | "SPAN_KIND_CLIENT"
  | "SPAN_KIND_SERVER";

export type SpanStatusCode =
  | "STATUS_CODE_UNSET"
  | "STATUS_CODE_OK"
  | "STATUS_CODE_ERROR";

export type SpanAttributeValue = string | number | boolean;

export interface OtlpKeyValue {
  key: string;
  value:
    | { stringValue: string }
    | { intValue: string }
    | { doubleValue: number }
    | { boolValue: boolean };
}

export interface SpanStatus {
  code: SpanStatusCode;
  message?: string;
}

export interface SpanData {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: SpanKind;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpKeyValue[];
  status: SpanStatus;
  resource: {
    attributes: OtlpKeyValue[];
  };
}

export interface SpanExporter {
  export(spans: SpanData[]): void;
}

export interface SpanHandle {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  setAttribute(key: string, value: SpanAttributeValue): this;
  setAttributes(attributes: Record<string, SpanAttributeValue>): this;
  setStatus(code: SpanStatusCode, message?: string): this;
  end(): SpanData;
  readonly ended: boolean;
}

export interface Tracer {
  readonly traceId: string;
  startSpan(
    name: string,
    options?: {
      kind?: SpanKind;
      parent?: SpanHandle | string | null;
      attributes?: Record<string, SpanAttributeValue>;
    },
  ): SpanHandle;
}

export interface TracerOptions {
  traceId?: string;
  exporters: SpanExporter[];
  resourceAttributes?: Record<string, SpanAttributeValue>;
}

const HR_START = process.hrtime.bigint();
const UNIX_START = BigInt(Date.now()) * 1_000_000n;

export function nowUnixNano(): string {
  return (UNIX_START + (process.hrtime.bigint() - HR_START)).toString();
}

function serviceVersion(): string {
  try {
    const req = createRequire(import.meta.url);
    const pkg = req("../../package.json") as { version?: string };
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
}

export function toOtlpKeyValue(
  key: string,
  value: SpanAttributeValue,
): OtlpKeyValue {
  if (typeof value === "boolean") {
    return { key, value: { boolValue: value } };
  }
  if (typeof value === "number") {
    if (Number.isInteger(value)) {
      return { key, value: { intValue: String(value) } };
    }
    return { key, value: { doubleValue: value } };
  }
  return { key, value: { stringValue: String(value) } };
}

export function attributesToMap(
  attributes: readonly OtlpKeyValue[],
): Record<string, SpanAttributeValue> {
  const out: Record<string, SpanAttributeValue> = {};
  for (const kv of attributes) {
    if ("stringValue" in kv.value) out[kv.key] = kv.value.stringValue;
    else if ("intValue" in kv.value) out[kv.key] = Number(kv.value.intValue);
    else if ("doubleValue" in kv.value) out[kv.key] = kv.value.doubleValue;
    else if ("boolValue" in kv.value) out[kv.key] = kv.value.boolValue;
  }
  return out;
}

export function spanAttribute(
  span: SpanData,
  key: string,
): SpanAttributeValue | undefined {
  return attributesToMap(span.attributes)[key];
}

function newTraceId(): string {
  return randomBytes(16).toString("hex");
}

function newSpanId(): string {
  return randomBytes(8).toString("hex");
}

class SpanImpl implements SpanHandle {
  private readonly attrs = new Map<string, SpanAttributeValue>();
  private readonly startTimeUnixNano: string;
  private endTimeUnixNano: string | null = null;
  private status: SpanStatus = { code: "STATUS_CODE_UNSET" };

  constructor(
    readonly traceId: string,
    readonly spanId: string,
    readonly parentSpanId: string | undefined,
    private readonly name: string,
    private readonly kind: SpanKind,
    private readonly resourceAttributes: Record<string, SpanAttributeValue>,
    private readonly exporters: SpanExporter[],
    initialAttributes?: Record<string, SpanAttributeValue>,
  ) {
    this.startTimeUnixNano = nowUnixNano();
    if (initialAttributes) this.setAttributes(initialAttributes);
  }

  get ended(): boolean {
    return this.endTimeUnixNano !== null;
  }

  setAttribute(key: string, value: SpanAttributeValue): this {
    if (!this.ended) this.attrs.set(key, value);
    return this;
  }

  setAttributes(attributes: Record<string, SpanAttributeValue>): this {
    for (const [key, value] of Object.entries(attributes)) {
      this.setAttribute(key, value);
    }
    return this;
  }

  setStatus(code: SpanStatusCode, message?: string): this {
    if (this.ended) return this;
    this.status = message === undefined ? { code } : { code, message };
    return this;
  }

  end(): SpanData {
    if (this.endTimeUnixNano === null) {
      this.endTimeUnixNano = nowUnixNano();
      if (this.status.code === "STATUS_CODE_UNSET") {
        this.status = { code: "STATUS_CODE_OK" };
      }
      const data: SpanData = {
        traceId: this.traceId,
        spanId: this.spanId,
        ...(this.parentSpanId !== undefined
          ? { parentSpanId: this.parentSpanId }
          : {}),
        name: this.name,
        kind: this.kind,
        startTimeUnixNano: this.startTimeUnixNano,
        endTimeUnixNano: this.endTimeUnixNano,
        attributes: [...this.attrs.entries()].map(([key, value]) =>
          toOtlpKeyValue(key, value),
        ),
        status: this.status,
        resource: {
          attributes: Object.entries(this.resourceAttributes).map(([key, value]) =>
            toOtlpKeyValue(key, value),
          ),
        },
      };
      for (const exporter of this.exporters) {
        try {
          exporter.export([data]);
        } catch {
          // Offline export must never break the run.
        }
      }
      return data;
    }
    return this.toData();
  }

  private toData(): SpanData {
    return {
      traceId: this.traceId,
      spanId: this.spanId,
      ...(this.parentSpanId !== undefined
        ? { parentSpanId: this.parentSpanId }
        : {}),
      name: this.name,
      kind: this.kind,
      startTimeUnixNano: this.startTimeUnixNano,
      endTimeUnixNano: this.endTimeUnixNano ?? this.startTimeUnixNano,
      attributes: [...this.attrs.entries()].map(([key, value]) =>
        toOtlpKeyValue(key, value),
      ),
      status: this.status,
      resource: {
        attributes: Object.entries(this.resourceAttributes).map(([key, value]) =>
          toOtlpKeyValue(key, value),
        ),
      },
    };
  }
}

export function createTracer(options: TracerOptions): Tracer {
  const traceId = options.traceId ?? newTraceId();
  const resourceAttributes: Record<string, SpanAttributeValue> = {
    "service.name": "dirgha-cli",
    "service.version": serviceVersion(),
    ...(options.resourceAttributes ?? {}),
  };
  return {
    traceId,
    startSpan(name, spanOptions = {}) {
      const parentSpanId =
        typeof spanOptions.parent === "string"
          ? spanOptions.parent
          : spanOptions.parent?.spanId;
      return new SpanImpl(
        traceId,
        newSpanId(),
        parentSpanId,
        name,
        spanOptions.kind ?? "SPAN_KIND_INTERNAL",
        resourceAttributes,
        options.exporters,
        spanOptions.attributes,
      );
    },
  };
}

/** Append-only NDJSON span exporter. No network. */
export class FileSpanExporter implements SpanExporter {
  constructor(private readonly path: string) {}

  export(spans: SpanData[]): void {
    if (spans.length === 0) return;
    mkdirSync(dirname(this.path), { recursive: true });
    appendFileSync(
      this.path,
      spans.map((span) => JSON.stringify(span)).join("\n") + "\n",
      "utf8",
    );
  }
}

/** Writes one JSON span per line to a console sink (stdout by default). */
export class ConsoleSpanExporter implements SpanExporter {
  constructor(
    private readonly write: (line: string) => void = (line) =>
      process.stdout.write(line),
  ) {}

  export(spans: SpanData[]): void {
    for (const span of spans) {
      this.write(JSON.stringify(span) + "\n");
    }
  }
}

/** In-memory exporter for tests and programmatic consumers. */
export class InMemorySpanExporter implements SpanExporter {
  readonly spans: SpanData[] = [];

  export(spans: SpanData[]): void {
    this.spans.push(...spans);
  }
}
