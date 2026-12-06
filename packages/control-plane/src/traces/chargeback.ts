/**
 * Control-plane chargeback summary: decision/trace/verification counts grouped
 * by source, UTC day and trace validity.
 *
 * This is the enterprise counterpart to the GPU chargeback CSV: it answers
 * "how many gate decisions did this workspace consume, of what kind, and how
 * many of the underlying traces verified" from the same ledger rows the audit
 * export carries. Entries whose verdict is missing or unrecognised are counted
 * under `other` rather than dropped, so a decision can never vanish from a
 * total silently.
 *
 * CSV output follows RFC 4180 (CRLF lines, doubled quotes inside quoted
 * fields) and additionally neutralises spreadsheet formula injection: a text
 * cell whose first non-space character is `=`, `+`, `-` or `@` is prefixed
 * with a single quote so a spreadsheet treats it as text, not a formula.
 */

import type { AuditExportFilter } from "./export.ts";

/** The smallest trace shape the summary needs; audit-export traces satisfy it. */
export interface ChargebackTraceInput {
  source: string;
  createdAt: string;
  valid: boolean;
  entries: ReadonlyArray<{ verdict?: unknown }>;
}

export type ChargebackValidity = "valid" | "invalid";

export interface ChargebackDecisions {
  ALLOW: number;
  REFUSE: number;
  ESCALATE: number;
  APPROVED: number;
  INFO: number;
  other: number;
  total: number;
}

export interface ChargebackRow {
  source: string;
  day: string;
  validity: ChargebackValidity;
  traces: number;
  entries: number;
  decisions: ChargebackDecisions;
}

export interface ChargebackSummary {
  workspaceId: string;
  generatedAt: string;
  filter: AuditExportFilter;
  truncated: boolean;
  rows: ChargebackRow[];
  totals: {
    traces: number;
    entries: number;
    valid: number;
    invalid: number;
    decisions: ChargebackDecisions;
  };
}

const KNOWN_VERDICTS = new Set(["ALLOW", "REFUSE", "ESCALATE", "APPROVED", "INFO"]);

function emptyDecisions(): ChargebackDecisions {
  return { ALLOW: 0, REFUSE: 0, ESCALATE: 0, APPROVED: 0, INFO: 0, other: 0, total: 0 };
}

function addDecisions(into: ChargebackDecisions, from: ChargebackDecisions): void {
  into.ALLOW += from.ALLOW;
  into.REFUSE += from.REFUSE;
  into.ESCALATE += from.ESCALATE;
  into.APPROVED += from.APPROVED;
  into.INFO += from.INFO;
  into.other += from.other;
  into.total += from.total;
}

/** UTC calendar day of a trace; an unparseable timestamp groups under `unknown`. */
function dayOf(createdAt: string): string {
  const ms = Date.parse(createdAt);
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : "unknown";
}

function verdictBucket(verdict: unknown): keyof ChargebackDecisions {
  if (typeof verdict !== "string") return "other";
  const normalized = verdict.trim().toUpperCase();
  return KNOWN_VERDICTS.has(normalized) ? (normalized as keyof ChargebackDecisions) : "other";
}

export function summarizeChargebackTraces(input: {
  workspaceId: string;
  generatedAt: string;
  filter: AuditExportFilter;
  truncated?: boolean;
  traces: readonly ChargebackTraceInput[];
}): ChargebackSummary {
  const groups = new Map<string, ChargebackRow>();
  for (const trace of input.traces) {
    const day = dayOf(trace.createdAt);
    const validity: ChargebackValidity = trace.valid ? "valid" : "invalid";
    const key = JSON.stringify([trace.source, day, validity]);
    let row = groups.get(key);
    if (!row) {
      row = {
        source: trace.source,
        day,
        validity,
        traces: 0,
        entries: 0,
        decisions: emptyDecisions(),
      };
      groups.set(key, row);
    }
    row.traces += 1;
    row.entries += trace.entries.length;
    for (const entry of trace.entries) {
      row.decisions[verdictBucket(entry.verdict)] += 1;
      row.decisions.total += 1;
    }
  }

  const rows = [...groups.values()].sort((a, b) =>
    a.day < b.day ? -1 : a.day > b.day ? 1
    : a.source < b.source ? -1 : a.source > b.source ? 1
    : a.validity < b.validity ? -1 : a.validity > b.validity ? 1 : 0,
  );

  const totalsDecisions = emptyDecisions();
  let valid = 0;
  let invalid = 0;
  let entries = 0;
  for (const row of rows) {
    if (row.validity === "valid") valid += row.traces;
    else invalid += row.traces;
    entries += row.entries;
    addDecisions(totalsDecisions, row.decisions);
  }

  return {
    workspaceId: input.workspaceId,
    generatedAt: input.generatedAt,
    filter: input.filter,
    truncated: input.truncated ?? false,
    rows,
    totals: {
      traces: input.traces.length,
      entries,
      valid,
      invalid,
      decisions: totalsDecisions,
    },
  };
}

/**
 * Escape one CSV cell (RFC 4180 quoting plus formula-injection prefixing).
 * Numbers are written as-is — they cannot open a formula. Text whose first
 * non-blank character is `=`, `+`, `-` or `@` gets a leading `'`; a cell
 * containing a comma, quote or line break is quoted with quotes doubled.
 */
export function escapeCsvCell(value: string | number): string {
  if (typeof value === "number") return String(value);
  const raw = String(value);
  const firstSignificant = raw.replace(/^[\t\r\n ]+/, "").charAt(0);
  const cell =
    firstSignificant === "=" || firstSignificant === "+" || firstSignificant === "-" || firstSignificant === "@"
      ? `'${raw}`
      : raw;
  return /[",\r\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
}

const CSV_HEADER = [
  "workspaceId",
  "source",
  "day",
  "validity",
  "traces",
  "entries",
  "decisions_allow",
  "decisions_refuse",
  "decisions_escalate",
  "decisions_approved",
  "decisions_info",
  "decisions_other",
  "decisions_total",
] as const;

export function chargebackToCsv(summary: ChargebackSummary): string {
  const lines = [CSV_HEADER.map((cell) => escapeCsvCell(cell)).join(",")];
  for (const row of summary.rows) {
    lines.push(
      [
        escapeCsvCell(summary.workspaceId),
        escapeCsvCell(row.source),
        escapeCsvCell(row.day),
        escapeCsvCell(row.validity),
        escapeCsvCell(row.traces),
        escapeCsvCell(row.entries),
        escapeCsvCell(row.decisions.ALLOW),
        escapeCsvCell(row.decisions.REFUSE),
        escapeCsvCell(row.decisions.ESCALATE),
        escapeCsvCell(row.decisions.APPROVED),
        escapeCsvCell(row.decisions.INFO),
        escapeCsvCell(row.decisions.other),
        escapeCsvCell(row.decisions.total),
      ].join(","),
    );
  }
  return `${lines.join("\r\n")}\r\n`;
}
