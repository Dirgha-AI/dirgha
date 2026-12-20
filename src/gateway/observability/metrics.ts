/**
 * Structured gateway metrics: counters and histograms for requests, errors by
 * class, latency, tokens, and cost, aggregated per tenant/model/provider.
 *
 * The only export for operators is a Prometheus text exposition (chosen over
 * JSON for ecosystem compatibility with the `/metrics` endpoint). Metric names
 * are static; label values are limited to tenant, provider, model, status
 * class, and error class, and are scrubbed of any credential-shaped text via
 * `redactSecrets` before rendering. Prompts, provider keys, and request
 * headers are never a metric name or label value.
 */

import { redactSecrets } from "../redaction.js";

export type Labels = Readonly<Record<string, string>>;

interface CounterSample {
  labels: Labels;
  value: number;
}

interface HistogramSample {
  labels: Labels;
  buckets: readonly number[];
  cumulative: number[];
  sum: number;
  count: number;
}

const LATENCY_BUCKETS_SECONDS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120,
] as const;

const TOKEN_BUCKETS = [
  10, 50, 100, 250, 500, 1000, 2500, 5000, 10_000, 25_000, 50_000, 100_000,
] as const;

const COST_BUCKETS = [
  0.0001, 0.0005, 0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 10,
] as const;

/** Status-class label: `2xx`, `4xx`, `5xx`, or `unknown`. */
export function statusClass(status: number): string {
  if (status >= 200 && status < 300) return "2xx";
  if (status >= 400 && status < 500) return "4xx";
  if (status >= 500 && status < 600) return "5xx";
  return "unknown";
}

function keyFor(labels: Labels): string {
  return Object.keys(labels)
    .sort()
    .map((k) => `${k}=${labels[k]}`)
    .join("\u0000");
}

function sanitizeLabelValue(value: string): string {
  // Scrub credential-shaped text and strip label-breaking characters.
  return redactSecrets(value).replace(/[\r\n"\\]/g, " ");
}

function sanitizeLabels(labels: Labels): Labels {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(labels)) out[k] = sanitizeLabelValue(String(v));
  return out;
}

export class MetricsRegistry {
  private readonly counters = new Map<string, Map<string, CounterSample>>();
  private readonly histograms = new Map<string, HistogramSample[]>();

  /** Increments a counter by 1 (or `delta`). */
  counter(name: string, labels: Labels = {}, delta = 1): void {
    const samples = this._counterSamples(name);
    const key = keyFor(labels);
    const existing = samples.get(key);
    if (existing) existing.value += delta;
    else samples.set(key, { labels: sanitizeLabels(labels), value: delta });
  }

  /** Records a histogram observation. */
  observe(name: string, value: number, labels: Labels = {}): void {
    const buckets = bucketSetFor(name);
    const samples = this._histogramSamples(name);
    const key = keyFor(labels);
    let sample = samples.find((s) => keyFor(s.labels) === key);
    if (!sample) {
      sample = { labels: sanitizeLabels(labels), buckets, cumulative: new Array(buckets.length).fill(0), sum: 0, count: 0 };
      samples.push(sample);
    }
    const bounded = Number.isFinite(value) ? value : 0;
    sample.count += 1;
    sample.sum += bounded;
    for (let i = 0; i < buckets.length; i++) {
      if (bounded <= buckets[i]) sample.cumulative[i] += 1;
    }
  }

  /** Convenience: records a completed request across the request/error counters. */
  observeRequest(labels: {
    tenant: string;
    provider: string;
    model: string;
    status: number;
    errorClass?: string;
  }): void {
    const classLabels = { tenant: labels.tenant, provider: labels.provider, model: labels.model, status: statusClass(labels.status) };
    this.counter("dirgha_gateway_requests_total", classLabels);
    if (labels.status >= 400 || labels.errorClass) {
      this.counter("dirgha_gateway_errors_total", {
        tenant: labels.tenant,
        errorClass: labels.errorClass ?? statusClass(labels.status),
      });
    }
  }

  observeLatency(seconds: number, labels: Labels = {}): void {
    this.observe("dirgha_gateway_request_duration_seconds", seconds, labels);
  }

  observeTokens(tokens: number, labels: Labels = {}): void {
    this.observe("dirgha_gateway_request_tokens_total", tokens, labels);
  }

  observeCost(costUsd: number, labels: Labels = {}): void {
    this.observe("dirgha_gateway_request_cost_usd", costUsd, labels);
  }

  private _counterSamples(name: string): Map<string, CounterSample> {
    let samples = this.counters.get(name);
    if (!samples) {
      samples = new Map();
      this.counters.set(name, samples);
    }
    return samples;
  }

  private _histogramSamples(name: string): HistogramSample[] {
    let samples = this.histograms.get(name);
    if (!samples) {
      samples = [];
      this.histograms.set(name, samples);
    }
    return samples;
  }

  /** Renders the current state as Prometheus text exposition format. */
  renderPrometheus(): string {
    const lines: string[] = [];
    for (const [name, samples] of [...this.counters.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`# HELP ${name} Gateway counter.`);
      lines.push(`# TYPE ${name} counter`);
      for (const sample of samples.values()) {
        lines.push(`${name}${renderLabels(sample.labels)} ${sample.value}`);
      }
    }
    for (const [name, samples] of [...this.histograms.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`# HELP ${name} Gateway histogram.`);
      lines.push(`# TYPE ${name} histogram`);
      for (const sample of samples) {
        for (let i = 0; i < sample.buckets.length; i++) {
          lines.push(
            `${name}_bucket${renderLabels({ ...sample.labels, le: formatBucket(sample.buckets[i]) })} ${sample.cumulative[i]}`,
          );
        }
        lines.push(`${name}_bucket${renderLabels({ ...sample.labels, le: "+Inf" })} ${sample.count}`);
        lines.push(`${name}_sum${renderLabels(sample.labels)} ${formatNumber(sample.sum)}`);
        lines.push(`${name}_count${renderLabels(sample.labels)} ${sample.count}`);
      }
    }
    return lines.join("\n") + (lines.length > 0 ? "\n" : "");
  }
}

function bucketSetFor(name: string): readonly number[] {
  if (name === "dirgha_gateway_request_duration_seconds") return LATENCY_BUCKETS_SECONDS;
  if (name === "dirgha_gateway_request_tokens_total") return TOKEN_BUCKETS;
  if (name === "dirgha_gateway_request_cost_usd") return COST_BUCKETS;
  return COST_BUCKETS;
}

function renderLabels(labels: Labels): string {
  const entries = Object.keys(labels)
    .sort()
    .map((k) => `${k}="${labels[k]}"`);
  return entries.length > 0 ? `{${entries.join(",")}}` : "";
}

function formatBucket(value: number): string {
  return Number.isInteger(value) ? String(value) : String(value);
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return "0";
  return String(Math.round(value * 1_000_000) / 1_000_000);
}