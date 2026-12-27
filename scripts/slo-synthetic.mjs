#!/usr/bin/env node
/**
 * slo-synthetic.mjs — synthetic SLO probes and multi-window burn-rate alerts.
 *
 * One invocation probes every target in the config (HTTP status + latency),
 * appends the sample to a bounded JSON state file, evaluates the SLOs over
 * the recorded samples and prints a machine-readable alert report. A page
 * alert exits 1 so a cron job or CI schedule fails loudly; a healthy run
 * exits 0. Nothing is sent anywhere unless a webhook URL is configured.
 *
 * Alert rules (Google SRE multi-window multi-burn-rate, tuned for 60 s
 * synthetic probes):
 *   fast-burn   1 h burn >= 14.4 AND 5 min burn >= 14.4 AND >= 2 failed probes in 5 min   page
 *   slow-burn   6 h burn >= 6    AND 30 min burn >= 6   AND >= 2 failed probes in 30 min  page
 *   ticket      3 d burn >= 1    AND 6 h burn >= 1      AND >= 2 failed probes in 6 h    ticket
 *   probe-down  the last N probes (default 2) all failed                                 page
 *   latency     1 h p95 > target AND >= 2 slow probes in 5 min                            page
 *   latency     1 h p95 > target with fewer than 2 slow probes in 5 min                   warn
 *   budget-exhausted  30 d burn >= 1                                                      page
 *   no-data     no probe in the last 5 minutes                                            warn
 *
 * A single failed probe is a warn-level notice, not a page: one minute of
 * total outage is 2.3% of a 30-day 99.9% budget, so the short-window failure
 * count is what separates a transient blip from a sustained incident.
 *
 * Usage:
 *   node scripts/slo-synthetic.mjs --config ops/synthetic-checks.json --state <path>
 *                                  [--now <iso>] [--no-probe] [--webhook-url <url>]
 *                                  [--json] [--help]
 *
 * Exit codes: 0 no page alert, 1 at least one page alert, 2 usage/config error.
 * Node standard library only. Apache-2.0.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const CONFIG_SCHEMA = "dirgha.synthetic-checks/v1";
export const STATE_SCHEMA = "dirgha.slo-synthetic-state/v1";
export const REPORT_SCHEMA = "dirgha.slo-synthetic/v1";
export const NOTIFICATION_SCHEMA = "dirgha.slo-alert-notification/v1";
export const RUNBOOK = "docs/operations/SLO-BURN-PLAN.md#alert-rules";

export const DEFAULT_BURN_RULES = Object.freeze({
  fast: Object.freeze({ longMinutes: 60, shortMinutes: 5, threshold: 14.4, minShortFailures: 2, severity: "page" }),
  slow: Object.freeze({ longMinutes: 360, shortMinutes: 30, threshold: 6, minShortFailures: 2, severity: "page" }),
  ticket: Object.freeze({ longMinutes: 4320, shortMinutes: 360, threshold: 1, minShortFailures: 2, severity: "ticket" }),
});

export const DEFAULT_CONFIG = Object.freeze({
  schema: CONFIG_SCHEMA,
  service: "dirgha-control-plane",
  intervalSeconds: 60,
  windowDays: 30,
  noDataMinutes: 5,
  consecutiveFailures: 2,
  latencyWindowMinutes: 60,
  latencyShortMinutes: 5,
  latencyMinSlowSamples: 2,
  burnRate: DEFAULT_BURN_RULES,
  targets: [],
});

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "ConfigError";
  }
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveNumber(value, label, { integer = false } = {}) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new ConfigError(`${label} must be a positive number`);
  }
  if (integer && !Number.isInteger(value)) throw new ConfigError(`${label} must be an integer`);
  return value;
}

/** Validate a synthetic-checks config and return it with defaults filled in. */
export function validateConfig(config) {
  if (!isRecord(config)) throw new ConfigError("config must be a JSON object");
  if (config.schema !== CONFIG_SCHEMA) throw new ConfigError(`config.schema must be "${CONFIG_SCHEMA}"`);
  if (!Array.isArray(config.targets) || config.targets.length === 0) {
    throw new ConfigError("config.targets must be a non-empty array");
  }
  const seen = new Set();
  const targets = config.targets.map((target, index) => {
    const label = `targets[${index}]`;
    if (!isRecord(target)) throw new ConfigError(`${label} must be an object`);
    if (typeof target.id !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(target.id)) {
      throw new ConfigError(`${label}.id must be a lowercase kebab-case string`);
    }
    if (seen.has(target.id)) throw new ConfigError(`duplicate target id: ${target.id}`);
    seen.add(target.id);
    if (typeof target.name !== "string" || !target.name.trim()) throw new ConfigError(`${label}.name is required`);
    let url;
    try {
      url = new URL(target.url);
    } catch {
      throw new ConfigError(`${label}.url must be an absolute http(s) URL`);
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new ConfigError(`${label}.url must use http or https`);
    }
    const expectStatus = target.expectStatus ?? [200];
    if (!Array.isArray(expectStatus) || expectStatus.length === 0 || expectStatus.some((code) => !Number.isInteger(code))) {
      throw new ConfigError(`${label}.expectStatus must be a non-empty array of HTTP status codes`);
    }
    const slo = target.slo ?? {};
    if (!isRecord(slo)) throw new ConfigError(`${label}.slo must be an object`);
    const availabilityTarget = slo.availabilityTarget ?? 0.999;
    if (typeof availabilityTarget !== "number" || !(availabilityTarget > 0 && availabilityTarget < 1)) {
      throw new ConfigError(`${label}.slo.availabilityTarget must be between 0 and 1`);
    }
    const latencyP95Ms = positiveNumber(slo.latencyP95Ms ?? 1000, `${label}.slo.latencyP95Ms`);
    return {
      id: target.id,
      name: target.name.trim(),
      description: typeof target.description === "string" ? target.description.trim() : "",
      url: target.url,
      method: typeof target.method === "string" ? target.method.toUpperCase() : "GET",
      expectStatus,
      timeoutMs: positiveNumber(target.timeoutMs ?? 5000, `${label}.timeoutMs`, { integer: true }),
      slo: { availabilityTarget, latencyP95Ms },
    };
  });

  const burnRate = { ...DEFAULT_BURN_RULES };
  if (config.burnRate !== undefined) {
    if (!isRecord(config.burnRate)) throw new ConfigError("config.burnRate must be an object");
    for (const key of Object.keys(DEFAULT_BURN_RULES)) {
      if (config.burnRate[key] === undefined) continue;
      const rule = config.burnRate[key];
      if (!isRecord(rule)) throw new ConfigError(`burnRate.${key} must be an object`);
      const merged = { ...DEFAULT_BURN_RULES[key], ...rule };
      positiveNumber(merged.longMinutes, `burnRate.${key}.longMinutes`, { integer: true });
      positiveNumber(merged.shortMinutes, `burnRate.${key}.shortMinutes`, { integer: true });
      positiveNumber(merged.threshold, `burnRate.${key}.threshold`);
      if (!Number.isInteger(merged.minShortFailures) || merged.minShortFailures < 0) {
        throw new ConfigError(`burnRate.${key}.minShortFailures must be a non-negative integer`);
      }
      if (merged.shortMinutes > merged.longMinutes) {
        throw new ConfigError(`burnRate.${key}.shortMinutes must not exceed longMinutes`);
      }
      if (!["page", "ticket", "warn"].includes(merged.severity)) {
        throw new ConfigError(`burnRate.${key}.severity must be page, ticket or warn`);
      }
      burnRate[key] = merged;
    }
  }

  return {
    ...DEFAULT_CONFIG,
    ...config,
    intervalSeconds: positiveNumber(config.intervalSeconds ?? DEFAULT_CONFIG.intervalSeconds, "intervalSeconds", { integer: true }),
    windowDays: positiveNumber(config.windowDays ?? DEFAULT_CONFIG.windowDays, "windowDays", { integer: true }),
    noDataMinutes: positiveNumber(config.noDataMinutes ?? DEFAULT_CONFIG.noDataMinutes, "noDataMinutes"),
    consecutiveFailures: positiveNumber(config.consecutiveFailures ?? DEFAULT_CONFIG.consecutiveFailures, "consecutiveFailures", { integer: true }),
    latencyWindowMinutes: positiveNumber(config.latencyWindowMinutes ?? DEFAULT_CONFIG.latencyWindowMinutes, "latencyWindowMinutes"),
    latencyShortMinutes: positiveNumber(config.latencyShortMinutes ?? DEFAULT_CONFIG.latencyShortMinutes, "latencyShortMinutes"),
    latencyMinSlowSamples: positiveNumber(config.latencyMinSlowSamples ?? DEFAULT_CONFIG.latencyMinSlowSamples, "latencyMinSlowSamples", { integer: true }),
    burnRate,
    targets,
  };
}

export function loadConfig(path) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new ConfigError(`cannot read config ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return validateConfig(parsed);
}

export function emptyState(nowMs = Date.now()) {
  return { schema: STATE_SCHEMA, updatedAt: new Date(nowMs).toISOString(), targets: {} };
}

export function loadState(path, nowMs = Date.now()) {
  if (!existsSync(path)) return emptyState(nowMs);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new ConfigError(`cannot read state ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(parsed) || parsed.schema !== STATE_SCHEMA || !isRecord(parsed.targets)) {
    throw new ConfigError(`state ${path} is not a ${STATE_SCHEMA} document`);
  }
  return parsed;
}

export function saveState(path, state) {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(state)}\n`, "utf8");
  renameSync(temporary, path);
}

/**
 * Append one sample to a target's series and trim it to the retention window
 * and sample cap. Mutates and returns the state.
 */
export function appendSample(state, targetId, sample, { retentionMs = null, maxSamples = 60000 } = {}) {
  const entry = state.targets[targetId] ?? { samples: [] };
  if (!Array.isArray(entry.samples)) entry.samples = [];
  const at = Date.parse(sample.at);
  const last = entry.samples.at(-1);
  if (last === undefined || Date.parse(last.at) <= at) {
    entry.samples.push(sample);
  } else {
    let index = entry.samples.length;
    while (index > 0 && Date.parse(entry.samples[index - 1].at) > at) index -= 1;
    entry.samples.splice(index, 0, sample);
  }
  if (retentionMs !== null) {
    const cutoff = Date.parse(sample.at) - retentionMs;
    let drop = 0;
    while (drop < entry.samples.length && Date.parse(entry.samples[drop].at) < cutoff) drop += 1;
    if (drop > 0) entry.samples.splice(0, drop);
  }
  if (entry.samples.length > maxSamples) entry.samples.splice(0, entry.samples.length - maxSamples);
  state.targets[targetId] = entry;
  state.updatedAt = sample.at;
  return state;
}

/** Probe one target once. Never throws: a network error is a failed sample. */
export async function probeTarget(target, { fetchImpl = globalThis.fetch, nowMs = Date.now() } = {}) {
  const startedAt = Date.now();
  const at = new Date(nowMs).toISOString();
  const timeoutMs = target.timeoutMs ?? 5000;
  let status = 0;
  let ok = false;
  let error = null;
  try {
    if (typeof fetchImpl !== "function") throw new Error("fetch is unavailable in this Node build");
    const response = await fetchImpl(target.url, {
      method: target.method ?? "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { "user-agent": "dirgha-slo-synthetic/1", accept: "*/*" },
    });
    status = response.status;
    await response.arrayBuffer().catch(() => {});
    ok = (target.expectStatus ?? [200]).includes(status);
    if (!ok) error = `unexpected status ${status}`;
  } catch (caught) {
    error = caught?.name === "TimeoutError" ? `timeout after ${timeoutMs}ms` : String(caught?.message ?? caught);
  }
  const durationMs = Date.now() - startedAt;
  return { at, ok, status, durationMs, error };
}

/**
 * A time-ordered series with prefix sums so window queries are O(log n).
 * `pushSample` keeps it incremental for the 30-day simulator.
 */
export function createSeries(samples = []) {
  const series = { samples: [], prefixFailed: [0] };
  for (const sample of samples) pushSample(series, sample);
  return series;
}

export function pushSample(series, sample) {
  const t = typeof sample.t === "number" ? sample.t : Date.parse(sample.at);
  const ok = Boolean(sample.ok);
  series.samples.push({
    t,
    ok,
    status: Number(sample.status ?? 0),
    durationMs: Number(sample.durationMs ?? 0),
  });
  series.prefixFailed.push(series.prefixFailed[series.prefixFailed.length - 1] + (ok ? 0 : 1));
  return series;
}

function lowerBound(samples, cutoff) {
  let lo = 0;
  let hi = samples.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (samples[mid].t <= cutoff) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function upperBound(samples, nowMs) {
  let lo = 0;
  let hi = samples.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (samples[mid].t <= nowMs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Counts over the trailing `minutes` window ending at `nowMs` (exclusive start). */
export function windowStats(series, nowMs, minutes) {
  const samples = series.samples;
  const lo = lowerBound(samples, nowMs - minutes * 60_000);
  const hi = upperBound(samples, nowMs);
  const total = hi - lo;
  const failed = series.prefixFailed[hi] - series.prefixFailed[lo];
  return { minutes, total, failed, ok: total - failed };
}

/** Nearest-rank p95 over the trailing window; null when the window is empty. */
export function windowP95(series, nowMs, minutes) {
  const samples = series.samples;
  const lo = lowerBound(samples, nowMs - minutes * 60_000);
  const hi = upperBound(samples, nowMs);
  if (hi <= lo) return null;
  const durations = [];
  for (let index = lo; index < hi; index += 1) durations.push(samples[index].durationMs);
  durations.sort((a, b) => a - b);
  const rank = Math.ceil(0.95 * durations.length);
  return durations[Math.min(durations.length - 1, Math.max(0, rank - 1))];
}

function burnOf(stats, errorBudget) {
  if (stats.total === 0) return null;
  return stats.failed / stats.total / errorBudget;
}

function round(value, digits = 4) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/**
 * Evaluate one target against its recorded samples. Accepts a raw sample array
 * or a series from `createSeries`. Pure: the same inputs always produce the
 * same alerts.
 */
export function evaluateTarget(target, samplesOrSeries, config, nowMs) {
  const series = Array.isArray(samplesOrSeries) ? createSeries(samplesOrSeries) : samplesOrSeries;
  const availabilityTarget = target.slo?.availabilityTarget ?? 0.999;
  const latencyTargetMs = target.slo?.latencyP95Ms ?? 1000;
  const errorBudget = 1 - availabilityTarget;
  const alerts = [];
  const push = (alert) => alerts.push({ targetId: target.id, runbook: RUNBOOK, ...alert });

  const newest = series.samples.at(-1) ?? null;
  const newestAgeMs = newest ? nowMs - newest.t : null;
  const noData = newest === null || newestAgeMs > (config.noDataMinutes ?? 5) * 60_000;

  const windowDays = config.windowDays ?? 30;
  const budgetStats = windowStats(series, nowMs, windowDays * 1440);
  const budgetBurn = burnOf(budgetStats, errorBudget);
  const observed = budgetStats.total === 0 ? null : budgetStats.ok / budgetStats.total;
  const budgetRemainingPct =
    observed === null ? null : round(Math.max(0, Math.min(100, ((observed - availabilityTarget) / errorBudget) * 100)), 2);
  const oldest = series.samples[0] ?? null;
  const coveragePct =
    oldest === null ? 0 : round(Math.min(100, ((nowMs - oldest.t) / (windowDays * 86_400_000)) * 100), 1);

  for (const [id, rule] of Object.entries(config.burnRate)) {
    const spanMs = newest && oldest ? newest.t - oldest.t : 0;
    const coverage = spanMs / (rule.longMinutes * 60_000);
    if (coverage < (rule.minCoveragePct ?? 50) / 100) continue;
    const long = windowStats(series, nowMs, rule.longMinutes);
    const short = windowStats(series, nowMs, rule.shortMinutes);
    const longBurn = burnOf(long, errorBudget);
    const shortBurn = burnOf(short, errorBudget);
    if (longBurn === null || shortBurn === null) continue;
    const fires =
      longBurn >= rule.threshold &&
      shortBurn >= rule.threshold &&
      short.failed >= (rule.minShortFailures ?? 1);
    if (!fires) continue;
    push({
      id: `${id}-burn`,
      severity: rule.severity,
      burnRate: round(longBurn, 2),
      shortBurnRate: round(shortBurn, 2),
      threshold: rule.threshold,
      longMinutes: rule.longMinutes,
      shortMinutes: rule.shortMinutes,
      message:
        `${target.name}: ${id} burn ${round(longBurn, 2)}x over ${rule.longMinutes} min ` +
        `(short ${round(shortBurn, 2)}x over ${rule.shortMinutes} min, threshold ${rule.threshold}x; ` +
        `${short.failed}/${short.total} failed probes in the short window)`,
    });
  }

  const recent = series.samples.slice(-Math.max(config.consecutiveFailures ?? 2, 1));
  if (noData) {
    push({
      id: "no-data",
      severity: "warn",
      message:
        newest === null
          ? `${target.name}: no probe samples recorded`
          : `${target.name}: no probe sample for ${Math.round(newestAgeMs / 60_000)} min (prober may be down)`,
    });
  } else if (recent.length >= (config.consecutiveFailures ?? 2) && recent.every((sample) => !sample.ok)) {
    push({
      id: "probe-down",
      severity: "page",
      message: `${target.name}: last ${recent.length} consecutive probes failed (status ${recent.at(-1).status})`,
    });
  }

  const fastRule = config.burnRate.fast;
  const fastShort = windowStats(series, nowMs, fastRule.shortMinutes);
  if (!noData && fastShort.failed > 0 && fastShort.failed < (fastRule.minShortFailures ?? 2)) {
    push({
      id: "single-failure",
      severity: "warn",
      failedSamples: fastShort.failed,
      shortMinutes: fastRule.shortMinutes,
      message:
        `${target.name}: ${fastShort.failed} failed probe(s) in the last ${fastRule.shortMinutes} min ` +
        `(below the ${fastRule.minShortFailures ?? 2}-probe page threshold)`,
    });
  }

  const latencyP95Ms = windowP95(series, nowMs, config.latencyWindowMinutes ?? 60);
  const shortLatency = windowStats(series, nowMs, config.latencyShortMinutes ?? 5);
  const shortLo = lowerBound(series.samples, nowMs - (config.latencyShortMinutes ?? 5) * 60_000);
  const shortHi = upperBound(series.samples, nowMs);
  let slowSamples = 0;
  for (let index = shortLo; index < shortHi; index += 1) {
    if (series.samples[index].durationMs > latencyTargetMs) slowSamples += 1;
  }
  if (latencyP95Ms !== null && latencyP95Ms > latencyTargetMs) {
    const sustained = slowSamples >= (config.latencyMinSlowSamples ?? 2);
    push({
      id: "latency",
      severity: sustained ? "page" : "warn",
      p95Ms: latencyP95Ms,
      targetMs: latencyTargetMs,
      slowSamples,
      windowMinutes: config.latencyWindowMinutes ?? 60,
      message:
        `${target.name}: p95 ${latencyP95Ms} ms over ${config.latencyWindowMinutes ?? 60} min exceeds ` +
        `${latencyTargetMs} ms target (${slowSamples} slow probes in the last ${config.latencyShortMinutes ?? 5} min` +
        `${shortLatency.total ? ` of ${shortLatency.total}` : ""})`,
    });
  }

  if (budgetBurn !== null && budgetBurn >= 1 && coveragePct >= 80) {
    push({
      id: "budget-exhausted",
      severity: "page",
      burnRate: round(budgetBurn, 2),
      threshold: 1,
      windowDays,
      message: `${target.name}: ${windowDays}-day error budget exhausted (burn ${round(budgetBurn, 2)}x, availability ${round(observed, 6)})`,
    });
  }

  const hasPage = alerts.some((alert) => alert.severity === "page");
  const hasTicket = alerts.some((alert) => alert.severity === "ticket");
  const hasWarn = alerts.some((alert) => alert.severity === "warn");
  const state = noData ? "unknown" : hasPage || hasTicket ? "degraded" : hasWarn ? "warn" : "healthy";

  return {
    targetId: target.id,
    name: target.name,
    state,
    availability: {
      windowDays,
      samples: budgetStats.total,
      failed: budgetStats.failed,
      observed: round(observed, 6),
      target: availabilityTarget,
      errorBudgetRemainingPct: budgetRemainingPct,
      burnRate: round(budgetBurn, 3),
      coveragePct,
    },
    latency: {
      p95Ms: latencyP95Ms,
      targetMs: latencyTargetMs,
      slowSamples,
    },
    lastSampleAt: newest ? new Date(newest.t).toISOString() : null,
    alerts,
  };
}

/** Evaluate every target in the config against the state. */
export function evaluateAll(config, state, nowMs) {
  const targets = config.targets.map((target) => {
    const samples = state.targets?.[target.id]?.samples ?? [];
    return evaluateTarget(target, samples, config, nowMs);
  });
  const alerts = targets.flatMap((target) => target.alerts);
  const stateName = targets.some((target) => target.state === "degraded")
    ? "degraded"
    : targets.some((target) => target.state === "warn")
      ? "warn"
      : targets.some((target) => target.state === "unknown")
        ? "unknown"
        : "healthy";
  return {
    schema: REPORT_SCHEMA,
    generatedAt: new Date(nowMs).toISOString(),
    service: config.service,
    state: stateName,
    targets,
    alerts,
  };
}

/** Probe every target, append to state, save, and evaluate. */
export async function runOnce({ config, state, nowMs = Date.now(), probe = true, statePath = null, fetchImpl = globalThis.fetch }) {
  const probes = [];
  if (probe) {
    for (const target of config.targets) {
      const sample = await probeTarget(target, { fetchImpl, nowMs });
      appendSample(state, target.id, sample, { retentionMs: (config.windowDays + 1) * 86_400_000 });
      probes.push({ targetId: target.id, ...sample });
    }
    if (statePath) saveState(statePath, state);
  }
  const report = evaluateAll(config, state, nowMs);
  return { report, probes };
}

/** POST the report to a webhook. The URL is never echoed. */
export async function notifyWebhook(url, report, { fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}) {
  const payload = JSON.stringify({ ...report, schema: NOTIFICATION_SCHEMA });
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "dirgha-slo-synthetic/1" },
    body: payload,
    signal: AbortSignal.timeout(timeoutMs),
  });
  return { status: response.status, ok: response.ok };
}

function parseArgs(argv) {
  const options = {
    config: null,
    state: null,
    now: null,
    probe: true,
    webhookUrl: null,
    json: false,
    help: false,
    loop: 1,
    intervalSeconds: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") {
      options.help = true;
      continue;
    }
    if (argument === "--json") {
      options.json = true;
      continue;
    }
    if (argument === "--no-probe") {
      options.probe = false;
      continue;
    }
    const value = argv[index + 1];
    const take = (name) => {
      if (value === undefined || value.startsWith("--")) throw new ConfigError(`${name} requires a value`);
      index += 1;
      return value;
    };
    if (argument === "--config") options.config = take("--config");
    else if (argument === "--state") options.state = take("--state");
    else if (argument === "--now") options.now = take("--now");
    else if (argument === "--webhook-url") options.webhookUrl = take("--webhook-url");
    else if (argument === "--loop") {
      const parsed = Number(take("--loop"));
      if (!Number.isInteger(parsed) || parsed < 1) throw new ConfigError("--loop must be a positive integer");
      options.loop = parsed;
    } else if (argument === "--interval-seconds") {
      const parsed = Number(take("--interval-seconds"));
      if (!Number.isFinite(parsed) || parsed <= 0) throw new ConfigError("--interval-seconds must be a positive number");
      options.intervalSeconds = parsed;
    } else throw new ConfigError(`unknown argument: ${argument}`);
  }
  return options;
}

const USAGE = `Usage:
  node scripts/slo-synthetic.mjs --config <config.json> --state <state.json>
                                 [--now <iso>] [--no-probe] [--webhook-url <url>]
                                 [--loop <n>] [--interval-seconds <s>]
                                 [--json] [--help]

Probes every target in the config, appends the sample to the state file,
evaluates the SLOs and prints the alert report. A page alert exits 1.
--loop <n> runs n probe rounds spaced by --interval-seconds (default: the
config intervalSeconds) and saves state after every round, so a scheduled
job can keep 60-second probe resolution. The webhook URL may also be set with
DIRGHA_SLO_WEBHOOK_URL; it is never printed.

Exit codes: 0 no page alert, 1 at least one page alert, 2 usage/config error.`;

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`slo-synthetic: ${error.message}\n`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (!options.config || !options.state) {
    process.stderr.write("slo-synthetic: --config and --state are required\n");
    return 2;
  }
  let config;
  let state;
  let nowMs;
  try {
    config = loadConfig(options.config);
    nowMs = options.now ? Date.parse(options.now) : Date.now();
    if (!Number.isFinite(nowMs)) throw new ConfigError("--now must be an ISO-8601 timestamp");
    state = loadState(options.state, nowMs);
  } catch (error) {
    process.stderr.write(`slo-synthetic: ${error.message}\n`);
    return 2;
  }
  const intervalSeconds = options.intervalSeconds ?? config.intervalSeconds;
  const rounds = [];
  let report = null;
  let probes = [];
  let pageAlerts = 0;
  for (let round = 0; round < options.loop; round += 1) {
    const roundNow = options.now ? nowMs + round * intervalSeconds * 1000 : Date.now();
    const result = await runOnce({ config, state, nowMs: roundNow, probe: options.probe, statePath: options.state });
    report = result.report;
    probes = result.probes;
    const roundPages = report.alerts.filter((alert) => alert.severity === "page").length;
    pageAlerts += roundPages;
    rounds.push({
      at: report.generatedAt,
      state: report.state,
      alerts: report.alerts.map((alert) => alert.id),
      pageAlerts: roundPages,
    });
    if (round < options.loop - 1 && options.probe) await sleep(intervalSeconds * 1000);
  }
  const webhookUrl = options.webhookUrl ?? process.env.DIRGHA_SLO_WEBHOOK_URL ?? null;
  let notification = null;
  if (webhookUrl && report.alerts.length > 0) {
    try {
      notification = await notifyWebhook(webhookUrl, report);
    } catch {
      notification = { ok: false, error: "webhook delivery failed" };
    }
  }
  const output = { ...report, probes, notification, rounds: options.loop > 1 ? rounds : undefined };
  if (options.json) {
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  } else {
    process.stdout.write(`slo-synthetic: ${report.state} (${report.alerts.length} alert(s))\n`);
    for (const target of report.targets) {
      const availability = target.availability.observed === null ? "no data" : target.availability.observed;
      process.stdout.write(
        `  ${target.targetId}: ${target.state} availability=${availability} ` +
          `p95=${target.latency.p95Ms ?? "n/a"}ms budgetRemaining=${target.availability.errorBudgetRemainingPct ?? "n/a"}%\n`,
      );
    }
    for (const alert of report.alerts) {
      process.stdout.write(`  [${alert.severity}] ${alert.id}: ${alert.message}\n`);
    }
  }
  return pageAlerts > 0 ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => {
    process.exitCode = code;
  });
}
