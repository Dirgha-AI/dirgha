import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConsoleSpanExporter,
  FileSpanExporter,
  createTracer,
  spanAttribute,
} from "../tracer.js";
import {
  createTracerFromEnv,
  observabilityEnabled,
  resolveObservabilityConfig,
} from "../config.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("observability opt-in (off by default)", () => {
  it("is disabled with an empty environment", () => {
    expect(observabilityEnabled({})).toBe(false);
    expect(createTracerFromEnv({})).toBeNull();
    expect(resolveObservabilityConfig({}).enabled).toBe(false);
  });

  it("requires an explicit opt-in env value", () => {
    expect(observabilityEnabled({ DIRGHA_OBSERVABILITY: "0" })).toBe(false);
    expect(observabilityEnabled({ DIRGHA_OBSERVABILITY: "1" })).toBe(true);
    expect(observabilityEnabled({ DIRGHA_OTEL_SPANS: "1" })).toBe(true);
    expect(observabilityEnabled({ DIRGHA_OBSERVABILITY: "console" })).toBe(true);
    expect(observabilityEnabled({ DIRGHA_OBSERVABILITY: "nope" })).toBe(false);
  });

  it("respects DIRGHA_TELEMETRY=0 as a hard kill switch", () => {
    expect(
      observabilityEnabled({ DIRGHA_OBSERVABILITY: "1", DIRGHA_TELEMETRY: "0" }),
    ).toBe(false);
    expect(
      observabilityEnabled({ DIRGHA_OTEL_SPANS: "1", DIRGHA_TELEMETRY: "off" }),
    ).toBe(false);
  });

  it("selects console or file exporter offline", () => {
    expect(
      resolveObservabilityConfig({
        DIRGHA_OBSERVABILITY: "1",
        DIRGHA_OTEL_EXPORTER: "console",
      }),
    ).toEqual({ enabled: true, exporter: "console" });
    const file = resolveObservabilityConfig({
      DIRGHA_OBSERVABILITY: "1",
      DIRGHA_OTEL_SPANS_FILE: "/tmp/spans.jsonl",
    });
    expect(file).toEqual({ enabled: true, exporter: "file", path: "/tmp/spans.jsonl" });
  });
});

describe("offline span exporters", () => {
  it("writes OTel-compatible NDJSON spans to a file", () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-spans-"));
    tempDirs.push(dir);
    const path = join(dir, "traces", "spans.jsonl");
    const tracer = createTracer({ exporters: [new FileSpanExporter(path)] });
    const parent = tracer.startSpan("dirgha.run", {
      attributes: { "gen_ai.system": "mock", "gen_ai.usage.input_tokens": 5 },
    });
    const child = tracer.startSpan("dirgha.turn", {
      kind: "SPAN_KIND_CLIENT",
      parent,
      attributes: { "dirgha.turn.index": 0 },
    });
    child.setStatus("STATUS_CODE_OK");
    child.end();
    parent.end();

    const lines = readFileSync(path, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    const spans = lines.map((l) => JSON.parse(l));
    const run = spans.find((s) => s.name === "dirgha.run");
    const turn = spans.find((s) => s.name === "dirgha.turn");
    expect(run.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(turn.parentSpanId).toBe(run.spanId);
    expect(turn.kind).toBe("SPAN_KIND_CLIENT");
    expect(spanAttribute(run, "gen_ai.system")).toBe("mock");
    expect(spanAttribute(run, "gen_ai.usage.input_tokens")).toBe(5);
    expect(spanAttribute(turn, "dirgha.turn.index")).toBe(0);
    expect(run.resource.attributes.some((a: any) => a.key === "service.name")).toBe(true);
  });

  it("writes spans to a console sink without touching the network", () => {
    const lines: string[] = [];
    const tracer = createTracer({
      exporters: [new ConsoleSpanExporter((line) => lines.push(line))],
    });
    const span = tracer.startSpan("dirgha.provider.request");
    span.end();
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!);
    expect(parsed.name).toBe("dirgha.provider.request");
    expect(parsed.status.code).toBe("STATUS_CODE_OK");
  });
});
