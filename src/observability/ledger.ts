/**
 * Cost ledger: per-run / per-session usage records with honest cost status.
 *
 * Each record stores the provider/model, token counts and either an
 * estimated USD cost (from the local price catalogue), a known-free cost
 * (price entry with zero rates), or `null` with status "unknown" when no
 * price entry exists. Nothing is guessed.
 *
 * Records persist as append-only JSONL when a path is supplied. Summary
 * export and reconciliation are pure functions over the records.
 */

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { findPrice } from "../intelligence/prices.js";

export type CostStatus = "estimated" | "free" | "unknown";

export interface CostLedgerInput {
  runId: string;
  sessionId: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
}

export interface CostLedgerEntry {
  runId: string;
  sessionId: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number | null;
  costStatus: CostStatus;
  ts: string;
}

export interface CostLedgerOptions {
  /** Optional JSONL file to append records to. */
  path?: string;
  now?: () => Date;
}

export interface CostLedger {
  record(input: CostLedgerInput): CostLedgerEntry;
  entries(): CostLedgerEntry[];
}

function safeToken(n: number | undefined): number {
  return typeof n === "number" && Number.isFinite(n) && n >= 0
    ? Math.round(n)
    : 0;
}

export function priceEntryCost(
  provider: string,
  model: string,
  inputTokens: number,
  outputTokens: number,
  cachedTokens: number,
): { costUsd: number | null; costStatus: CostStatus } {
  const price = findPrice(provider, model);
  if (!price) return { costUsd: null, costStatus: "unknown" };
  // USD per million tokens means tokens * rate is already micro-USD. Round
  // each entry to whole micro-dollars so totals are order-independent and
  // reconcile exactly at ±0 across sessions/runs.
  const microUsd = Math.round(
    inputTokens * price.inputPerM +
      outputTokens * price.outputPerM +
      cachedTokens * (price.cachedInputPerM ?? 0),
  );
  if (!Number.isFinite(microUsd) || microUsd < 0) {
    return { costUsd: null, costStatus: "unknown" };
  }
  const allZero =
    price.inputPerM === 0 &&
    price.outputPerM === 0 &&
    (price.cachedInputPerM ?? 0) === 0;
  return {
    costUsd: allZero ? 0 : microUsd / 1_000_000,
    costStatus: allZero ? "free" : "estimated",
  };
}

export function createCostLedger(options: CostLedgerOptions = {}): CostLedger {
  const records: CostLedgerEntry[] = [];
  const now = options.now ?? (() => new Date());

  return {
    record(input) {
      const inputTokens = safeToken(input.inputTokens);
      const outputTokens = safeToken(input.outputTokens);
      const cachedTokens = safeToken(input.cachedTokens);
      const priced = priceEntryCost(
        input.provider,
        input.model,
        inputTokens,
        outputTokens,
        cachedTokens,
      );
      const entry: CostLedgerEntry = {
        runId: input.runId,
        sessionId: input.sessionId,
        provider: input.provider,
        model: input.model,
        inputTokens,
        outputTokens,
        cachedTokens,
        costUsd: priced.costUsd,
        costStatus: priced.costStatus,
        ts: now().toISOString(),
      };
      records.push(entry);
      if (options.path) {
        try {
          mkdirSync(dirname(options.path), { recursive: true });
          appendFileSync(options.path, JSON.stringify(entry) + "\n", "utf8");
        } catch {
          // Ledger persistence is best-effort; never break the run.
        }
      }
      return entry;
    },
    entries() {
      return [...records];
    },
  };
}

export function readCostLedger(path: string): CostLedgerEntry[] {
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const out: CostLedgerEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as CostLedgerEntry;
      if (
        parsed &&
        typeof parsed.model === "string" &&
        typeof parsed.sessionId === "string"
      ) {
        out.push(parsed);
      }
    } catch {
      // Skip malformed lines.
    }
  }
  return out;
}

export interface ModelSummary {
  provider: string;
  model: string;
  entries: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
  unknownCostEntries: number;
}

export interface SessionSummary {
  sessionId: string;
  runs: string[];
  entries: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
  unknownCostEntries: number;
}

export interface LedgerSummary {
  entries: number;
  runs: number;
  sessions: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
  unknownCostEntries: number;
  costComplete: boolean;
  byModel: ModelSummary[];
  bySession: SessionSummary[];
}

const toMicroUsd = (costUsd: number): number => Math.round(costUsd * 1_000_000);

export function summarizeLedger(entries: readonly CostLedgerEntry[]): LedgerSummary {
  const runs = new Set<string>();
  const sessions = new Set<string>();
  const byModel = new Map<string, ModelSummary & { costMicroUsd: number }>();
  const bySession = new Map<
    string,
    SessionSummary & { runSet: Set<string>; costMicroUsd: number }
  >();
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let costMicroUsd = 0;
  let unknownCostEntries = 0;

  for (const entry of entries) {
    runs.add(entry.runId);
    sessions.add(entry.sessionId);
    inputTokens += entry.inputTokens;
    outputTokens += entry.outputTokens;
    cachedTokens += entry.cachedTokens;
    const known = typeof entry.costUsd === "number" && Number.isFinite(entry.costUsd);
    const micro = known ? toMicroUsd(entry.costUsd as number) : 0;
    if (known) costMicroUsd += micro;
    else unknownCostEntries += 1;

    const modelKey = `${entry.provider}\u0000${entry.model}`;
    const m =
      byModel.get(modelKey) ??
      ({
        provider: entry.provider,
        model: entry.model,
        entries: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        costUsd: 0,
        costMicroUsd: 0,
        unknownCostEntries: 0,
      } satisfies ModelSummary & { costMicroUsd: number });
    m.entries += 1;
    m.inputTokens += entry.inputTokens;
    m.outputTokens += entry.outputTokens;
    m.cachedTokens += entry.cachedTokens;
    if (known) m.costMicroUsd += micro;
    else m.unknownCostEntries += 1;
    byModel.set(modelKey, m);

    const s =
      bySession.get(entry.sessionId) ??
      ({
        sessionId: entry.sessionId,
        runs: [],
        runSet: new Set<string>(),
        entries: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        costUsd: 0,
        costMicroUsd: 0,
        unknownCostEntries: 0,
      } satisfies SessionSummary & { runSet: Set<string>; costMicroUsd: number });
    s.runSet.add(entry.runId);
    s.entries += 1;
    s.inputTokens += entry.inputTokens;
    s.outputTokens += entry.outputTokens;
    s.cachedTokens += entry.cachedTokens;
    if (known) s.costMicroUsd += micro;
    else s.unknownCostEntries += 1;
    bySession.set(entry.sessionId, s);
  }

  return {
    entries: entries.length,
    runs: runs.size,
    sessions: sessions.size,
    inputTokens,
    outputTokens,
    cachedTokens,
    costUsd: costMicroUsd / 1_000_000,
    unknownCostEntries,
    costComplete: unknownCostEntries === 0,
    byModel: [...byModel.values()]
      .map(({ costMicroUsd: micro, ...rest }) => ({
        ...rest,
        costUsd: micro / 1_000_000,
      }))
      .sort(
        (a, b) =>
          b.costUsd - a.costUsd ||
          a.provider.localeCompare(b.provider) ||
          a.model.localeCompare(b.model),
      ),
    bySession: [...bySession.values()]
      .map(({ runSet, costMicroUsd: micro, ...rest }) => ({
        ...rest,
        runs: [...runSet].sort(),
        costUsd: micro / 1_000_000,
      }))
      .sort((a, b) => a.sessionId.localeCompare(b.sessionId)),
  };
}

export interface LedgerExpectedTotals {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
  unknownCostEntries?: number;
}

export interface LedgerReconciliation {
  ok: boolean;
  actual: {
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    costUsd: number;
    unknownCostEntries: number;
  };
  expected: LedgerExpectedTotals;
  deltas: {
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    costUsd: number;
    unknownCostEntries: number;
  };
}

/** Reconcile ledger totals against fixture totals. Default tolerance is 0. */
export function reconcileLedger(
  entries: readonly CostLedgerEntry[],
  expected: LedgerExpectedTotals,
  tolerance = 0,
): LedgerReconciliation {
  const summary = summarizeLedger(entries);
  const actual = {
    inputTokens: summary.inputTokens,
    outputTokens: summary.outputTokens,
    cachedTokens: summary.cachedTokens,
    costUsd: summary.costUsd,
    unknownCostEntries: summary.unknownCostEntries,
  };
  const deltas = {
    inputTokens: actual.inputTokens - expected.inputTokens,
    outputTokens: actual.outputTokens - expected.outputTokens,
    cachedTokens: actual.cachedTokens - expected.cachedTokens,
    costUsd: actual.costUsd - expected.costUsd,
    unknownCostEntries:
      actual.unknownCostEntries - (expected.unknownCostEntries ?? 0),
  };
  const ok =
    Math.abs(deltas.inputTokens) <= tolerance &&
    Math.abs(deltas.outputTokens) <= tolerance &&
    Math.abs(deltas.cachedTokens) <= tolerance &&
    Math.abs(deltas.costUsd) <= tolerance &&
    Math.abs(deltas.unknownCostEntries) <= tolerance;
  return { ok, actual, expected, deltas };
}

/** Export a summary as JSON or CSV. */
export function exportLedgerSummary(
  entries: readonly CostLedgerEntry[],
  format: "json" | "csv" = "json",
): string {
  const summary = summarizeLedger(entries);
  if (format === "json") {
    return JSON.stringify(summary, null, 2) + "\n";
  }
  const header = [
    "provider",
    "model",
    "entries",
    "input_tokens",
    "output_tokens",
    "cached_tokens",
    "cost_usd",
    "unknown_cost_entries",
  ];
  const rows = summary.byModel.map((m) =>
    [
      m.provider,
      m.model,
      m.entries,
      m.inputTokens,
      m.outputTokens,
      m.cachedTokens,
      m.costUsd,
      m.unknownCostEntries,
    ].join(","),
  );
  const total = [
    "TOTAL",
    "",
    summary.entries,
    summary.inputTokens,
    summary.outputTokens,
    summary.cachedTokens,
    summary.costUsd,
    summary.unknownCostEntries,
  ].join(",");
  return [header.join(","), ...rows, total].join("\n") + "\n";
}
