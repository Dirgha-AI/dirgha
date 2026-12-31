#!/usr/bin/env node
/**
 * slo-from-receipts.mjs — measure availability and latency SLOs from
 * `dirgha.receipt/v1` receipts.
 *
 * Reads canonical receipt envelopes (JSONL or a JSON array, from files or a
 * directory), keeps the ones inside the measurement window whose payload
 * carries a service observation, and computes per-service availability, p95
 * latency and error budget remaining. The output is a
 * `dirgha.slo-receipts/v1` report; `--status-out` also writes a
 * `dirgha.status-page/v1` input that `scripts/status-page.mjs --input` renders
 * as the status dashboard.
 *
 * Receipt observation contract (documented in docs/operations/SLO-RECEIPTS.md):
 *   - envelope: schema "dirgha.receipt/v1", issued_at ISO-8601, payload object;
 *   - latency: payload.latency_ms (non-negative number) — optional; when absent
 *     the receipt still counts for availability and latency stays unknown;
 *   - outcome: payload.ok (boolean), else payload.success (boolean), else
 *     payload.outcome ("ok" | "success" | "error" | "failure" | "timeout"),
 *     else payload.status (HTTP code; 2xx/3xx/4xx available, 5xx failure);
 *   - service: payload.service (string), else "dirgha".
 *
 * Honesty rules: no observation is never availability 1.0 — the service is
 * `unknown` with a reason; a missing latency is null, never 0; malformed
 * receipts are skipped and counted, never guessed at.
 *
 * Usage:
 *   node scripts/slo-from-receipts.mjs --receipts <path> [--receipts <path>...]
 *        [--window-days 30] [--now <iso>] [--availability-target 0.999]
 *        [--latency-p95-ms 1000] [--service "Dirgha control plane"]
 *        [--out report.json] [--status-out status-input.json] [--json]
 *
 * Exit codes: 0 ok, 1 the report found a breach or no in-window data, 2 usage.
 * Node standard library only. Apache-2.0.
 */

import { readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const RECEIPT_SCHEMA = "dirgha.receipt/v1";
export const REPORT_SCHEMA = "dirgha.slo-receipts/v1";
export const STATUS_SCHEMA = "dirgha.status-page/v1";
export const DEFAULT_WINDOW_DAYS = 30;
export const DEFAULT_AVAILABILITY_TARGET = 0.999;
export const DEFAULT_LATENCY_P95_MS = 1000;
export const DEFAULT_SERVICE = "Dirgha control plane";
export const CANONICAL_RECEIPT_FIELDS = [
  "schema",
  "kind",
  "key_id",
  "algorithm",
  "payload",
  "payload_sha256",
  "issued_at",
  "nonce",
  "signature",
];
const HEX_64 = /^[0-9a-f]{64}$/i;

export class SloReceiptsError extends Error {
  constructor(message) {
    super(message);
    this.name = "SloReceiptsError";
  }
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function round(value, digits = 4) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function parseIsoMs(value) {
  if (typeof value !== "string" || !ISO_8601.test(value.trim())) return null;
  const ms = Date.parse(value.trim());
  return Number.isFinite(ms) ? ms : null;
}

/** Nearest-rank percentile of a sorted numeric array. */
export function percentile(sorted, p) {
  if (!Array.isArray(sorted) || sorted.length === 0) return null;
  const rank = Math.ceil(p * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

/** Read `.jsonl`, `.json` or `.ndjson` files from paths or directories. */
export function collectReceiptLines(paths) {
  const lines = [];
  const visit = (path) => {
    const stats = statSync(path);
    if (stats.isDirectory()) {
      for (const name of readdirSync(path).sort()) {
        if (/\.(jsonl|ndjson|json)$/i.test(name)) visit(join(path, name));
      }
      return;
    }
    const text = readFileSync(path, "utf8");
    const trimmed = text.trim();
    if (!trimmed) return;
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          for (const entry of parsed) lines.push(JSON.stringify(entry));
          return;
        }
      } catch {
        // fall through to line mode so a malformed array is counted per line
      }
    }
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (isRecord(parsed)) {
          lines.push(trimmed.replace(/\s+/g, " "));
          return;
        }
      } catch {
        // fall through to line mode so a malformed object is counted per line
      }
    }
    for (const line of trimmed.split(/\r?\n/)) {
      const entry = line.trim();
      if (entry) lines.push(entry);
    }
  };
  for (const path of paths) visit(resolve(path));
  return lines;
}

function outcomeOf(payload) {
  if (typeof payload.ok === "boolean") return payload.ok;
  if (typeof payload.success === "boolean") return payload.success;
  if (typeof payload.outcome === "string") {
    const value = payload.outcome.toLowerCase();
    if (["ok", "success", "succeeded", "pass", "passed"].includes(value)) return true;
    if (["error", "failure", "failed", "timeout", "fail"].includes(value)) return false;
    return null;
  }
  if (typeof payload.status === "number" && Number.isFinite(payload.status)) {
    if (payload.status >= 500) return false;
    if (payload.status >= 100 && payload.status < 600) return true;
  }
  return null;
}

function latencyOf(payload) {
  for (const field of ["latency_ms", "duration_ms"]) {
    const value = payload[field];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  }
  return null;
}

function serviceOf(payload) {
  if (typeof payload.service === "string" && payload.service.trim()) return payload.service.trim();
  return "dirgha";
}

/**
 * Parse receipt lines into in-window observations. Every line is either an
 * observation or a counted skip (`malformed_json`, `not_canonical_receipt`,
 * `invalid_issued_at`, `missing_outcome`, `outside_window`).
 */
export function extractObservations(lines, { nowMs, windowDays = DEFAULT_WINDOW_DAYS } = {}) {
  if (!Number.isFinite(nowMs)) throw new SloReceiptsError("nowMs is required");
  const windowStart = nowMs - windowDays * 86_400_000;
  const observations = [];
  const skipped = {};
  const skip = (reason) => {
    skipped[reason] = (skipped[reason] ?? 0) + 1;
  };
  for (const line of lines) {
    let receipt;
    try {
      receipt = JSON.parse(line);
    } catch {
      skip("malformed_json");
      continue;
    }
    if (!isRecord(receipt) || receipt.schema !== RECEIPT_SCHEMA) {
      skip("not_canonical_receipt");
      continue;
    }
    const completeEnvelope =
      CANONICAL_RECEIPT_FIELDS.every((field) => field in receipt) &&
      typeof receipt.kind === "string" &&
      receipt.kind.length > 0 &&
      typeof receipt.key_id === "string" &&
      receipt.key_id.length > 0 &&
      receipt.algorithm === "Ed25519" &&
      isRecord(receipt.payload) &&
      typeof receipt.payload_sha256 === "string" &&
      HEX_64.test(receipt.payload_sha256) &&
      typeof receipt.nonce === "string" &&
      receipt.nonce.length > 0 &&
      typeof receipt.signature === "string" &&
      receipt.signature.length > 0;
    if (!completeEnvelope) {
      skip("not_canonical_receipt");
      continue;
    }
    const issuedMs = parseIsoMs(receipt.issued_at);
    if (issuedMs === null) {
      skip("invalid_issued_at");
      continue;
    }
    if (issuedMs < windowStart || issuedMs > nowMs) {
      skip("outside_window");
      continue;
    }
    const payload = receipt.payload;
    const ok = outcomeOf(payload);
    if (ok === null) {
      skip("missing_outcome");
      continue;
    }
    observations.push({
      issuedAt: receipt.issued_at,
      issuedMs,
      service: serviceOf(payload),
      ok,
      latencyMs: latencyOf(payload),
      kind: typeof receipt.kind === "string" ? receipt.kind : null,
    });
  }
  return { observations, skipped, windowStart };
}

export const MIN_COVERAGE_PCT = 80;

function summarize(observations, { windowDays, availabilityTarget, latencyP95Ms, nowMs }) {
  const total = observations.length;
  const failures = observations.filter((entry) => !entry.ok).length;
  const successes = total - failures;
  const latencies = observations
    .map((entry) => entry.latencyMs)
    .filter((value) => typeof value === "number")
    .sort((a, b) => a - b);
  const errorBudget = 1 - availabilityTarget;
  const availability = total === 0 ? null : successes / total;
  const errorBudgetRemainingPct =
    availability === null
      ? null
      : errorBudget <= 0
        ? availability >= availabilityTarget
          ? 100
          : 0
        : round(Math.max(0, Math.min(100, ((availability - availabilityTarget) / errorBudget) * 100)), 2);
  const burnRate = availability === null || errorBudget <= 0 ? null : round((failures / total) / errorBudget, 4);
  const daysWithData = new Set(observations.map((entry) => Math.floor(entry.issuedMs / 86_400_000))).size;
  const coveragePct = round(Math.min(100, (daysWithData / windowDays) * 100), 1);
  const p95 = percentile(latencies, 0.95);
  const breachedAvailability = availability !== null && availability < availabilityTarget;
  const breachedLatency = p95 !== null && p95 > latencyP95Ms;
  const insufficientCoverage = total > 0 && coveragePct < MIN_COVERAGE_PCT;
  const state =
    total === 0
      ? "unknown"
      : breachedAvailability || breachedLatency
        ? "degraded"
        : availability === null || p95 === null || insufficientCoverage
          ? "unknown"
          : "healthy";
  const reasons = [];
  if (total === 0) reasons.push("no_in_window_receipts");
  if (total > 0 && latencies.length === 0) reasons.push("no_latency_samples");
  if (insufficientCoverage) reasons.push("insufficient_coverage");
  if (breachedAvailability) reasons.push("availability_below_target");
  if (breachedLatency) reasons.push("p95_above_target");
  return {
    samples: total,
    successes,
    failures,
    availability: availability === null ? null : round(availability, 6),
    errorBudgetRemainingPct,
    burnRate,
    latency: {
      samples: latencies.length,
      p50Ms: round(percentile(latencies, 0.5), 2),
      p95Ms: round(p95, 2),
      p99Ms: round(percentile(latencies, 0.99), 2),
    },
    target: { availability: availabilityTarget, latencyP95Ms },
    coveragePct,
    state,
    status: state === "healthy" ? "operational" : state === "degraded" ? "degraded" : "unknown",
    reasons,
  };
}

/** Build the `dirgha.slo-receipts/v1` report from receipt lines. */
export function computeSloReport(lines, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const windowDays = options.windowDays ?? DEFAULT_WINDOW_DAYS;
  const availabilityTarget = options.availabilityTarget ?? DEFAULT_AVAILABILITY_TARGET;
  const latencyP95Ms = options.latencyP95Ms ?? DEFAULT_LATENCY_P95_MS;
  const service = options.service ?? DEFAULT_SERVICE;
  const { observations, skipped, windowStart } = extractObservations(lines, { nowMs, windowDays });

  const byService = new Map();
  for (const entry of observations) {
    if (!byService.has(entry.service)) byService.set(entry.service, []);
    byService.get(entry.service).push(entry);
  }
  const services = [...byService.keys()].sort().map((id) => {
    const entries = byService.get(id).sort((a, b) => a.issuedMs - b.issuedMs);
    const summary = summarize(entries, { windowDays, availabilityTarget, latencyP95Ms, nowMs });
    return {
      id,
      name: id,
      description: `Receipt-derived SLO for ${id}`,
      ...summary,
      lastSampleAt: entries.at(-1)?.issuedAt ?? null,
    };
  });

  const overall = summarize(observations, { windowDays, availabilityTarget, latencyP95Ms, nowMs });

  return {
    schema: REPORT_SCHEMA,
    service,
    generatedAt: new Date(nowMs).toISOString(),
    windowDays,
    windowStart: new Date(windowStart).toISOString(),
    windowEnd: new Date(nowMs).toISOString(),
    source: "dirgha.receipt/v1",
    overall,
    services,
    skipped,
  };
}

/** Convert the report to a `dirgha.status-page/v1` input for status-page.mjs. */
export function statusInputFromReport(report) {
  if (!isRecord(report) || report.schema !== REPORT_SCHEMA) {
    throw new SloReceiptsError(`report schema must be "${REPORT_SCHEMA}"`);
  }
  const usedIds = new Set();
  const components = report.services.map((service) => {
    const base = service.id.replace(/[^a-zA-Z0-9._-]+/g, "-").toLowerCase() || "dirgha";
    let id = base;
    let suffix = 2;
    while (usedIds.has(id)) id = `${base}-${suffix++}`;
    usedIds.add(id);
    return {
      id,
      name: service.name,
      status: service.status,
      description: service.description,
      availability: {
        observed: service.availability,
        target: service.target.availability,
        windowDays: report.windowDays,
        errorBudgetRemainingPct: service.errorBudgetRemainingPct,
        samples: service.samples,
        coveragePct: service.coveragePct,
      },
      latency: {
        p95Ms: service.latency.p95Ms,
        targetMs: service.target.latencyP95Ms,
      },
      lastSampleAt: service.lastSampleAt,
    };
  });
  if (components.length === 0) {
    components.push({
      id: "receipts",
      name: "Receipt-derived SLIs",
      status: "unknown",
      description: "No in-window dirgha.receipt/v1 observations",
      availability: {
        observed: null,
        target: report.overall.target.availability,
        windowDays: report.windowDays,
        errorBudgetRemainingPct: null,
        samples: 0,
        coveragePct: 0,
      },
      latency: { p95Ms: null, targetMs: report.overall.target.latencyP95Ms },
      lastSampleAt: null,
    });
  }
  return {
    schema: STATUS_SCHEMA,
    service: report.service,
    generatedAt: report.generatedAt,
    source: "receipts",
    components,
    slo: {
      windowDays: report.windowDays,
      availabilityTarget: report.overall.target.availability,
      availabilityObserved: report.overall.availability,
      errorBudgetRemainingPct: report.overall.errorBudgetRemainingPct,
      coveragePct: report.overall.coveragePct,
      burnRate: report.overall.burnRate,
      state: report.overall.state,
    },
    incidents: [],
    maintenance: [],
  };
}

const HELP = `Usage: node scripts/slo-from-receipts.mjs --receipts <path> [options]

Reads dirgha.receipt/v1 receipts (JSONL or JSON array, file or directory) and
computes availability and p95 latency SLOs per service.

Options:
  --receipts <path>            Receipt file or directory (repeatable)
  --window-days <n>            Measurement window in days (default ${DEFAULT_WINDOW_DAYS})
  --now <iso>                  Evaluation instant (default now)
  --availability-target <n>    Availability target (default ${DEFAULT_AVAILABILITY_TARGET})
  --latency-p95-ms <n>         p95 latency target in ms (default ${DEFAULT_LATENCY_P95_MS})
  --service <name>             Service name for the report
  --out <path>                 Write the JSON report
  --status-out <path>          Write a dirgha.status-page/v1 input
  --json                       Print the report to stdout
  --help, -h                   Show this help

Exit codes: 0 ok, 1 breach or no data, 2 usage error.`;

function parseArgs(argv) {
  const opts = { receipts: [], windowDays: DEFAULT_WINDOW_DAYS, availabilityTarget: DEFAULT_AVAILABILITY_TARGET, latencyP95Ms: DEFAULT_LATENCY_P95_MS, service: DEFAULT_SERVICE, json: false };
  const need = (index, flag) => {
    const value = argv[index];
    if (value === undefined || value.startsWith("--")) throw new SloReceiptsError(`${flag} requires a value`);
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--json") {
      opts.json = true;
      continue;
    }
    if (arg === "--receipts") {
      opts.receipts.push(need(++i, arg));
      continue;
    }
    if (arg === "--window-days") {
      const value = Number(need(++i, arg));
      if (!Number.isFinite(value) || value <= 0) throw new SloReceiptsError("--window-days must be a positive number");
      opts.windowDays = value;
      continue;
    }
    if (arg === "--now") {
      const value = need(++i, arg);
      const ms = parseIsoMs(value);
      if (ms === null) throw new SloReceiptsError("--now must be an ISO-8601 timestamp");
      opts.nowMs = ms;
      continue;
    }
    if (arg === "--availability-target") {
      const value = Number(need(++i, arg));
      if (!Number.isFinite(value) || value <= 0 || value > 1) throw new SloReceiptsError("--availability-target must be in (0, 1]");
      opts.availabilityTarget = value;
      continue;
    }
    if (arg === "--latency-p95-ms") {
      const value = Number(need(++i, arg));
      if (!Number.isFinite(value) || value <= 0) throw new SloReceiptsError("--latency-p95-ms must be positive");
      opts.latencyP95Ms = value;
      continue;
    }
    if (arg === "--service") {
      opts.service = need(++i, arg);
      continue;
    }
    if (arg === "--out") {
      opts.out = need(++i, arg);
      continue;
    }
    if (arg === "--status-out") {
      opts.statusOut = need(++i, arg);
      continue;
    }
    throw new SloReceiptsError(`unknown option: ${arg}`);
  }
  if (opts.receipts.length === 0) throw new SloReceiptsError("--receipts is required");
  return opts;
}

function writeJson(path, value) {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n${HELP}\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  let report;
  try {
    const lines = collectReceiptLines(opts.receipts);
    report = computeSloReport(lines, opts);
  } catch (error) {
    process.stderr.write(`slo-from-receipts: ${error.message}\n`);
    return 2;
  }
  try {
    if (opts.out) writeJson(opts.out, report);
    if (opts.statusOut) writeJson(opts.statusOut, statusInputFromReport(report));
  } catch (error) {
    process.stderr.write(`slo-from-receipts: cannot write output: ${error.message}\n`);
    return 2;
  }
  if (opts.json || (!opts.out && !opts.statusOut)) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  const anyServiceUnhealthy = report.services.some((service) => service.state !== "healthy");
  if (report.overall.state !== "healthy" || anyServiceUnhealthy) return 1;
  return 0;
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) process.exitCode = main();
