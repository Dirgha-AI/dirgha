/**
 * Per-step cost ledger.
 *
 * One JSONL record per model call: model, provider, token usage, estimated
 * cost (null when the price catalogue has no entry — never a silent $0 for an
 * unknown model), pricing status, role, and the owning session/thread/avatar/
 * run ids. Summaries reconcile totals by summing the stored records so CLI and
 * tests share one source of truth.
 */

import { appendFile, mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { findPrice } from "./prices.js";

export type PricingStatus = "known" | "free" | "estimated" | "unknown";

export interface StepCostRecord {
  ts: string;
  sessionId: string | null;
  threadId: string | null;
  avatarId: string | null;
  runId: string | null;
  step: number | null;
  role: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /** Estimated USD spend, 0 for known-free models, null when pricing is unknown. */
  costUsd: number | null;
  pricing: PricingStatus;
}

export interface StepCostInput {
  ts?: string;
  sessionId?: string | null;
  threadId?: string | null;
  avatarId?: string | null;
  runId?: string | null;
  step?: number | null;
  role?: string | null;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  /** Pre-computed cost override (e.g. legacy costCalculator). */
  costUsd?: number | null;
  pricing?: PricingStatus;
}

export interface StepCostSummary {
  steps: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /** Sum of priced records; records with null cost are excluded. */
  costUsd: number;
  pricedSteps: number;
  unknownCostSteps: number;
  byModel: Record<
    string,
    {
      steps: number;
      inputTokens: number;
      outputTokens: number;
      cachedTokens: number;
      costUsd: number;
      unknownCostSteps: number;
    }
  >;
  byRole: Record<
    string,
    {
      steps: number;
      inputTokens: number;
      outputTokens: number;
      cachedTokens: number;
      costUsd: number;
      unknownCostSteps: number;
    }
  >;
  byProvider: Record<
    string,
    {
      steps: number;
      inputTokens: number;
      outputTokens: number;
      cachedTokens: number;
      costUsd: number;
      unknownCostSteps: number;
    }
  >;
}

export interface StepCostFilter {
  sessionId?: string;
  threadId?: string;
  avatarId?: string;
  runId?: string;
  since?: string;
}

function safeInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : 0;
}

/** Price a step from the catalogue. Unknown models return costUsd=null. */
export function estimateStepCost(
  provider: string,
  model: string,
  tokens: { inputTokens: number; outputTokens: number; cachedTokens?: number },
): { costUsd: number | null; pricing: PricingStatus } {
  const price = findPrice(provider, model);
  if (!price) {
    return { costUsd: null, pricing: "unknown" };
  }
  const input = safeInt(tokens.inputTokens);
  const output = safeInt(tokens.outputTokens);
  const cached = safeInt(tokens.cachedTokens ?? 0);
  const cost =
    (input / 1_000_000) * price.inputPerM +
    (output / 1_000_000) * price.outputPerM +
    (cached / 1_000_000) * (price.cachedInputPerM ?? 0);
  const isFree =
    price.inputPerM === 0 &&
    price.outputPerM === 0 &&
    (price.cachedInputPerM ?? 0) === 0;
  const pricing: PricingStatus = isFree
    ? "free"
    : price.estimated
      ? "estimated"
      : "known";
  return { costUsd: Number.isFinite(cost) ? cost : null, pricing };
}

export function normalizeStepCost(input: StepCostInput): StepCostRecord {
  const inputTokens = safeInt(input.inputTokens);
  const outputTokens = safeInt(input.outputTokens);
  const cachedTokens = safeInt(input.cachedTokens ?? 0);
  const estimated = estimateStepCost(input.provider, input.model, {
    inputTokens,
    outputTokens,
    cachedTokens,
  });
  const pricing = input.pricing ?? estimated.pricing;
  let costUsd: number | null;
  if (input.costUsd !== undefined) {
    costUsd =
      input.costUsd === null || !Number.isFinite(input.costUsd) || input.costUsd < 0
        ? null
        : input.costUsd;
  } else {
    costUsd = estimated.costUsd;
  }
  return {
    ts: input.ts ?? new Date().toISOString(),
    sessionId: input.sessionId ?? null,
    threadId: input.threadId ?? null,
    avatarId: input.avatarId ?? null,
    runId: input.runId ?? null,
    step: typeof input.step === "number" && Number.isFinite(input.step) ? input.step : null,
    role: input.role ?? "writer",
    provider: input.provider,
    model: input.model,
    inputTokens,
    outputTokens,
    cachedTokens,
    costUsd,
    pricing,
  };
}

export function defaultStepCostLedgerPath(): string {
  return join(homedir(), ".dirgha", "cost-ledger.jsonl");
}

export async function appendStepCost(
  input: StepCostInput,
  path: string = defaultStepCostLedgerPath(),
): Promise<StepCostRecord> {
  const record = normalizeStepCost(input);
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(record)}\n`, "utf8");
  return record;
}

export async function readStepCosts(
  path: string = defaultStepCostLedgerPath(),
): Promise<StepCostRecord[]> {
  const text = await readFile(path, "utf8").catch(() => "");
  const out: StepCostRecord[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const raw = JSON.parse(line) as Partial<StepCostRecord>;
      if (typeof raw.model !== "string" || typeof raw.provider !== "string") continue;
      out.push(normalizeStepCost({
        ts: typeof raw.ts === "string" ? raw.ts : undefined,
        sessionId: raw.sessionId ?? null,
        threadId: raw.threadId ?? null,
        avatarId: raw.avatarId ?? null,
        runId: raw.runId ?? null,
        step: raw.step ?? null,
        role: raw.role ?? null,
        provider: raw.provider,
        model: raw.model,
        inputTokens: raw.inputTokens ?? 0,
        outputTokens: raw.outputTokens ?? 0,
        cachedTokens: raw.cachedTokens ?? 0,
        costUsd: raw.costUsd === null ? null : raw.costUsd,
        pricing: raw.pricing,
      }));
    } catch {
      /* skip malformed ledger lines */
    }
  }
  return out;
}

function matchesFilter(record: StepCostRecord, filter?: StepCostFilter): boolean {
  if (!filter) return true;
  if (filter.sessionId && record.sessionId !== filter.sessionId) return false;
  if (filter.threadId && record.threadId !== filter.threadId) return false;
  if (filter.avatarId && record.avatarId !== filter.avatarId) return false;
  if (filter.runId && record.runId !== filter.runId) return false;
  if (filter.since && record.ts < filter.since) return false;
  return true;
}

type Bucket = StepCostSummary["byModel"][string];

function emptyBucket(): Bucket {
  return {
    steps: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    costUsd: 0,
    unknownCostSteps: 0,
  };
}

function addToBucket(bucket: Bucket, record: StepCostRecord): void {
  bucket.steps += 1;
  bucket.inputTokens += record.inputTokens;
  bucket.outputTokens += record.outputTokens;
  bucket.cachedTokens += record.cachedTokens;
  if (record.costUsd === null) {
    bucket.unknownCostSteps += 1;
  } else {
    bucket.costUsd += record.costUsd;
  }
}

export function summarizeStepCosts(
  records: readonly StepCostRecord[],
  filter?: StepCostFilter,
): StepCostSummary {
  const summary: StepCostSummary = {
    steps: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    costUsd: 0,
    pricedSteps: 0,
    unknownCostSteps: 0,
    byModel: {},
    byRole: {},
    byProvider: {},
  };
  for (const record of records) {
    if (!matchesFilter(record, filter)) continue;
    summary.steps += 1;
    summary.inputTokens += record.inputTokens;
    summary.outputTokens += record.outputTokens;
    summary.cachedTokens += record.cachedTokens;
    if (record.costUsd === null) {
      summary.unknownCostSteps += 1;
    } else {
      summary.costUsd += record.costUsd;
      summary.pricedSteps += 1;
    }
    const byModel = summary.byModel[record.model] ?? emptyBucket();
    addToBucket(byModel, record);
    summary.byModel[record.model] = byModel;
    const byRole = summary.byRole[record.role] ?? emptyBucket();
    addToBucket(byRole, record);
    summary.byRole[record.role] = byRole;
    const byProvider = summary.byProvider[record.provider] ?? emptyBucket();
    addToBucket(byProvider, record);
    summary.byProvider[record.provider] = byProvider;
  }
  return summary;
}

/** Convenience API for callers that want an instance bound to a path. */
export function createStepCostLedger(path: string = defaultStepCostLedgerPath()) {
  return {
    path,
    record(input: StepCostInput): Promise<StepCostRecord> {
      return appendStepCost(input, path);
    },
    read(): Promise<StepCostRecord[]> {
      return readStepCosts(path);
    },
    async summary(filter?: StepCostFilter): Promise<StepCostSummary> {
      return summarizeStepCosts(await readStepCosts(path), filter);
    },
  };
}
