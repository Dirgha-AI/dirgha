#!/usr/bin/env node
/**
 * status-page.mjs — static status-page generator for the Dirgha control plane.
 *
 * Reads a status document (or derives one from a synthetic-probe report) and
 * writes a self-contained `index.html` plus a machine-readable `status.json`
 * feed. The HTML has no external scripts, styles, fonts or images, so it can
 * be hosted on any static host or opened from disk.
 *
 * Honesty rules baked into the generator:
 *   - a component with no probe data is `unknown` ("No data"), never
 *     `operational`;
 *   - periods without samples are shown as no data, not as uptime;
 *   - resolved incidents are listed from the recorded incident file only —
 *     the generator never invents or backfills history;
 *   - when no incidents are recorded, the page says so.
 *
 * Usage:
 *   node scripts/status-page.mjs --input <status.json> --out <dir> [--json]
 *   node scripts/status-page.mjs --from-probes <probes.json> --config <synthetic-checks.json>
 *                                [--incidents <incidents.json>] [--maintenance <maintenance.json>]
 *                                [--now <iso>] --out <dir> [--json]
 *   node scripts/status-page.mjs --check --input <status.json>
 *
 * Exit codes: 0 ok, 1 invalid input, 2 usage error. Node standard library only.
 * Apache-2.0.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig } from "./slo-synthetic.mjs";

export const STATUS_SCHEMA = "dirgha.status-page/v1";
export const FEED_SCHEMA = "dirgha.status-feed/v1";
export const REPORT_SCHEMA = "dirgha.slo-synthetic/v1";

export const COMPONENT_STATUSES = Object.freeze([
  "operational",
  "degraded",
  "partial_outage",
  "major_outage",
  "maintenance",
  "unknown",
]);

export const STATUS_LABELS = Object.freeze({
  operational: "Operational",
  degraded: "Degraded performance",
  partial_outage: "Partial outage",
  major_outage: "Major outage",
  maintenance: "Maintenance",
  unknown: "No data",
});

const STATUS_RANK = Object.freeze({
  operational: 0,
  maintenance: 1,
  unknown: 2,
  degraded: 3,
  partial_outage: 4,
  major_outage: 5,
});

const INCIDENT_STATUSES = ["investigating", "identified", "monitoring", "resolved"];
const SEVERITIES = ["sev1", "sev2", "sev3", "sev4"];
const MAINTENANCE_STATUSES = ["scheduled", "in_progress", "completed"];

export class StatusInputError extends Error {
  constructor(message) {
    super(message);
    this.name = "StatusInputError";
  }
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIsoDate(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function validateIncident(incident, index) {
  const label = `incidents[${index}]`;
  if (!isRecord(incident)) throw new StatusInputError(`${label} must be an object`);
  if (typeof incident.id !== "string" || !incident.id.trim()) throw new StatusInputError(`${label}.id is required`);
  if (typeof incident.title !== "string" || !incident.title.trim()) throw new StatusInputError(`${label}.title is required`);
  if (!SEVERITIES.includes(incident.severity)) throw new StatusInputError(`${label}.severity must be one of ${SEVERITIES.join(", ")}`);
  if (!INCIDENT_STATUSES.includes(incident.status)) {
    throw new StatusInputError(`${label}.status must be one of ${INCIDENT_STATUSES.join(", ")}`);
  }
  if (!isIsoDate(incident.startedAt)) throw new StatusInputError(`${label}.startedAt must be an ISO-8601 timestamp`);
  if (incident.resolvedAt !== undefined && incident.resolvedAt !== null && !isIsoDate(incident.resolvedAt)) {
    throw new StatusInputError(`${label}.resolvedAt must be an ISO-8601 timestamp`);
  }
  const updates = incident.updates ?? [];
  if (!Array.isArray(updates)) throw new StatusInputError(`${label}.updates must be an array`);
  updates.forEach((update, updateIndex) => {
    if (!isRecord(update)) throw new StatusInputError(`${label}.updates[${updateIndex}] must be an object`);
    if (!isIsoDate(update.at)) throw new StatusInputError(`${label}.updates[${updateIndex}].at must be an ISO-8601 timestamp`);
    if (typeof update.message !== "string" || !update.message.trim()) {
      throw new StatusInputError(`${label}.updates[${updateIndex}].message is required`);
    }
    if (update.status !== undefined && !INCIDENT_STATUSES.includes(update.status)) {
      throw new StatusInputError(`${label}.updates[${updateIndex}].status must be one of ${INCIDENT_STATUSES.join(", ")}`);
    }
  });
  return {
    id: incident.id.trim(),
    title: incident.title.trim(),
    severity: incident.severity,
    status: incident.status,
    startedAt: incident.startedAt,
    resolvedAt: incident.resolvedAt ?? null,
    affectedComponents: Array.isArray(incident.affectedComponents) ? incident.affectedComponents.map(String) : [],
    updates: updates.map((update) => ({
      at: update.at,
      status: update.status ?? incident.status,
      message: update.message.trim(),
    })),
  };
}

function validateMaintenance(window, index) {
  const label = `maintenance[${index}]`;
  if (!isRecord(window)) throw new StatusInputError(`${label} must be an object`);
  if (typeof window.id !== "string" || !window.id.trim()) throw new StatusInputError(`${label}.id is required`);
  if (typeof window.title !== "string" || !window.title.trim()) throw new StatusInputError(`${label}.title is required`);
  if (!isIsoDate(window.startsAt) || !isIsoDate(window.endsAt)) {
    throw new StatusInputError(`${label}.startsAt and endsAt must be ISO-8601 timestamps`);
  }
  if (Date.parse(window.endsAt) <= Date.parse(window.startsAt)) {
    throw new StatusInputError(`${label}.endsAt must be after startsAt`);
  }
  const status = window.status ?? "scheduled";
  if (!MAINTENANCE_STATUSES.includes(status)) {
    throw new StatusInputError(`${label}.status must be one of ${MAINTENANCE_STATUSES.join(", ")}`);
  }
  return {
    id: window.id.trim(),
    title: window.title.trim(),
    startsAt: window.startsAt,
    endsAt: window.endsAt,
    status,
    description: typeof window.description === "string" ? window.description.trim() : "",
    affectedComponents: Array.isArray(window.affectedComponents) ? window.affectedComponents.map(String) : [],
  };
}

/** Validate and normalise a status-page input document. */
export function validateStatusInput(input) {
  if (!isRecord(input)) throw new StatusInputError("status input must be a JSON object");
  if (input.schema !== STATUS_SCHEMA) throw new StatusInputError(`status input schema must be "${STATUS_SCHEMA}"`);
  if (typeof input.service !== "string" || !input.service.trim()) throw new StatusInputError("service is required");
  if (!isIsoDate(input.generatedAt)) throw new StatusInputError("generatedAt must be an ISO-8601 timestamp");
  if (!Array.isArray(input.components) || input.components.length === 0) {
    throw new StatusInputError("components must be a non-empty array");
  }
  const seen = new Set();
  const components = input.components.map((component, index) => {
    const label = `components[${index}]`;
    if (!isRecord(component)) throw new StatusInputError(`${label} must be an object`);
    if (typeof component.id !== "string" || !component.id.trim()) throw new StatusInputError(`${label}.id is required`);
    if (seen.has(component.id)) throw new StatusInputError(`duplicate component id: ${component.id}`);
    seen.add(component.id);
    if (typeof component.name !== "string" || !component.name.trim()) throw new StatusInputError(`${label}.name is required`);
    if (!COMPONENT_STATUSES.includes(component.status)) {
      throw new StatusInputError(`${label}.status must be one of ${COMPONENT_STATUSES.join(", ")}`);
    }
    const availability = component.availability ?? null;
    if (availability !== null && !isRecord(availability)) throw new StatusInputError(`${label}.availability must be an object`);
    const latency = component.latency ?? null;
    if (latency !== null && !isRecord(latency)) throw new StatusInputError(`${label}.latency must be an object`);
    return {
      id: component.id.trim(),
      name: component.name.trim(),
      status: component.status,
      description: typeof component.description === "string" ? component.description.trim() : "",
      availability: availability
        ? {
            observed: typeof availability.observed === "number" ? availability.observed : null,
            target: typeof availability.target === "number" ? availability.target : null,
            windowDays: typeof availability.windowDays === "number" ? availability.windowDays : null,
            errorBudgetRemainingPct:
              typeof availability.errorBudgetRemainingPct === "number" ? availability.errorBudgetRemainingPct : null,
            samples: typeof availability.samples === "number" ? availability.samples : null,
            coveragePct: typeof availability.coveragePct === "number" ? availability.coveragePct : null,
          }
        : null,
      latency: latency
        ? {
            p95Ms: typeof latency.p95Ms === "number" ? latency.p95Ms : null,
            targetMs: typeof latency.targetMs === "number" ? latency.targetMs : null,
          }
        : null,
      lastSampleAt: isIsoDate(component.lastSampleAt) ? component.lastSampleAt : null,
    };
  });

  const incidents = (input.incidents ?? []).map(validateIncident);
  const maintenance = (input.maintenance ?? []).map(validateMaintenance);
  const slo = input.slo ?? null;
  if (slo !== null && !isRecord(slo)) throw new StatusInputError("slo must be an object");

  return {
    schema: STATUS_SCHEMA,
    service: input.service.trim(),
    generatedAt: input.generatedAt,
    source: typeof input.source === "string" && input.source.trim() ? input.source.trim() : "manual",
    components,
    slo: slo
      ? {
          windowDays: typeof slo.windowDays === "number" ? slo.windowDays : null,
          availabilityTarget: typeof slo.availabilityTarget === "number" ? slo.availabilityTarget : null,
          availabilityObserved: typeof slo.availabilityObserved === "number" ? slo.availabilityObserved : null,
          errorBudgetRemainingPct:
            typeof slo.errorBudgetRemainingPct === "number" ? slo.errorBudgetRemainingPct : null,
          coveragePct: typeof slo.coveragePct === "number" ? slo.coveragePct : null,
          burnRate: typeof slo.burnRate === "number" ? slo.burnRate : null,
          state: typeof slo.state === "string" ? slo.state : null,
        }
      : null,
    incidents,
    maintenance,
  };
}

/** Worst component status wins; all-unknown stays unknown. */
export function overallStatus(components) {
  if (!components.length) return "unknown";
  if (components.every((component) => component.status === "unknown")) return "unknown";
  let worst = "operational";
  for (const component of components) {
    if (STATUS_RANK[component.status] > STATUS_RANK[worst]) worst = component.status;
  }
  return worst;
}

function componentStatusFromTarget(target) {
  if (target.state === "unknown") return "unknown";
  const ids = new Set((target.alerts ?? []).map((alert) => alert.id));
  if (ids.has("probe-down")) return "major_outage";
  if (ids.has("budget-exhausted")) return "partial_outage";
  const observed = target.availability?.observed;
  const targetValue = target.availability?.target;
  if (typeof observed === "number" && typeof targetValue === "number" && observed < targetValue) return "degraded";
  if (target.state === "degraded") return "degraded";
  if (target.state === "warn") return "degraded";
  return "operational";
}

/**
 * Derive a status-page input from a synthetic-probe report
 * (`dirgha.slo-synthetic/v1`). Components map one-to-one to probe targets.
 */
export function deriveStatusInput({
  probeReport,
  config = null,
  incidents = [],
  maintenance = [],
  nowMs = Date.now(),
  service = null,
}) {
  if (!isRecord(probeReport) || probeReport.schema !== REPORT_SCHEMA) {
    throw new StatusInputError(`probe report schema must be "${REPORT_SCHEMA}"`);
  }
  if (!Array.isArray(probeReport.targets) || probeReport.targets.length === 0) {
    throw new StatusInputError("probe report has no targets");
  }
  const names = new Map((config?.targets ?? []).map((target) => [target.id, target]));
  const components = probeReport.targets.map((target) => {
    const configured = names.get(target.targetId);
    return {
      id: target.targetId,
      name: configured?.name ?? target.name ?? target.targetId,
      status: componentStatusFromTarget(target),
      description: configured?.description ?? "",
      availability: {
        observed: target.availability?.observed ?? null,
        target: target.availability?.target ?? null,
        windowDays: target.availability?.windowDays ?? null,
        errorBudgetRemainingPct: target.availability?.errorBudgetRemainingPct ?? null,
        samples: target.availability?.samples ?? null,
        coveragePct: target.availability?.coveragePct ?? null,
      },
      latency: {
        p95Ms: target.latency?.p95Ms ?? null,
        targetMs: target.latency?.targetMs ?? null,
      },
      lastSampleAt: target.lastSampleAt ?? null,
    };
  });

  const withData = probeReport.targets.filter((target) => target.availability?.observed !== null && target.availability?.observed !== undefined);
  const totalSamples = withData.reduce((sum, target) => sum + (target.availability.samples ?? 0), 0);
  const totalOk = withData.reduce(
    (sum, target) => sum + Math.round((target.availability.observed ?? 0) * (target.availability.samples ?? 0)),
    0,
  );
  const targets = withData.map((target) => target.availability.target).filter((value) => typeof value === "number");
  const budgets = withData
    .map((target) => target.availability.errorBudgetRemainingPct)
    .filter((value) => typeof value === "number");
  const burns = withData.map((target) => target.availability.burnRate).filter((value) => typeof value === "number");
  const coverages = withData
    .map((target) => target.availability.coveragePct)
    .filter((value) => typeof value === "number");
  const slo =
    withData.length === 0
      ? null
      : {
          windowDays: withData[0].availability.windowDays ?? null,
          availabilityTarget: targets.length ? Math.min(...targets) : null,
          availabilityObserved: totalSamples > 0 ? totalOk / totalSamples : null,
          errorBudgetRemainingPct: budgets.length ? Math.min(...budgets) : null,
          coveragePct: coverages.length ? Math.min(...coverages) : null,
          burnRate: burns.length ? Math.max(...burns) : null,
          state: probeReport.state ?? null,
        };

  return validateStatusInput({
    schema: STATUS_SCHEMA,
    service: service ?? config?.service ?? probeReport.service ?? "Dirgha control plane",
    generatedAt: new Date(nowMs).toISOString(),
    source: "synthetic-probes",
    components,
    slo,
    incidents,
    maintenance,
  });
}

function formatPercent(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "No data";
  return `${(value * 100).toFixed(3)}%`;
}

function formatPct(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "No data";
  return `${value.toFixed(1)}%`;
}

function formatMs(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "No data";
  return `${Math.round(value)} ms`;
}

function formatTime(value) {
  if (!isIsoDate(value)) return "unknown";
  return new Date(value).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
}

function severityLabel(severity) {
  return { sev1: "Sev1", sev2: "Sev2", sev3: "Sev3", sev4: "Sev4" }[severity] ?? severity;
}

function renderIncident(incident) {
  const updates = incident.updates
    .map(
      (update) =>
        `<li><time datetime="${escapeHtml(update.at)}">${escapeHtml(formatTime(update.at))}</time> ` +
        `<span class="pill pill-${escapeHtml(update.status)}">${escapeHtml(update.status)}</span> ` +
        `${escapeHtml(update.message)}</li>`,
    )
    .join("\n");
  return (
    `<article class="incident" id="${escapeHtml(incident.id)}">` +
    `<h3>${escapeHtml(incident.title)}</h3>` +
    `<p class="meta"><span class="sev sev-${escapeHtml(incident.severity)}">${escapeHtml(severityLabel(incident.severity))}</span> ` +
    `<span class="pill pill-${escapeHtml(incident.status)}">${escapeHtml(incident.status)}</span> ` +
    `Started ${escapeHtml(formatTime(incident.startedAt))}` +
    (incident.resolvedAt ? ` · Resolved ${escapeHtml(formatTime(incident.resolvedAt))}` : "") +
    `</p>` +
    (updates ? `<ul class="updates">${updates}</ul>` : "") +
    `</article>`
  );
}

const STYLES = `
:root{color-scheme:light dark;--bg:#f7f8fa;--card:#fff;--text:#16181d;--muted:#5b6472;--line:#dfe3ea;--ok:#1a7f37;--warn:#9a6700;--bad:#cf222e;--info:#0969da}
@media (prefers-color-scheme:dark){:root{--bg:#0d1117;--card:#161b22;--text:#e6edf3;--muted:#9da7b3;--line:#30363d;--ok:#3fb950;--warn:#d29922;--bad:#f85149;--info:#58a6ff}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:860px;margin:0 auto;padding:32px 20px 56px}h1{font-size:1.6rem;margin:0 0 4px}h2{font-size:1.15rem;margin:32px 0 10px}h3{font-size:1rem;margin:0 0 6px}
.updated{color:var(--muted);margin:0 0 18px;font-size:.9rem}
.banner{border-radius:10px;padding:14px 16px;font-weight:600;margin:0 0 8px;border:1px solid var(--line);background:var(--card)}
.banner.status-operational{border-color:var(--ok);color:var(--ok)}.banner.status-degraded,.banner.status-maintenance{border-color:var(--warn);color:var(--warn)}
.banner.status-partial_outage,.banner.status-major_outage{border-color:var(--bad);color:var(--bad)}.banner.status-unknown{color:var(--muted)}
table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden}
th,td{text-align:left;padding:10px 12px;border-bottom:1px solid var(--line);vertical-align:top}th{font-size:.8rem;text-transform:uppercase;letter-spacing:.04em;color:var(--muted)}tr:last-child td{border-bottom:0}
.badge{display:inline-block;padding:2px 8px;border-radius:999px;font-size:.82rem;font-weight:600;border:1px solid currentColor}
.badge.operational{color:var(--ok)}.badge.degraded,.badge.maintenance{color:var(--warn)}.badge.partial_outage,.badge.major_outage{color:var(--bad)}.badge.unknown{color:var(--muted)}
.incident{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px 16px;margin:0 0 12px}
.meta{color:var(--muted);font-size:.88rem;margin:0 0 8px}.updates{margin:0;padding-left:18px}.updates li{margin:4px 0}
.pill{font-size:.78rem;padding:1px 6px;border-radius:6px;background:var(--line)}.sev{font-weight:700}.sev-sev1{color:var(--bad)}.sev-sev2{color:var(--warn)}
.muted{color:var(--muted)}footer{margin-top:36px;padding-top:16px;border-top:1px solid var(--line);color:var(--muted);font-size:.86rem}
a{color:var(--info)}dl{display:grid;grid-template-columns:max-content 1fr;gap:6px 18px;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px 16px;margin:0}dt{color:var(--muted)}dd{margin:0}
`.trim();

/** Render the status page HTML from a validated input. Pure and deterministic. */
export function renderStatusPage(input) {
  const sourceCaption =
    input.source === "receipts"
      ? "Component health from recorded dirgha.receipt/v1 observations. A component with no observation data is shown as No data, never as operational."
      : "Component health from recorded synthetic probes. A component with no probe data is shown as No data, never as operational.";
  const honesty =
    input.source === "receipts"
      ? "Generated from recorded dirgha.receipt/v1 observations and incident records. No history is backfilled; periods with no observation data are shown as no data, not as uptime."
      : "Generated from recorded synthetic probe results and incident records. No history is backfilled; periods with no probe data are shown as no data, not as uptime.";
  const status = overallStatus(input.components);
  const nowMs = Date.parse(input.generatedAt);
  const active = input.incidents.filter((incident) => incident.status !== "resolved");
  const resolved = input.incidents
    .filter((incident) => incident.status === "resolved")
    .filter((incident) => {
      const ended = Date.parse(incident.resolvedAt ?? incident.startedAt);
      return nowMs - ended <= 30 * 86_400_000;
    })
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  const upcoming = input.maintenance
    .filter((window) => window.status !== "completed")
    .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));

  const componentRows = input.components
    .map((component) => {
      const coverage = component.availability?.coveragePct;
      const availability = component.availability
        ? typeof coverage === "number" && coverage < 80
          ? `Insufficient data <span class="muted">(${escapeHtml(String(coverage))}% of the ${escapeHtml(String(component.availability.windowDays ?? "window"))}-day window)</span>`
          : `${formatPercent(component.availability.observed)}` +
            (component.availability.target !== null ? ` <span class="muted">/ target ${formatPercent(component.availability.target)}</span>` : "") +
            (typeof coverage === "number" ? ` <span class="muted">· coverage ${escapeHtml(String(coverage))}%</span>` : "")
        : "No data";
      const latency = component.latency
        ? `${formatMs(component.latency.p95Ms)}` +
          (component.latency.targetMs !== null ? ` <span class="muted">/ target ${formatMs(component.latency.targetMs)}</span>` : "")
        : "No data";
      return (
        `<tr><td><strong>${escapeHtml(component.name)}</strong>` +
        (component.description ? `<br><span class="muted">${escapeHtml(component.description)}</span>` : "") +
        `</td><td><span class="badge ${escapeHtml(component.status)}">${escapeHtml(STATUS_LABELS[component.status])}</span></td>` +
        `<td>${availability}</td><td>${latency}</td>` +
        `<td>${component.lastSampleAt ? escapeHtml(formatTime(component.lastSampleAt)) : "No data"}</td></tr>`
      );
    })
    .join("\n");

  const sloBlock = input.slo
    ? `<section aria-labelledby="slo-heading"><h2 id="slo-heading">Service level objective</h2><dl>` +
      `<dt>Window</dt><dd>${input.slo.windowDays !== null ? `${escapeHtml(String(input.slo.windowDays))} days` : "No data"}</dd>` +
      `<dt>Availability target</dt><dd>${formatPercent(input.slo.availabilityTarget)}</dd>` +
      `<dt>Availability observed</dt><dd>${formatPercent(input.slo.availabilityObserved)}</dd>` +
      `<dt>Error budget remaining</dt><dd>${formatPct(input.slo.errorBudgetRemainingPct)}</dd>` +
      `<dt>Window coverage</dt><dd>${input.slo.coveragePct !== null ? `${escapeHtml(String(input.slo.coveragePct))}%` : "No data"}</dd>` +
      `<dt>Burn rate</dt><dd>${input.slo.burnRate !== null ? `${escapeHtml(String(input.slo.burnRate))}x` : "No data"}</dd>` +
      `<dt>State</dt><dd>${escapeHtml(input.slo.state ?? "unknown")}</dd>` +
      `</dl></section>`
    : "";

  const activeBlock = active.length
    ? `<section aria-labelledby="active-heading"><h2 id="active-heading">Active incidents</h2>${active.map(renderIncident).join("\n")}</section>`
    : "";

  const maintenanceBlock = upcoming.length
    ? `<section aria-labelledby="maintenance-heading"><h2 id="maintenance-heading">Scheduled maintenance</h2>${upcoming
        .map(
          (window) =>
            `<article class="incident"><h3>${escapeHtml(window.title)}</h3>` +
            `<p class="meta"><span class="pill">${escapeHtml(window.status)}</span> ` +
            `${escapeHtml(formatTime(window.startsAt))} – ${escapeHtml(formatTime(window.endsAt))}</p>` +
            (window.description ? `<p>${escapeHtml(window.description)}</p>` : "") +
            `</article>`,
        )
        .join("\n")}</section>`
    : "";

  const historyBlock = resolved.length
    ? resolved.map(renderIncident).join("\n")
    : `<p class="muted">No incidents recorded in the last 30 days.</p>`;

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(input.service)} status</title>
<style>${STYLES}</style>
</head>
<body>
<main>
<header>
<h1>${escapeHtml(input.service)} status</h1>
<p class="updated">Last updated <time datetime="${escapeHtml(input.generatedAt)}">${escapeHtml(formatTime(input.generatedAt))}</time></p>
<div class="banner status-${escapeHtml(status)}" role="status">${escapeHtml(STATUS_LABELS[status])}</div>
</header>
${activeBlock}
<section aria-labelledby="components-heading">
<h2 id="components-heading">Components</h2>
<table>
<caption class="muted">${escapeHtml(sourceCaption)}</caption>
<thead><tr><th scope="col">Component</th><th scope="col">Status</th><th scope="col">Availability</th><th scope="col">p95 latency</th><th scope="col">Last check</th></tr></thead>
<tbody>
${componentRows}
</tbody>
</table>
</section>
${sloBlock}
${maintenanceBlock}
<section aria-labelledby="history-heading">
<h2 id="history-heading">Incident history</h2>
${historyBlock}
</section>
<footer>
<p>Source: ${escapeHtml(input.source)}. Machine-readable feed: <a href="status.json">status.json</a>.</p>
<p>${escapeHtml(honesty)}</p>
</footer>
</main>
</body>
</html>
`;

  const feed = {
    schema: FEED_SCHEMA,
    generatedAt: input.generatedAt,
    service: input.service,
    status,
    source: input.source,
    components: input.components,
    slo: input.slo,
    incidents: input.incidents,
    maintenance: input.maintenance,
    honesty:
      honesty,
  };
  return { html, feed };
}

/** Validate, render and return both artifacts. */
export function buildStatusPage(input) {
  const normalized = validateStatusInput(input);
  const { html, feed } = renderStatusPage(normalized);
  return { html, feed, status: feed.status };
}

function parseArgs(argv) {
  const options = {
    input: null,
    fromProbes: null,
    config: null,
    incidents: null,
    maintenance: null,
    now: null,
    out: null,
    check: false,
    json: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") options.help = true;
    else if (argument === "--json") options.json = true;
    else if (argument === "--check") options.check = true;
    else {
      const value = argv[index + 1];
      const take = (name) => {
        if (value === undefined || value.startsWith("--")) throw new StatusInputError(`${name} requires a value`);
        index += 1;
        return value;
      };
      if (argument === "--input") options.input = take("--input");
      else if (argument === "--from-probes") options.fromProbes = take("--from-probes");
      else if (argument === "--config") options.config = take("--config");
      else if (argument === "--incidents") options.incidents = take("--incidents");
      else if (argument === "--maintenance") options.maintenance = take("--maintenance");
      else if (argument === "--now") options.now = take("--now");
      else if (argument === "--out") options.out = take("--out");
      else throw new StatusInputError(`unknown argument: ${argument}`);
    }
  }
  return options;
}

const USAGE = `Usage:
  node scripts/status-page.mjs --input <status.json> --out <dir> [--json]
  node scripts/status-page.mjs --from-probes <probes.json> --config <synthetic-checks.json>
                               [--incidents <incidents.json>] [--maintenance <maintenance.json>]
                               [--now <iso>] --out <dir> [--json]
  node scripts/status-page.mjs --check --input <status.json>

Writes <dir>/index.html and <dir>/status.json. Exit 0 ok, 1 invalid input, 2 usage error.`;

function readJson(path, label) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new StatusInputError(`cannot read ${label} ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`status-page: ${error.message}\n`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (!options.input && !options.fromProbes) {
    process.stderr.write("status-page: --input or --from-probes is required\n");
    return 2;
  }
  if (options.fromProbes && !options.config) {
    process.stderr.write("status-page: --config is required with --from-probes\n");
    return 2;
  }
  if (!options.check && !options.out) {
    process.stderr.write("status-page: --out is required unless --check is set\n");
    return 2;
  }
  try {
    let input;
    if (options.fromProbes) {
      const probeReport = readJson(options.fromProbes, "probe report");
      const config = loadConfig(options.config);
      const incidents = options.incidents ? readJson(options.incidents, "incidents") : [];
      const maintenance = options.maintenance ? readJson(options.maintenance, "maintenance") : [];
      const nowMs = options.now ? Date.parse(options.now) : Date.now();
      if (!Number.isFinite(nowMs)) throw new StatusInputError("--now must be an ISO-8601 timestamp");
      input = deriveStatusInput({ probeReport, config, incidents, maintenance, nowMs });
    } else {
      input = readJson(options.input, "status input");
    }
    const built = buildStatusPage(input);
    if (options.check) {
      if (options.json) process.stdout.write(`${JSON.stringify({ ok: true, status: built.status, components: built.feed.components.length })}\n`);
      else process.stdout.write(`status-page: valid (${built.status}, ${built.feed.components.length} component(s))\n`);
      return 0;
    }
    mkdirSync(options.out, { recursive: true });
    writeFileSync(join(options.out, "index.html"), built.html, "utf8");
    writeFileSync(join(options.out, "status.json"), `${JSON.stringify(built.feed, null, 2)}\n`, "utf8");
    if (options.json) {
      process.stdout.write(
        `${JSON.stringify({ ok: true, status: built.status, components: built.feed.components.length, out: resolve(options.out) })}\n`,
      );
    } else {
      process.stdout.write(`status-page: wrote index.html and status.json (${built.status}) to ${resolve(options.out)}\n`);
    }
    return 0;
  } catch (error) {
    process.stderr.write(`status-page: ${error.message}\n`);
    return error instanceof StatusInputError ? 1 : 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
