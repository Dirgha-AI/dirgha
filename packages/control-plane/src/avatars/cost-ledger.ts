/**
 * Per-step Avatar/run cost ledger (AV3).
 *
 * Each model call made by a runner executor is stored with its avatar/run ids,
 * role, provider, model, token usage, and honest pricing status. Unknown
 * pricing is stored with `cost_usd = NULL` and `pricing = 'unknown'` — never a
 * silent zero. Summaries reconcile by summing the stored rows.
 */

import type { Repository } from "../db/repository.ts";
import { newId } from "../lib/crypto.ts";

export const COST_PRICING_STATUSES = ["known", "free", "estimated", "unknown"] as const;
export type CostPricingStatus = (typeof COST_PRICING_STATUSES)[number];

export const COST_LEDGER_ROLES = ["planner", "writer", "reviewer"] as const;
export type CostLedgerRole = (typeof COST_LEDGER_ROLES)[number];

export interface CostStepInput {
  avatarId: string | null;
  runId: string | null;
  sessionId: string | null;
  role: CostLedgerRole;
  model: string;
  provider: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number | null;
  pricing: CostPricingStatus;
}

export interface CostLedgerRow {
  id: string;
  workspaceId: string;
  avatarId: string | null;
  runId: string | null;
  sessionId: string | null;
  role: CostLedgerRole;
  model: string;
  provider: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number | null;
  pricing: CostPricingStatus;
  createdAt: string;
}

export interface CostBucket {
  steps: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
  unknownCostSteps: number;
}

export interface CostLedgerSummary {
  steps: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
  pricedSteps: number;
  unknownCostSteps: number;
  byModel: Record<string, CostBucket>;
  byRole: Record<string, CostBucket>;
  byProvider: Record<string, CostBucket>;
}

type Row = Record<string, unknown>;

function str(value: unknown): string {
  return typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
}

function nullableStr(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : Number(value ?? 0) || 0;
}

function nullableNum(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

export function toCostLedgerRow(row: Row): CostLedgerRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    avatarId: nullableStr(row.avatar_id),
    runId: nullableStr(row.run_id),
    sessionId: nullableStr(row.session_id),
    role: str(row.role) as CostLedgerRole,
    model: str(row.model),
    provider: str(row.provider),
    inputTokens: num(row.input_tokens),
    outputTokens: num(row.output_tokens),
    cachedTokens: num(row.cached_tokens),
    costUsd: nullableNum(row.cost_usd),
    pricing: str(row.pricing) as CostPricingStatus,
    createdAt: str(row.created_at),
  };
}

export function costLedgerDto(row: CostLedgerRow): Record<string, unknown> {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    avatarId: row.avatarId,
    runId: row.runId,
    sessionId: row.sessionId,
    role: row.role,
    model: row.model,
    provider: row.provider,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cachedTokens: row.cachedTokens,
    costUsd: row.costUsd,
    pricing: row.pricing,
    createdAt: row.createdAt,
  };
}

export function insertCostLedgerStep(
  repo: Repository,
  workspaceId: string,
  input: CostStepInput,
  nowIso: string,
): CostLedgerRow {
  const id = newId("acost");
  repo.db
    .prepare(
      `INSERT INTO avatar_cost_ledger
         (id, workspace_id, avatar_id, run_id, session_id, role, model, provider,
          input_tokens, output_tokens, cached_tokens, cost_usd, pricing, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      workspaceId,
      input.avatarId,
      input.runId,
      input.sessionId,
      input.role,
      input.model,
      input.provider,
      input.inputTokens,
      input.outputTokens,
      input.cachedTokens,
      input.costUsd,
      input.pricing,
      nowIso,
    );
  const row = repo.db
    .prepare("SELECT * FROM avatar_cost_ledger WHERE id = ? AND workspace_id = ?")
    .get(id, workspaceId) as Row | undefined;
  return toCostLedgerRow(row ?? {});
}

export interface CostLedgerFilter {
  avatarId?: string;
  runId?: string;
  sessionId?: string;
  since?: string;
}

export function listCostLedgerRows(
  repo: Repository,
  workspaceId: string,
  filter: CostLedgerFilter = {},
): CostLedgerRow[] {
  const clauses = ["workspace_id = ?"];
  const params: Array<string> = [workspaceId];
  if (filter.avatarId) {
    clauses.push("avatar_id = ?");
    params.push(filter.avatarId);
  }
  if (filter.runId) {
    clauses.push("run_id = ?");
    params.push(filter.runId);
  }
  if (filter.sessionId) {
    clauses.push("session_id = ?");
    params.push(filter.sessionId);
  }
  if (filter.since) {
    clauses.push("created_at >= ?");
    params.push(filter.since);
  }
  const rows = repo.db
    .prepare(
      `SELECT * FROM avatar_cost_ledger
        WHERE ${clauses.join(" AND ")}
        ORDER BY created_at ASC, rowid ASC
        LIMIT 5000`,
    )
    .all(...params) as Row[];
  return rows.map(toCostLedgerRow);
}

function emptyBucket(): CostBucket {
  return {
    steps: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    costUsd: 0,
    unknownCostSteps: 0,
  };
}

function addToBucket(bucket: CostBucket, row: CostLedgerRow): void {
  bucket.steps += 1;
  bucket.inputTokens += row.inputTokens;
  bucket.outputTokens += row.outputTokens;
  bucket.cachedTokens += row.cachedTokens;
  if (row.costUsd === null) {
    bucket.unknownCostSteps += 1;
  } else {
    bucket.costUsd += row.costUsd;
  }
}

export function summarizeCostLedgerRows(rows: readonly CostLedgerRow[]): CostLedgerSummary {
  const summary: CostLedgerSummary = {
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
  for (const row of rows) {
    summary.steps += 1;
    summary.inputTokens += row.inputTokens;
    summary.outputTokens += row.outputTokens;
    summary.cachedTokens += row.cachedTokens;
    if (row.costUsd === null) {
      summary.unknownCostSteps += 1;
    } else {
      summary.costUsd += row.costUsd;
      summary.pricedSteps += 1;
    }
    for (const [mapKey, key] of [
      ["byModel", row.model],
      ["byRole", row.role],
      ["byProvider", row.provider],
    ] as const) {
      const map = summary[mapKey] as Record<string, CostBucket>;
      const bucket = map[key] ?? emptyBucket();
      addToBucket(bucket, row);
      map[key] = bucket;
    }
  }
  return summary;
}

export function summarizeCostLedger(
  repo: Repository,
  workspaceId: string,
  filter: CostLedgerFilter = {},
): CostLedgerSummary {
  return summarizeCostLedgerRows(listCostLedgerRows(repo, workspaceId, filter));
}
