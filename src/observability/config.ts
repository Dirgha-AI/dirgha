/**
 * Observability opt-in resolution. Spans and exports are OFF by default.
 *
 * Opt in per process with `DIRGHA_OBSERVABILITY=1` (alias
 * `DIRGHA_OTEL_SPANS=1`). Exporters are strictly offline:
 *   - `DIRGHA_OTEL_EXPORTER=console` writes spans to stdout
 *   - default writes NDJSON to `DIRGHA_OTEL_SPANS_FILE` or
 *     `~/.dirgha/traces/spans.jsonl`
 * `DIRGHA_TELEMETRY=0|false|off` remains a hard kill switch.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import {
  ConsoleSpanExporter,
  FileSpanExporter,
  createTracer,
  type SpanExporter,
  type Tracer,
} from "./tracer.js";

export interface ObservabilityConfig {
  enabled: boolean;
  exporter: "file" | "console";
  path?: string;
}

function truthy(value: string | undefined): boolean {
  if (typeof value !== "string") return false;
  const v = value.trim().toLowerCase();
  return v === "1" || v === "true" || v === "on" || v === "file" || v === "console";
}

export function telemetryHardDisabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env.DIRGHA_TELEMETRY;
  if (typeof raw !== "string") return false;
  const value = raw.trim().toLowerCase();
  return value === "0" || value === "false" || value === "off";
}

export function observabilityEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (telemetryHardDisabled(env)) return false;
  return truthy(env.DIRGHA_OBSERVABILITY) || truthy(env.DIRGHA_OTEL_SPANS);
}

export function resolveObservabilityConfig(
  env: Record<string, string | undefined> = process.env,
): ObservabilityConfig {
  const enabled = observabilityEnabled(env);
  const rawMode = (
    env.DIRGHA_OTEL_EXPORTER ??
    env.DIRGHA_OBSERVABILITY ??
    env.DIRGHA_OTEL_SPANS ??
    ""
  )
    .trim()
    .toLowerCase();
  if (rawMode === "console") {
    return { enabled, exporter: "console" };
  }
  const path =
    env.DIRGHA_OTEL_SPANS_FILE ??
    join(homedir(), ".dirgha", "traces", "spans.jsonl");
  return { enabled, exporter: "file", path };
}

/** Build a tracer from env; returns null when observability is off. */
export function createTracerFromEnv(
  env: Record<string, string | undefined> = process.env,
): Tracer | null {
  const cfg = resolveObservabilityConfig(env);
  if (!cfg.enabled) return null;
  const exporters: SpanExporter[] =
    cfg.exporter === "console"
      ? [new ConsoleSpanExporter()]
      : [new FileSpanExporter(cfg.path ?? join(homedir(), ".dirgha", "traces", "spans.jsonl"))];
  return createTracer({ exporters });
}

export function defaultCostLedgerPath(
  env: Record<string, string | undefined> = process.env,
): string {
  return env.DIRGHA_COST_LEDGER_FILE ?? join(homedir(), ".dirgha", "cost", "ledger.jsonl");
}
