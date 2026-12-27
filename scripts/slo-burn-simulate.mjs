#!/usr/bin/env node
/**
 * slo-burn-simulate.mjs — 30-day synthetic SLO burn plan, simulated.
 *
 * Runs the real alert evaluator from slo-synthetic.mjs over 30 days of
 * deterministic synthetic probes (one per minute by default): a healthy
 * baseline with a small random failure rate, plus planned incidents that
 * exercise each alert rule. The report says which alerts fired, whether each
 * planned incident was detected, whether any page fired outside a planned
 * incident, and how much of the 30-day error budget was consumed.
 *
 * The plan is the same one written down in docs/operations/SLO-BURN-PLAN.md:
 *   day 5   8-minute total outage          -> fast-burn + probe-down page
 *   day 12  30-minute latency degradation  -> latency page
 *   day 19  60 minutes at 20% errors       -> slow-burn page
 *   day 26  one failed probe               -> single-failure warn, no page
 *
 * Usage:
 *   node scripts/slo-burn-simulate.mjs [--days 30] [--seed 20261227]
 *                                      [--interval-seconds 60] [--plan <file>]
 *                                      [--out <file>] [--json] [--help]
 *
 * Exit codes: 0 simulation green, 1 simulation not green, 2 usage/config error.
 * Node standard library only. Apache-2.0.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CONFIG_SCHEMA,
  DEFAULT_BURN_RULES,
  createSeries,
  evaluateTarget,
  pushSample,
  validateConfig,
} from "./slo-synthetic.mjs";

export const PLAN_SCHEMA = "dirgha.slo-burn-plan/v1";
export const REPORT_SCHEMA = "dirgha.slo-burn-simulation/v1";

export const DEFAULT_PLAN = Object.freeze({
  schema: PLAN_SCHEMA,
  seed: 20261227,
  days: 30,
  intervalSeconds: 60,
  target: {
    id: "api-health",
    name: "Control-plane API health",
    slo: { availabilityTarget: 0.999, latencyP95Ms: 1000 },
  },
  baseline: { failureRate: 0.00005, latencyMedianMs: 120, latencyJitterMs: 40 },
  incidents: [
    {
      id: "day-05-outage",
      day: 5,
      startMinuteOfDay: 600,
      durationMinutes: 8,
      kind: "outage",
      errorRate: 1,
      expectedAlerts: ["fast-burn", "probe-down"],
    },
    {
      id: "day-12-latency",
      day: 12,
      startMinuteOfDay: 840,
      durationMinutes: 30,
      kind: "latency",
      latencyMs: 2400,
      expectedAlerts: ["latency"],
    },
    {
      id: "day-19-partial",
      day: 19,
      startMinuteOfDay: 420,
      durationMinutes: 60,
      kind: "errors",
      errorRate: 0.2,
      expectedAlerts: ["slow-burn"],
    },
    {
      id: "day-26-blip",
      day: 26,
      startMinuteOfDay: 300,
      durationMinutes: 1,
      kind: "outage",
      errorRate: 1,
      expectedAlerts: ["single-failure"],
    },
  ],
});

/** Deterministic 32-bit PRNG (mulberry32). */
export function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function round(value, digits = 4) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function validatePlan(plan) {
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) throw new Error("plan must be a JSON object");
  if (plan.schema !== PLAN_SCHEMA) throw new Error(`plan.schema must be "${PLAN_SCHEMA}"`);
  if (!Number.isInteger(plan.days) || plan.days <= 0) throw new Error("plan.days must be a positive integer");
  if (!Number.isInteger(plan.intervalSeconds) || plan.intervalSeconds <= 0) {
    throw new Error("plan.intervalSeconds must be a positive integer");
  }
  if (!plan.target || typeof plan.target !== "object") throw new Error("plan.target is required");
  if (!Array.isArray(plan.incidents)) throw new Error("plan.incidents must be an array");
  for (const [index, incident] of plan.incidents.entries()) {
    if (!incident || typeof incident !== "object") throw new Error(`incidents[${index}] must be an object`);
    if (!Number.isInteger(incident.day) || incident.day < 1 || incident.day > plan.days) {
      throw new Error(`incidents[${index}].day must be between 1 and ${plan.days}`);
    }
    if (!Number.isFinite(incident.startMinuteOfDay) || incident.startMinuteOfDay < 0 || incident.startMinuteOfDay >= 1440) {
      throw new Error(`incidents[${index}].startMinuteOfDay must be within a day`);
    }
    if (!Number.isFinite(incident.durationMinutes) || incident.durationMinutes <= 0) {
      throw new Error(`incidents[${index}].durationMinutes must be positive`);
    }
    if (!["outage", "errors", "latency"].includes(incident.kind)) {
      throw new Error(`incidents[${index}].kind must be outage, errors or latency`);
    }
    if (!Array.isArray(incident.expectedAlerts)) throw new Error(`incidents[${index}].expectedAlerts must be an array`);
  }
  return plan;
}

function incidentWindow(incident, startMs) {
  const start = startMs + ((incident.day - 1) * 1440 + incident.startMinuteOfDay) * 60_000;
  const end = start + incident.durationMinutes * 60_000;
  return { start, end, detectFrom: start - 5 * 60_000, detectTo: end + 15 * 60_000 };
}

/**
 * Simulate the plan. Returns the report object; never writes files.
 */
export function simulate(planInput = DEFAULT_PLAN, options = {}) {
  const plan = validatePlan({ ...DEFAULT_PLAN, ...planInput });
  const days = options.days ?? plan.days;
  const seed = options.seed ?? plan.seed;
  const intervalSeconds = options.intervalSeconds ?? plan.intervalSeconds;
  if (!Number.isInteger(days) || days <= 0) throw new Error("days must be a positive integer");
  if (!Number.isInteger(intervalSeconds) || intervalSeconds <= 0) throw new Error("intervalSeconds must be a positive integer");

  const config = validateConfig({
    schema: CONFIG_SCHEMA,
    service: "dirgha-control-plane",
    intervalSeconds,
    windowDays: days,
    targets: [
      {
        id: plan.target.id,
        name: plan.target.name,
        url: "https://synthetic.invalid/health",
        expectStatus: [200],
        timeoutMs: 5000,
        slo: plan.target.slo,
      },
    ],
    burnRate: DEFAULT_BURN_RULES,
  });
  const target = config.targets[0];
  const availabilityTarget = target.slo.availabilityTarget;
  const latencyTargetMs = target.slo.latencyP95Ms;
  const errorBudget = 1 - availabilityTarget;

  const startMs = Date.UTC(2026, 11, 1, 0, 0, 0);
  const totalSamples = Math.floor((days * 86_400) / intervalSeconds);
  const stepMs = intervalSeconds * 1000;
  const rng = mulberry32(seed);
  const incidents = plan.incidents
    .filter((incident) => incident.day <= days)
    .map((incident) => ({ ...incident, window: incidentWindow(incident, startMs) }));

  const series = createSeries();
  const alertEvents = [];
  const active = new Set();
  const dayStats = Array.from({ length: days }, (_, index) => ({
    day: index + 1,
    samples: 0,
    failed: 0,
    slow: 0,
    alerts: [],
  }));

  for (let index = 0; index < totalSamples; index += 1) {
    const t = startMs + index * stepMs;
    const incident = incidents.find((entry) => t >= entry.window.start && t < entry.window.end);
    let ok = true;
    let durationMs;
    if (incident?.kind === "outage" || incident?.kind === "errors") {
      ok = rng() >= (incident.errorRate ?? 1);
      durationMs = Math.round(plan.baseline.latencyMedianMs + (rng() - 0.5) * 2 * plan.baseline.latencyJitterMs);
    } else if (incident?.kind === "latency") {
      durationMs = Math.round((incident.latencyMs ?? 2000) + (rng() - 0.5) * 2 * plan.baseline.latencyJitterMs);
    } else {
      ok = rng() >= plan.baseline.failureRate;
      durationMs = Math.round(plan.baseline.latencyMedianMs + (rng() - 0.5) * 2 * plan.baseline.latencyJitterMs);
    }
    durationMs = Math.max(1, durationMs);
    const sample = { t, at: new Date(t).toISOString(), ok, status: ok ? 200 : 503, durationMs };
    pushSample(series, sample);

    const dayIndex = Math.min(days - 1, Math.floor((t - startMs) / 86_400_000));
    dayStats[dayIndex].samples += 1;
    if (!ok) dayStats[dayIndex].failed += 1;
    if (durationMs > latencyTargetMs) dayStats[dayIndex].slow += 1;

    const evaluation = evaluateTarget(target, series, config, t);
    const current = new Set(evaluation.alerts.map((alert) => alert.id));
    for (const alert of evaluation.alerts) {
      if (active.has(alert.id)) continue;
      const matchedIncident = incidents.find(
        (entry) => t >= entry.window.detectFrom && t <= entry.window.detectTo,
      );
      alertEvents.push({
        at: new Date(t).toISOString(),
        t,
        alertId: alert.id,
        severity: alert.severity,
        burnRate: alert.burnRate ?? null,
        message: alert.message,
        incidentId: matchedIncident?.id ?? null,
        expected: matchedIncident ? matchedIncident.expectedAlerts.includes(alert.id) : false,
      });
      if (alert.severity !== "warn") dayStats[dayIndex].alerts.push(alert.id);
    }
    for (const id of [...active]) if (!current.has(id)) active.delete(id);
    for (const id of current) active.add(id);
  }

  const totalCount = series.samples.length;
  const totalFailed = series.prefixFailed[series.prefixFailed.length - 1];
  const observed = totalCount === 0 ? null : (totalCount - totalFailed) / totalCount;
  const burn = observed === null ? null : (1 - observed) / errorBudget;
  const budgetConsumedPct = burn === null ? null : round(burn * 100, 2);
  const budgetRemainingPct = burn === null ? null : round(Math.max(0, (1 - burn) * 100), 2);
  const durations = series.samples.map((sample) => sample.durationMs).sort((a, b) => a - b);
  const p95Rank = Math.ceil(0.95 * durations.length);
  const p95Ms = durations.length === 0 ? null : durations[Math.min(durations.length - 1, Math.max(0, p95Rank - 1))];
  const latencyMet = p95Ms !== null && p95Ms <= latencyTargetMs;

  const missed = [];
  for (const incident of incidents) {
    for (const expected of incident.expectedAlerts) {
      const fired = alertEvents.some(
        (event) =>
          event.alertId === expected &&
          event.t >= incident.window.detectFrom &&
          event.t <= incident.window.detectTo,
      );
      if (!fired) missed.push({ incidentId: incident.id, expectedAlert: expected });
    }
  }
  const unexpectedPages = alertEvents.filter(
    (event) => event.severity !== "warn" && event.incidentId === null,
  );
  const unexpectedWarns = alertEvents.filter(
    (event) => event.severity === "warn" && event.incidentId === null,
  );

  for (const day of dayStats) {
    const availability = day.samples === 0 ? null : (day.samples - day.failed) / day.samples;
    day.availability = round(availability, 6);
    day.budgetConsumedPct = availability === null ? null : round(((1 - availability) / errorBudget) * 100, 2);
  }

  const green =
    missed.length === 0 &&
    unexpectedPages.length === 0 &&
    budgetRemainingPct !== null &&
    budgetRemainingPct > 0 &&
    latencyMet;

  return {
    schema: REPORT_SCHEMA,
    generatedAt: new Date().toISOString(),
    seed,
    days,
    intervalSeconds,
    target: { id: target.id, name: target.name, ...target.slo },
    totals: {
      samples: totalCount,
      failed: totalFailed,
      availability: round(observed, 6),
      availabilityTarget,
      errorBudget,
      burnRate: round(burn, 3),
      budgetConsumedPct,
      budgetRemainingPct,
      p95Ms,
      latencyTargetMs,
      latencyMet,
    },
    incidents: incidents.map((incident) => ({
      id: incident.id,
      day: incident.day,
      kind: incident.kind,
      durationMinutes: incident.durationMinutes,
      expectedAlerts: incident.expectedAlerts,
      startedAt: new Date(incident.window.start).toISOString(),
      endedAt: new Date(incident.window.end).toISOString(),
    })),
    alerts: alertEvents.map(({ t, ...event }) => event),
    missed,
    unexpectedPages: unexpectedPages.map(({ t, ...event }) => event),
    unexpectedWarns: unexpectedWarns.map(({ t, ...event }) => event),
    daily: dayStats,
    green,
  };
}

function parseArgs(argv) {
  const options = { days: null, seed: null, intervalSeconds: null, plan: null, out: null, json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") options.help = true;
    else if (argument === "--json") options.json = true;
    else {
      const value = argv[index + 1];
      const take = (name) => {
        if (value === undefined || value.startsWith("--")) throw new Error(`${name} requires a value`);
        index += 1;
        return value;
      };
      if (argument === "--days") options.days = Number(take("--days"));
      else if (argument === "--seed") options.seed = Number(take("--seed"));
      else if (argument === "--interval-seconds") options.intervalSeconds = Number(take("--interval-seconds"));
      else if (argument === "--plan") options.plan = take("--plan");
      else if (argument === "--out") options.out = take("--out");
      else throw new Error(`unknown argument: ${argument}`);
    }
  }
  return options;
}

const USAGE = `Usage:
  node scripts/slo-burn-simulate.mjs [--days 30] [--seed 20261227]
                                     [--interval-seconds 60] [--plan <file>]
                                     [--out <file>] [--json] [--help]

Runs the 30-day synthetic SLO burn plan through the real alert evaluator and
prints the simulation report. Exit 0 when green, 1 when not green.`;

export function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`slo-burn-simulate: ${error.message}\n`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  let plan = DEFAULT_PLAN;
  if (options.plan) {
    try {
      plan = JSON.parse(readFileSync(options.plan, "utf8"));
    } catch (error) {
      process.stderr.write(`slo-burn-simulate: cannot read plan: ${error.message}\n`);
      return 2;
    }
  }
  let report;
  try {
    report = simulate(plan, {
      days: options.days ?? undefined,
      seed: options.seed ?? undefined,
      intervalSeconds: options.intervalSeconds ?? undefined,
    });
  } catch (error) {
    process.stderr.write(`slo-burn-simulate: ${error.message}\n`);
    return 2;
  }
  if (options.out) writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(
      `slo-burn-simulate: ${report.green ? "GREEN" : "NOT GREEN"} — ${report.days} days, ` +
        `${report.totals.samples} samples, availability ${report.totals.availability} ` +
        `(target ${report.totals.availabilityTarget}), budget remaining ${report.totals.budgetRemainingPct}%, ` +
        `p95 ${report.totals.p95Ms} ms (target ${report.totals.latencyTargetMs} ms)\n`,
    );
    for (const alert of report.alerts) {
      process.stdout.write(
        `  ${alert.at} [${alert.severity}] ${alert.alertId}${alert.incidentId ? ` (${alert.incidentId})` : ""}\n`,
      );
    }
    if (report.missed.length) process.stdout.write(`  missed: ${JSON.stringify(report.missed)}\n`);
    if (report.unexpectedPages.length) {
      process.stdout.write(`  unexpected pages: ${JSON.stringify(report.unexpectedPages)}\n`);
    }
  }
  return report.green ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
