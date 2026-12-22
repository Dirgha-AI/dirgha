/**
 * Usage + cost accounting shared by `/cost`, `/usage`, `dirgha cost` and
 * session export.
 *
 * Money is accumulated as integer pico-USD (1e-12 USD) so a long session's
 * per-turn costs add up exactly: fixture totals match the provider's
 * numbers ±0 instead of drifting through repeated floating-point rounding.
 * There is exactly one conversion to a JS number, at the display boundary.
 *
 * The price table is injectable: callers (and tests) can supply their own
 * `PriceTable` instead of the catalogue in `intelligence/prices.ts`.
 */

import type { SessionEntry } from '../context/session.js';
import { findPrice } from '../intelligence/prices.js';
import { routeModel } from '../providers/dispatch.js';

export interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
}

/** The subset of a price point the accounting needs. */
export interface PriceEntry {
  inputPerM: number;
  outputPerM: number;
  cachedInputPerM?: number;
}

/** Injectable model → price lookup. */
export interface PriceTable {
  find(provider: string | undefined, model: string): PriceEntry | undefined;
}

/** Build a `PriceTable` from explicit rows (tests, custom catalogues). */
export function createPriceTable(
  rows: ReadonlyArray<PriceEntry & { provider?: string; model: string }>,
): PriceTable {
  const index = new Map<string, PriceEntry>();
  for (const row of rows) {
    index.set(`${row.provider ?? ''}\u0000${row.model}`, row);
  }
  return {
    find(provider, model) {
      return (
        index.get(`${provider ?? ''}\u0000${model}`) ??
        // Fall back to a provider-less row so callers that only know the
        // model id still get a price.
        index.get(`\u0000${model}`)
      );
    },
  };
}

/**
 * Default table backed by the shipped catalogue. When the caller does not
 * know the provider, try to route the model id first, then fall back to
 * the first catalogue entry for that model.
 */
export const defaultPriceTable: PriceTable = {
  find(provider, model) {
    if (provider) return findPrice(provider, model);
    const routed = providerFor(model);
    if (routed) {
      const hit = findPrice(routed, model);
      if (hit) return hit;
    }
    return undefined;
  },
};

/** Resolve a model id to a provider id, or undefined when unroutable. */
export function providerFor(model: string): string | undefined {
  if (!model) return undefined;
  try {
    return routeModel(model);
  } catch {
    return undefined;
  }
}

const PICO_PER_USD = 1_000_000_000_000n;

/** Tokens are whole, non-negative, finite integers. */
export function normalizeTokens(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value);
}

export function normalizeUsage(usage: Partial<TokenCounts> | undefined): TokenCounts {
  return {
    inputTokens: normalizeTokens(usage?.inputTokens),
    outputTokens: normalizeTokens(usage?.outputTokens),
    cachedTokens: normalizeTokens(usage?.cachedTokens),
  };
}

/**
 * Price per token in pico-USD. `perM` is USD per million tokens, so
 * `perM * 1e6` pico-USD per token. Prices in the catalogue have at most
 * six decimals, so rounding to an integer pico-USD is exact.
 */
function pricePicoPerToken(perM: number | undefined): bigint {
  if (typeof perM !== 'number' || !Number.isFinite(perM) || perM <= 0) return 0n;
  return BigInt(Math.round(perM * 1_000_000));
}

/** Exact cost of one usage record in pico-USD. */
export function costPicoUsd(
  usage: Partial<TokenCounts> | undefined,
  price: PriceEntry | undefined,
): bigint {
  if (!price) return 0n;
  const tokens = normalizeUsage(usage);
  return (
    BigInt(tokens.inputTokens) * pricePicoPerToken(price.inputPerM) +
    BigInt(tokens.outputTokens) * pricePicoPerToken(price.outputPerM) +
    BigInt(tokens.cachedTokens) * pricePicoPerToken(price.cachedInputPerM)
  );
}

export function picoToUsd(pico: bigint): number {
  if (pico === 0n) return 0;
  return Number(pico) / Number(PICO_PER_USD);
}

/** One turn's usage as read from a session log or audit record. */
export interface UsageRecord {
  sessionId: string;
  turn: number;
  ts: string;
  model: string;
  provider?: string;
  usage: TokenCounts;
}

export interface TurnCost extends UsageRecord {
  costPicoUsd: bigint;
  costUsd: number;
}

export interface ModelTotal {
  provider?: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costPicoUsd: bigint;
  costUsd: number;
  turns: number;
}

export interface UsageTotal {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costPicoUsd: bigint;
  costUsd: number;
  turns: number;
}

export interface UsageSummary {
  turns: TurnCost[];
  byModel: ModelTotal[];
  totals: UsageTotal;
}

function emptyTotal(): ModelTotal {
  return {
    model: '',
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    costPicoUsd: 0n,
    costUsd: 0,
    turns: 0,
  };
}

/**
 * Fold usage records into per-turn costs, per-model totals and an overall
 * total. Every sum is integer arithmetic, so the totals are exactly the
 * sum of their parts.
 */
export function summarizeUsage(
  records: readonly UsageRecord[],
  table: PriceTable = defaultPriceTable,
): UsageSummary {
  const turns: TurnCost[] = [];
  const byModel = new Map<string, ModelTotal>();
  const totals = emptyTotal();

  for (const record of records) {
    const usage = normalizeUsage(record.usage);
    const provider = record.provider ?? providerFor(record.model);
    const price = table.find(provider, record.model);
    const turnPico = costPicoUsd(usage, price);
    const turn: TurnCost = {
      ...record,
      provider,
      usage,
      costPicoUsd: turnPico,
      costUsd: picoToUsd(turnPico),
    };
    turns.push(turn);

    const key = `${provider ?? ''}\u0000${record.model}`;
    const slot = byModel.get(key) ?? { ...emptyTotal(), provider, model: record.model };
    slot.inputTokens += usage.inputTokens;
    slot.outputTokens += usage.outputTokens;
    slot.cachedTokens += usage.cachedTokens;
    slot.costPicoUsd += turnPico;
    slot.turns += 1;
    byModel.set(key, slot);

    totals.inputTokens += usage.inputTokens;
    totals.outputTokens += usage.outputTokens;
    totals.cachedTokens += usage.cachedTokens;
    totals.costPicoUsd += turnPico;
    totals.turns += 1;
  }

  for (const slot of byModel.values()) slot.costUsd = picoToUsd(slot.costPicoUsd);
  totals.costUsd = picoToUsd(totals.costPicoUsd);

  const sorted = [...byModel.values()].sort((a, b) => {
    if (a.costPicoUsd === b.costPicoUsd) return a.model.localeCompare(b.model);
    return a.costPicoUsd > b.costPicoUsd ? -1 : 1;
  });

  return { turns, byModel: sorted, totals };
}

/**
 * Extract usage records from already-replayed session entries. `model`
 * follows `model_change` entries so each turn is attributed to the model
 * that was active when it ran.
 */
export function collectUsageFromEntries(
  entries: Iterable<SessionEntry>,
  sessionId: string,
  fallbackModel = 'unknown',
): UsageRecord[] {
  const records: UsageRecord[] = [];
  let model = fallbackModel;
  let turn = 0;
  for (const entry of entries) {
    if (entry.type === 'model_change') {
      model = entry.to;
      continue;
    }
    if (entry.type !== 'usage') continue;
    turn += 1;
    records.push({
      sessionId,
      turn,
      ts: entry.ts,
      model,
      usage: normalizeUsage(entry.usage),
    });
  }
  return records;
}

/**
 * Async variant that replays a live `Session` log.
 *
 * Usage accounting only reads timestamps/model/usage metadata, so it prefers
 * the raw stream when the session offers one: a poisoned message must not
 * print a drop report from `dirgha stats`, and must not change the totals.
 * Callers with a gated-only session still work unchanged.
 */
export async function collectUsageFromSession(
  session: {
    id: string;
    replay(): AsyncIterable<SessionEntry>;
    replayTrusted?(): AsyncIterable<SessionEntry>;
  },
  fallbackModel = 'unknown',
): Promise<UsageRecord[]> {
  const entries: SessionEntry[] = [];
  const stream = session.replayTrusted ? session.replayTrusted() : session.replay();
  for await (const entry of stream) entries.push(entry);
  return collectUsageFromEntries(entries, session.id, fallbackModel);
}

function isUsageRecord(value: unknown): value is UsageRecord {
  if (!value || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.sessionId === 'string' &&
    typeof rec.turn === 'number' &&
    typeof rec.ts === 'string' &&
    typeof rec.model === 'string' &&
    !!rec.usage &&
    typeof rec.usage === 'object'
  );
}

/** Serialize usage records as JSONL (one record per line). */
export function usageToJsonl(records: readonly UsageRecord[]): string {
  if (records.length === 0) return '';
  return records.map((record) => JSON.stringify(record)).join('\n') + '\n';
}

/** Parse a JSONL usage log; malformed lines are skipped. */
export function parseUsageJsonl(text: string): UsageRecord[] {
  const out: UsageRecord[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!isUsageRecord(parsed)) continue;
      out.push({
        sessionId: parsed.sessionId,
        turn: parsed.turn,
        ts: parsed.ts,
        model: parsed.model,
        ...(parsed.provider === undefined ? {} : { provider: parsed.provider }),
        usage: normalizeUsage(parsed.usage),
      });
    } catch {
      /* skip malformed line */
    }
  }
  return out;
}

export function formatTokens(n: number): string {
  if (!Number.isFinite(n)) return '0';
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (Math.abs(n) >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function formatUsd(n: number): string {
  if (!Number.isFinite(n) || n === 0) return '$0.0000';
  if (Math.abs(n) < 0.0001) return `$${n.toExponential(2)}`;
  return `$${n.toFixed(4)}`;
}

/** Human-readable per-session cost report used by `/cost`. */
export function renderCostReport(summary: UsageSummary, label = 'this session'): string {
  const t = summary.totals;
  const lines = [
    `Cost report — ${label}`,
    `  turns  : ${t.turns}`,
    `  tokens : in=${formatTokens(t.inputTokens)} out=${formatTokens(t.outputTokens)} cached=${formatTokens(t.cachedTokens)}`,
    `  cost   : ${formatUsd(t.costUsd)}`,
  ];
  if (summary.turns.length > 0) {
    lines.push('', '  per turn:');
    for (const turn of summary.turns) {
      lines.push(
        `    #${String(turn.turn).padStart(2)} ${turn.model} in=${turn.usage.inputTokens} out=${turn.usage.outputTokens} cached=${turn.usage.cachedTokens} ${formatUsd(turn.costUsd)}`,
      );
    }
  }
  if (summary.byModel.length > 1) {
    lines.push('', '  per model:');
    for (const m of summary.byModel) {
      lines.push(
        `    ${m.model} turns=${m.turns} in=${m.inputTokens} out=${m.outputTokens} cached=${m.cachedTokens} ${formatUsd(m.costUsd)}`,
      );
    }
  }
  return lines.join('\n');
}

/** Aggregate report across several sessions, used by `/usage`. */
export function renderUsageReport(
  sessions: ReadonlyArray<{ sessionId: string; summary: UsageSummary }>,
): string {
  if (sessions.length === 0) return 'No usage recorded in any saved session.';
  const combined = summarizeUsage(
    sessions.flatMap((s) => s.summary.turns.map(({ costPicoUsd: _p, costUsd: _u, ...record }) => record)),
  );
  const lines = [
    `Usage across ${sessions.length} session${sessions.length === 1 ? '' : 's'}`,
    `  turns  : ${combined.totals.turns}`,
    `  tokens : in=${formatTokens(combined.totals.inputTokens)} out=${formatTokens(combined.totals.outputTokens)} cached=${formatTokens(combined.totals.cachedTokens)}`,
    `  cost   : ${formatUsd(combined.totals.costUsd)}`,
    '',
    '  per session:',
  ];
  for (const { sessionId, summary } of sessions) {
    lines.push(
      `    ${sessionId.slice(0, 12).padEnd(12)} turns=${String(summary.totals.turns).padStart(3)} in=${formatTokens(summary.totals.inputTokens).padStart(7)} out=${formatTokens(summary.totals.outputTokens).padStart(7)} ${formatUsd(summary.totals.costUsd)}`,
    );
  }
  return lines.join('\n');
}
