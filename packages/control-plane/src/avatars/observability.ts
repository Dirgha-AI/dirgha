/**
 * Swarm observability & spend aggregation (AV16).
 *
 * Pure-ish read model built from existing workspace records:
 *   - `avatars` (direct metered spend and avatar budgets)
 *   - `avatar_teams` / `avatar_team_members` (team attribution)
 *   - `avatar_relays` + `avatar_relay_legs` (per-swarm budget, per-step cost)
 *   - `automation_runs` / `automation_run_events` (step latency and audit)
 *   - `avatar_relay_events` (stop conditions and audit)
 *
 * The cost ledger is derived, never stored twice: each relay leg is charged
 * `avatar_relays.leg_budget_cents` at enqueue time, so the sum of leg entries
 * must equal `avatar_relays.spent_cents`; each avatar's direct usage entry is
 * its `spent_cents`. Workspace totals are the sum of both sources and the
 * reconciliation block exposes the exact difference (zero on a healthy
 * workspace).
 *
 * Every exported or snapshotted string passes through redaction: credential
 * shapes are replaced with `[REDACTED]` and sensitive object keys are dropped.
 * Evaluator commands/arguments, artifact bodies, goal prompts and instructions
 * are never selected into the read model in the first place.
 */

import type { Repository } from "../db/repository.ts";
import { escapeCsvCell } from "../traces/chargeback.ts";
import { listAvatars } from "./store.ts";
import {
  listRelayEvents,
  listRelayLegs,
  listRelays,
  type RelayEventRow,
  type RelayLegRow,
  type RelayRow,
  type RelayStatus,
} from "./relay-store.ts";
import { listTeamMembers, listTeams } from "./team-store.ts";

export const SWARM_OBSERVABILITY_SCHEMA_VERSION = 1;
export const SWARM_SLA_P95_MS = 300_000;
export const MAX_SNAPSHOT_STEPS = 1_000;
export const MAX_EXPORT_EVENTS = 2_000;

export type StopReason = "budget" | "target_hit" | "max_legs" | "cancelled" | "failed";

export interface BudgetStatus {
  capCents: number;
  usedCents: number;
  /** Null when uncapped; clamped at zero when the cap is reached. */
  remainingCents: number | null;
  uncapped: boolean;
  /** True when a positive cap is reached or surpassed (further spend is refused). */
  exceeded: boolean;
  /** Used / cap for capped budgets; null when uncapped. */
  utilization: number | null;
}

export interface AggregateBudgetStatus extends BudgetStatus {
  components: number;
  cappedComponents: number;
  uncappedComponents: number;
}

export interface LatencySummary {
  samples: number;
  avgMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  maxMs: number | null;
}

export type SlaStatus = "within" | "breach" | "insufficient_data";

export interface SlaSummary {
  targetP95Ms: number;
  p95Ms: number | null;
  samples: number;
  status: SlaStatus;
}

export interface StopReasonCounts {
  active: number;
  budget: number;
  target_hit: number;
  max_legs: number;
  cancelled: number;
  failed: number;
  total: number;
}

export type CostLedgerKind = "relay_step" | "avatar_usage";

export interface CostLedgerEntry {
  id: string;
  kind: CostLedgerKind;
  workspaceId: string;
  scope: "swarm" | "avatar";
  swarmId: string | null;
  swarmName: string | null;
  avatarId: string | null;
  avatarName: string | null;
  teamIds: string[];
  stepId: string | null;
  stepNumber: number | null;
  runId: string | null;
  status: string;
  verdict: string | null;
  runStatus: string | null;
  attempt: number | null;
  costCents: number;
  latencyMs: number | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface SwarmSummary {
  id: string;
  workspaceId: string;
  name: string;
  avatarId: string | null;
  avatarName: string | null;
  teamIds: string[];
  status: RelayStatus;
  stopReason: StopReason | null;
  direction: string;
  targetScore: number | null;
  bestScore: number | null;
  budget: BudgetStatus;
  costCents: number;
  spentCents: number;
  legsUsed: number;
  maxLegs: number;
  stepStatuses: Record<string, number>;
  latency: LatencySummary;
  sla: SlaSummary;
  usage: { steps: number; runs: number; spendCents: number };
  createdAt: string;
  updatedAt: string;
}

export interface TeamSummary {
  id: string;
  workspaceId: string;
  name: string;
  leadAvatarId: string | null;
  memberAvatarIds: string[];
  swarmIds: string[];
  costCents: number;
  budget: AggregateBudgetStatus;
  stopReasons: StopReasonCounts;
  latency: LatencySummary;
  sla: SlaSummary;
  usage: { avatars: number; swarms: number; steps: number; spendCents: number };
  reconciliation: {
    ledgerCents: number;
    expectedCents: number;
    differenceCents: number;
    balanced: boolean;
  };
}

export interface AvatarSummary {
  id: string;
  workspaceId: string;
  name: string;
  role: string;
  status: string;
  model: string;
  teamIds: string[];
  swarmIds: string[];
  budget: BudgetStatus;
  directSpentCents: number;
  relaySpentCents: number;
  costCents: number;
  latency: LatencySummary;
  sla: SlaSummary;
  usage: {
    directSpentCents: number;
    relaySpentCents: number;
    spendCents: number;
    swarms: number;
    steps: number;
  };
  lastActiveAt: string | null;
}

export interface SwarmAuditEvent {
  id: string;
  source: "relay_event" | "automation_run_event";
  workspaceId: string;
  swarmId: string;
  legId: string | null;
  stepNumber: number | null;
  runId: string | null;
  seq: number;
  kind: string;
  data: unknown;
  createdAt: string;
}

export interface SwarmObservabilitySnapshot {
  schemaVersion: number;
  workspaceId: string;
  generatedAt: string;
  totals: {
    costCents: number;
    directAvatarSpentCents: number;
    relaySpentCents: number;
    ledgerCents: number;
  };
  reconciliation: {
    ledgerCents: number;
    avatarSpentCents: number;
    relaySpentCents: number;
    expectedCents: number;
    differenceCents: number;
    balanced: boolean;
    bySwarm: Array<{
      swarmId: string;
      ledgerCents: number;
      reportedSpentCents: number;
      differenceCents: number;
      balanced: boolean;
    }>;
    byAvatar: Array<{
      avatarId: string;
      ledgerCents: number;
      expectedCents: number;
      differenceCents: number;
      balanced: boolean;
    }>;
  };
  budgets: AggregateBudgetStatus;
  stopReasons: StopReasonCounts;
  latency: LatencySummary;
  sla: SlaSummary;
  usage: {
    avatars: number;
    teams: number;
    swarms: number;
    steps: number;
    runs: number;
    spendCents: number;
  };
  swarms: SwarmSummary[];
  teams: TeamSummary[];
  avatars: AvatarSummary[];
  steps: CostLedgerEntry[];
  stepsTruncated: boolean;
}

export interface SwarmObservabilityExport {
  schemaVersion: number;
  workspaceId: string;
  generatedAt: string;
  snapshot: SwarmObservabilitySnapshot;
  ledger: CostLedgerEntry[];
  audit: {
    events: SwarmAuditEvent[];
    eventCount: number;
    truncated: boolean;
  };
  redaction: {
    applied: boolean;
  };
}

type Row = Record<string, unknown>;

function str(value: unknown): string {
  return typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
}

function nullableStr(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function num(value: unknown): number {
  return typeof value === "number" ? value : Number(value ?? 0);
}

function nullableNum(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string" || value.length === 0) return {};
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return {};
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ── budget + latency math ──────────────────────────────────────────────────

function safeNonNegativeInt(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

export function budgetStatus(capCents: number, usedCents: number): BudgetStatus {
  const cap = safeNonNegativeInt(capCents);
  const used = safeNonNegativeInt(usedCents);
  const capped = cap > 0;
  return {
    capCents: cap,
    usedCents: used,
    remainingCents: capped ? Math.max(cap - used, 0) : null,
    uncapped: !capped,
    exceeded: capped && used >= cap,
    utilization: capped ? used / cap : null,
  };
}

export function aggregateBudgets(statuses: readonly BudgetStatus[]): AggregateBudgetStatus {
  const capped = statuses.filter((status) => !status.uncapped);
  const capCents = capped.reduce((sum, status) => sum + status.capCents, 0);
  const usedCents = statuses.reduce((sum, status) => sum + status.usedCents, 0);
  const remainingCents =
    capped.length === 0
      ? null
      : capped.reduce((sum, status) => sum + (status.remainingCents ?? 0), 0);
  return {
    capCents,
    usedCents,
    remainingCents,
    uncapped: capped.length === 0,
    exceeded: capped.some((status) => status.exceeded),
    utilization: capCents > 0 ? usedCents / capCents : null,
    components: statuses.length,
    cappedComponents: capped.length,
    uncappedComponents: statuses.length - capped.length,
  };
}

export function summarizeLatency(values: readonly number[]): LatencySummary {
  const clean = values.filter((value) => Number.isFinite(value) && value >= 0).sort((a, b) => a - b);
  if (clean.length === 0) {
    return { samples: 0, avgMs: null, p50Ms: null, p95Ms: null, p99Ms: null, maxMs: null };
  }
  const quantile = (q: number): number => {
    const rank = Math.min(clean.length, Math.max(1, Math.ceil(q * clean.length)));
    return clean[rank - 1] as number;
  };
  const sum = clean.reduce((acc, value) => acc + value, 0);
  return {
    samples: clean.length,
    avgMs: sum / clean.length,
    p50Ms: quantile(0.5),
    p95Ms: quantile(0.95),
    p99Ms: quantile(0.99),
    maxMs: clean[clean.length - 1] as number,
  };
}

export function summarizeSla(
  latency: LatencySummary,
  targetP95Ms: number = SWARM_SLA_P95_MS,
): SlaSummary {
  if (latency.samples === 0 || latency.p95Ms === null) {
    return { targetP95Ms, p95Ms: null, samples: 0, status: "insufficient_data" };
  }
  return {
    targetP95Ms,
    p95Ms: latency.p95Ms,
    samples: latency.samples,
    status: latency.p95Ms <= targetP95Ms ? "within" : "breach",
  };
}

export function stopReasonForRelay(
  status: RelayStatus,
  events: ReadonlyArray<Pick<RelayEventRow, "kind" | "data">> = [],
): StopReason | null {
  if (status === "active") return null;
  if (status === "target_hit") return "target_hit";
  if (status === "parked") return "budget";
  if (status === "cancelled") return "cancelled";
  if (status === "failed") return "failed";
  if (status === "completed") {
    const completed = [...events].reverse().find((event) => event.kind === "relay_loop_completed");
    if (completed && isRecord(completed.data) && completed.data.reason === "target_hit") {
      return "target_hit";
    }
    return "max_legs";
  }
  return null;
}

export function countStopReasons(relays: ReadonlyArray<{ status: RelayStatus; stopReason: StopReason | null }>): StopReasonCounts {
  const counts: StopReasonCounts = {
    active: 0,
    budget: 0,
    target_hit: 0,
    max_legs: 0,
    cancelled: 0,
    failed: 0,
    total: relays.length,
  };
  for (const relay of relays) {
    if (relay.stopReason === null) counts.active += 1;
    else counts[relay.stopReason] += 1;
  }
  return counts;
}

// ── redaction ──────────────────────────────────────────────────────────────

const SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  { pattern: /\bdrg_[A-Za-z0-9_-]{6,}\b/g, replacement: "[REDACTED]" },
  { pattern: /\bsk-[A-Za-z0-9_-]{6,}\b/g, replacement: "[REDACTED]" },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{10,}\b/g, replacement: "[REDACTED]" },
  { pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, replacement: "[REDACTED]" },
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, replacement: "Bearer [REDACTED]" },
  {
    pattern: /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi,
    replacement: "$1=[REDACTED]",
  },
];

const SENSITIVE_KEY_PARTS = [
  "token",
  "secret",
  "password",
  "passwd",
  "authorization",
  "cookie",
  "apikey",
  "privatekey",
  "credential",
  "instruction",
];

export function isSensitiveKey(key: string): boolean {
  const normalized = key.replace(/[_-]/g, "").toLowerCase();
  return SENSITIVE_KEY_PARTS.some((part) => normalized.includes(part));
}

export function redactString(value: string): string {
  let redacted = value;
  for (const entry of SECRET_PATTERNS) redacted = redacted.replace(entry.pattern, entry.replacement);
  return redacted;
}

export function redactDeep<T>(value: T): T {
  const walk = (current: unknown, depth: number): unknown => {
    if (depth > 12) return "[TRUNCATED]";
    if (typeof current === "string") return redactString(current);
    if (current === null || typeof current !== "object") return current;
    if (Array.isArray(current)) return current.map((item) => walk(item, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(current as Record<string, unknown>)) {
      if (isSensitiveKey(key)) continue;
      out[key] = walk(item, depth + 1);
    }
    return out;
  };
  return walk(value, 0) as T;
}

// ── data loading ───────────────────────────────────────────────────────────

interface RunInfo {
  id: string;
  status: string;
  attempt: number;
  startedAt: string | null;
  finishedAt: string | null;
}

interface LoadedLeg {
  leg: RelayLegRow;
  relay: RelayRow;
  run: RunInfo | null;
  events: RelayEventRow[];
}

function latencyBetween(start: string | null, end: string | null): number | null {
  if (!start || !end) return null;
  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return null;
  return endMs - startMs;
}

function stepLatencyMs(leg: RelayLegRow, run: RunInfo | null): number | null {
  const runLatency = run ? latencyBetween(run.startedAt, run.finishedAt) : null;
  if (runLatency !== null) return runLatency;
  const legLatency = latencyBetween(leg.createdAt, leg.finishedAt);
  if (legLatency !== null) return legLatency;
  return null;
}

function loadRelayRuns(repo: Repository, workspaceId: string): Map<string, RunInfo> {
  const rows = repo.db
    .prepare(
      `SELECT id, status, attempt, started_at, finished_at
         FROM automation_runs
        WHERE workspace_id = ? AND relay_leg_id IS NOT NULL`,
    )
    .all(workspaceId) as Row[];
  const map = new Map<string, RunInfo>();
  for (const row of rows) {
    map.set(str(row.id), {
      id: str(row.id),
      status: str(row.status),
      attempt: num(row.attempt),
      startedAt: nullableStr(row.started_at),
      finishedAt: nullableStr(row.finished_at),
    });
  }
  return map;
}

function loadRunEvents(
  repo: Repository,
  workspaceId: string,
  legById: Map<string, LoadedLeg>,
): SwarmAuditEvent[] {
  const rows = repo.db
    .prepare(
      `SELECT e.id, e.run_id, e.workspace_id, e.seq, e.kind, e.data_json, e.created_at, r.relay_leg_id
         FROM automation_run_events e
         JOIN automation_runs r ON r.id = e.run_id AND r.workspace_id = e.workspace_id
        WHERE e.workspace_id = ? AND r.relay_leg_id IS NOT NULL
        ORDER BY e.created_at ASC, e.seq ASC, e.id ASC`,
    )
    .all(workspaceId) as Row[];
  const events: SwarmAuditEvent[] = [];
  for (const row of rows) {
    const legId = nullableStr(row.relay_leg_id);
    const loaded = legId ? legById.get(legId) : undefined;
    if (!loaded) continue;
    events.push({
      id: str(row.id),
      source: "automation_run_event",
      workspaceId,
      swarmId: loaded.relay.id,
      legId: loaded.leg.id,
      stepNumber: loaded.leg.legNumber,
      runId: nullableStr(row.run_id),
      seq: num(row.seq),
      kind: str(row.kind),
      data: parseJson(row.data_json),
      createdAt: str(row.created_at),
    });
  }
  return events;
}

// ── snapshot builder ───────────────────────────────────────────────────────

interface BuiltObservability {
  snapshot: SwarmObservabilitySnapshot;
  ledger: CostLedgerEntry[];
  audit: SwarmObservabilityExport["audit"];
}

function buildAll(repo: Repository, workspaceId: string, generatedAt: string): BuiltObservability {
  const avatars = listAvatars(repo, workspaceId);
  const teams = listTeams(repo.db, workspaceId);
  const teamMembers = new Map<string, string[]>();
  const avatarTeamIds = new Map<string, string[]>();
  for (const team of teams) {
    const members = listTeamMembers(repo.db, workspaceId, team.id).map((member) => member.avatarId);
    teamMembers.set(team.id, members);
    for (const avatarId of members) {
      const existing = avatarTeamIds.get(avatarId) ?? [];
      existing.push(team.id);
      avatarTeamIds.set(avatarId, existing);
    }
  }

  const avatarById = new Map(avatars.map((avatar) => [avatar.id, avatar]));
  const relays = listRelays(repo, workspaceId);
  const runs = loadRelayRuns(repo, workspaceId);
  const loadedLegs: LoadedLeg[] = [];
  const legById = new Map<string, LoadedLeg>();
  const eventsByRelay = new Map<string, RelayEventRow[]>();
  for (const relay of relays) {
    const legs = listRelayLegs(repo, workspaceId, relay.id);
    const events = listRelayEvents(repo, workspaceId, relay.id);
    eventsByRelay.set(relay.id, events);
    for (const leg of legs) {
      const run = leg.runId ? runs.get(leg.runId) ?? null : null;
      const loaded: LoadedLeg = { leg, relay, run, events };
      loadedLegs.push(loaded);
      legById.set(leg.id, loaded);
    }
  }

  const ledger: CostLedgerEntry[] = [];
  const stepEntries: CostLedgerEntry[] = [];

  for (const loaded of loadedLegs) {
    const { leg, relay, run } = loaded;
    const teamIds = relay.avatarId ? avatarTeamIds.get(relay.avatarId) ?? [] : [];
    const entry: CostLedgerEntry = {
      id: `step:${leg.id}`,
      kind: "relay_step",
      workspaceId,
      scope: "swarm",
      swarmId: relay.id,
      swarmName: relay.name,
      avatarId: relay.avatarId,
      avatarName: relay.avatarId ? avatarById.get(relay.avatarId)?.name ?? null : null,
      teamIds,
      stepId: leg.id,
      stepNumber: leg.legNumber,
      runId: leg.runId,
      status: leg.status,
      verdict: leg.verdict,
      runStatus: run?.status ?? null,
      attempt: run?.attempt ?? null,
      costCents: relay.legBudgetCents,
      latencyMs: stepLatencyMs(leg, run),
      createdAt: leg.createdAt,
      finishedAt: leg.finishedAt,
    };
    ledger.push(entry);
    stepEntries.push(entry);
  }

  for (const avatar of avatars) {
    if (avatar.spentCents <= 0) continue;
    ledger.push({
      id: `usage:${avatar.id}`,
      kind: "avatar_usage",
      workspaceId,
      scope: "avatar",
      swarmId: null,
      swarmName: null,
      avatarId: avatar.id,
      avatarName: avatar.name,
      teamIds: avatarTeamIds.get(avatar.id) ?? [],
      stepId: null,
      stepNumber: null,
      runId: null,
      status: "recorded",
      verdict: null,
      runStatus: null,
      attempt: null,
      costCents: avatar.spentCents,
      latencyMs: null,
      createdAt: avatar.lastActiveAt ?? avatar.updatedAt,
      finishedAt: null,
    });
  }

  ledger.sort((a, b) => {
    const byTime = a.createdAt.localeCompare(b.createdAt);
    return byTime !== 0 ? byTime : a.id.localeCompare(b.id);
  });
  stepEntries.sort((a, b) => {
    const byTime = a.createdAt.localeCompare(b.createdAt);
    if (byTime !== 0) return byTime;
    const bySwarm = (a.swarmId ?? "").localeCompare(b.swarmId ?? "");
    if (bySwarm !== 0) return bySwarm;
    return (a.stepNumber ?? 0) - (b.stepNumber ?? 0);
  });

  // Per-swarm summary and reconciliation.
  const stepsBySwarm = new Map<string, CostLedgerEntry[]>();
  for (const entry of stepEntries) {
    if (!entry.swarmId) continue;
    const list = stepsBySwarm.get(entry.swarmId) ?? [];
    list.push(entry);
    stepsBySwarm.set(entry.swarmId, list);
  }

  const swarmSummaries: SwarmSummary[] = [];
  const bySwarmReconciliation: SwarmObservabilitySnapshot["reconciliation"]["bySwarm"] = [];
  for (const relay of relays) {
    const steps = stepsBySwarm.get(relay.id) ?? [];
    const events = eventsByRelay.get(relay.id) ?? [];
    const stopReason = stopReasonForRelay(relay.status, events);
    const ledgerCents = steps.reduce((sum, entry) => sum + entry.costCents, 0);
    const latency = summarizeLatency(
      steps.map((entry) => entry.latencyMs).filter((value): value is number => value !== null),
    );
    const stepStatuses: Record<string, number> = {};
    for (const entry of steps) stepStatuses[entry.status] = (stepStatuses[entry.status] ?? 0) + 1;
    const differenceCents = ledgerCents - relay.spentCents;
    bySwarmReconciliation.push({
      swarmId: relay.id,
      ledgerCents,
      reportedSpentCents: relay.spentCents,
      differenceCents,
      balanced: differenceCents === 0,
    });
    swarmSummaries.push({
      id: relay.id,
      workspaceId,
      name: relay.name,
      avatarId: relay.avatarId,
      avatarName: relay.avatarId ? avatarById.get(relay.avatarId)?.name ?? null : null,
      teamIds: relay.avatarId ? avatarTeamIds.get(relay.avatarId) ?? [] : [],
      status: relay.status,
      stopReason,
      direction: relay.direction,
      targetScore: relay.targetScore,
      bestScore: relay.bestScore,
      budget: budgetStatus(relay.budgetCents, relay.spentCents),
      costCents: ledgerCents,
      spentCents: relay.spentCents,
      legsUsed: relay.legsUsed,
      maxLegs: relay.maxLegs,
      stepStatuses,
      latency,
      sla: summarizeSla(latency),
      usage: {
        steps: steps.length,
        runs: steps.filter((entry) => entry.runId !== null).length,
        spendCents: ledgerCents,
      },
      createdAt: relay.createdAt,
      updatedAt: relay.updatedAt,
    });
  }
  swarmSummaries.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  bySwarmReconciliation.sort((a, b) => a.swarmId.localeCompare(b.swarmId));

  // Per-avatar summary and reconciliation.
  const stepsByAvatar = new Map<string, CostLedgerEntry[]>();
  const usageByAvatar = new Map<string, CostLedgerEntry>();
  for (const entry of ledger) {
    if (entry.kind === "relay_step" && entry.avatarId) {
      const list = stepsByAvatar.get(entry.avatarId) ?? [];
      list.push(entry);
      stepsByAvatar.set(entry.avatarId, list);
    } else if (entry.kind === "avatar_usage" && entry.avatarId) {
      usageByAvatar.set(entry.avatarId, entry);
    }
  }
  const avatarSummaries: AvatarSummary[] = [];
  const byAvatarReconciliation: SwarmObservabilitySnapshot["reconciliation"]["byAvatar"] = [];
  for (const avatar of avatars) {
    const steps = stepsByAvatar.get(avatar.id) ?? [];
    const usageEntry = usageByAvatar.get(avatar.id);
    const directLedgerCents = usageEntry?.costCents ?? 0;
    const relayLedgerCents = steps.reduce((sum, entry) => sum + entry.costCents, 0);
    const ledgerCents = directLedgerCents + relayLedgerCents;
    const boundRelays = relays.filter((relay) => relay.avatarId === avatar.id);
    const expectedCents =
      avatar.spentCents + boundRelays.reduce((sum, relay) => sum + relay.spentCents, 0);
    const differenceCents = ledgerCents - expectedCents;
    byAvatarReconciliation.push({
      avatarId: avatar.id,
      ledgerCents,
      expectedCents,
      differenceCents,
      balanced: differenceCents === 0,
    });
    const latency = summarizeLatency(
      steps.map((entry) => entry.latencyMs).filter((value): value is number => value !== null),
    );
    avatarSummaries.push({
      id: avatar.id,
      workspaceId,
      name: avatar.name,
      role: avatar.role,
      status: avatar.status,
      model: avatar.model,
      teamIds: avatarTeamIds.get(avatar.id) ?? [],
      swarmIds: boundRelays.map((relay) => relay.id),
      budget: budgetStatus(avatar.budgetCents, avatar.spentCents),
      directSpentCents: avatar.spentCents,
      relaySpentCents: relayLedgerCents,
      costCents: ledgerCents,
      latency,
      sla: summarizeSla(latency),
      usage: {
        directSpentCents: avatar.spentCents,
        relaySpentCents: relayLedgerCents,
        spendCents: ledgerCents,
        swarms: boundRelays.length,
        steps: steps.length,
      },
      lastActiveAt: avatar.lastActiveAt,
    });
  }
  byAvatarReconciliation.sort((a, b) => a.avatarId.localeCompare(b.avatarId));

  // Per-team summary and reconciliation (team attribution follows member Avatars).
  const teamSummaries: TeamSummary[] = [];
  for (const team of teams) {
    const members = teamMembers.get(team.id) ?? [];
    const memberSet = new Set(members);
    const teamAvatars = avatarSummaries.filter((avatar) => memberSet.has(avatar.id));
    const teamSwarms = swarmSummaries.filter(
      (swarm) => swarm.avatarId !== null && memberSet.has(swarm.avatarId),
    );
    const teamEntries = ledger.filter((entry) => entry.teamIds.includes(team.id));
    const costCents = teamEntries.reduce((sum, entry) => sum + entry.costCents, 0);
    const expectedCents =
      avatars.filter((avatar) => memberSet.has(avatar.id)).reduce((sum, avatar) => sum + avatar.spentCents, 0) +
      relays
        .filter((relay) => relay.avatarId !== null && memberSet.has(relay.avatarId))
        .reduce((sum, relay) => sum + relay.spentCents, 0);
    const differenceCents = costCents - expectedCents;
    const latency = summarizeLatency(
      teamEntries
        .map((entry) => entry.latencyMs)
        .filter((value): value is number => value !== null),
    );
    const budget = aggregateBudgets([
      ...teamAvatars.map((avatar) => avatar.budget),
      ...teamSwarms.map((swarm) => swarm.budget),
    ]);
    teamSummaries.push({
      id: team.id,
      workspaceId,
      name: team.name,
      leadAvatarId: team.leadAvatarId,
      memberAvatarIds: members,
      swarmIds: teamSwarms.map((swarm) => swarm.id),
      costCents,
      budget,
      stopReasons: countStopReasons(teamSwarms),
      latency,
      sla: summarizeSla(latency),
      usage: {
        avatars: teamAvatars.length,
        swarms: teamSwarms.length,
        steps: teamEntries.filter((entry) => entry.kind === "relay_step").length,
        spendCents: costCents,
      },
      reconciliation: {
        ledgerCents: costCents,
        expectedCents,
        differenceCents,
        balanced: differenceCents === 0,
      },
    });
  }

  // Workspace totals and reconciliation.
  const avatarSpentCents = avatars.reduce((sum, avatar) => sum + avatar.spentCents, 0);
  const relaySpentCents = relays.reduce((sum, relay) => sum + relay.spentCents, 0);
  const ledgerCents = ledger.reduce((sum, entry) => sum + entry.costCents, 0);
  const expectedCents = avatarSpentCents + relaySpentCents;
  const differenceCents = ledgerCents - expectedCents;
  const allLatencies = stepEntries
    .map((entry) => entry.latencyMs)
    .filter((value): value is number => value !== null);
  const latency = summarizeLatency(allLatencies);
  const stopReasons = countStopReasons(swarmSummaries);
  const budgets = aggregateBudgets([
    ...avatarSummaries.map((avatar) => avatar.budget),
    ...swarmSummaries.map((swarm) => swarm.budget),
  ]);

  // Audit events: relay journal + relay-bound run events, sanitized and bounded.
  const auditEvents: SwarmAuditEvent[] = [];
  for (const relay of relays) {
    const events = eventsByRelay.get(relay.id) ?? [];
    for (const event of events) {
      auditEvents.push({
        id: event.id,
        source: "relay_event",
        workspaceId,
        swarmId: relay.id,
        legId: null,
        stepNumber: null,
        runId: null,
        seq: event.seq,
        kind: event.kind,
        data: event.data,
        createdAt: event.createdAt,
      });
    }
  }
  auditEvents.push(...loadRunEvents(repo, workspaceId, legById));
  auditEvents.sort(
    (a, b) =>
      a.createdAt.localeCompare(b.createdAt) ||
      a.source.localeCompare(b.source) ||
      a.seq - b.seq ||
      a.id.localeCompare(b.id),
  );
  const eventCount = auditEvents.length;
  const truncated = eventCount > MAX_EXPORT_EVENTS;
  const events = truncated ? auditEvents.slice(eventCount - MAX_EXPORT_EVENTS) : auditEvents;

  const snapshot: SwarmObservabilitySnapshot = {
    schemaVersion: SWARM_OBSERVABILITY_SCHEMA_VERSION,
    workspaceId,
    generatedAt,
    totals: {
      costCents: ledgerCents,
      directAvatarSpentCents: avatarSpentCents,
      relaySpentCents,
      ledgerCents,
    },
    reconciliation: {
      ledgerCents,
      avatarSpentCents,
      relaySpentCents,
      expectedCents,
      differenceCents,
      balanced: differenceCents === 0,
      bySwarm: bySwarmReconciliation,
      byAvatar: byAvatarReconciliation,
    },
    budgets,
    stopReasons,
    latency,
    sla: summarizeSla(latency),
    usage: {
      avatars: avatars.length,
      teams: teams.length,
      swarms: relays.length,
      steps: stepEntries.length,
      runs: stepEntries.filter((entry) => entry.runId !== null).length,
      spendCents: ledgerCents,
    },
    swarms: swarmSummaries,
    teams: teamSummaries,
    avatars: avatarSummaries,
    steps: stepEntries.slice(0, MAX_SNAPSHOT_STEPS),
    stepsTruncated: stepEntries.length > MAX_SNAPSHOT_STEPS,
  };

  return {
    snapshot: redactDeep(snapshot),
    ledger: redactDeep(ledger),
    audit: redactDeep({ events, eventCount, truncated }),
  };
}

export function buildSwarmObservabilitySnapshot(
  repo: Repository,
  workspaceId: string,
  generatedAt: string,
): SwarmObservabilitySnapshot {
  return buildAll(repo, workspaceId, generatedAt).snapshot;
}

export function buildSwarmObservabilityExport(
  repo: Repository,
  workspaceId: string,
  generatedAt: string,
): SwarmObservabilityExport {
  const built = buildAll(repo, workspaceId, generatedAt);
  const document: SwarmObservabilityExport = {
    schemaVersion: SWARM_OBSERVABILITY_SCHEMA_VERSION,
    workspaceId,
    generatedAt,
    snapshot: built.snapshot,
    ledger: built.ledger,
    audit: built.audit,
    redaction: { applied: true },
  };
  return redactDeep(document);
}

const CSV_HEADER = [
  "workspaceId",
  "kind",
  "scope",
  "entryId",
  "swarmId",
  "swarmName",
  "avatarId",
  "avatarName",
  "teamIds",
  "stepId",
  "stepNumber",
  "runId",
  "status",
  "verdict",
  "runStatus",
  "attempt",
  "costCents",
  "latencyMs",
  "createdAt",
  "finishedAt",
] as const;

export function swarmObservabilityToCsv(doc: Pick<SwarmObservabilityExport, "workspaceId" | "ledger">): string {
  const lines = [CSV_HEADER.map((cell) => escapeCsvCell(cell)).join(",")];
  for (const entry of doc.ledger) {
    const text = (value: string | null): string => redactString(value ?? "");
    lines.push(
      [
        escapeCsvCell(redactString(doc.workspaceId)),
        escapeCsvCell(entry.kind),
        escapeCsvCell(entry.scope),
        escapeCsvCell(text(entry.id)),
        escapeCsvCell(text(entry.swarmId)),
        escapeCsvCell(text(entry.swarmName)),
        escapeCsvCell(text(entry.avatarId)),
        escapeCsvCell(text(entry.avatarName)),
        escapeCsvCell(entry.teamIds.map((id) => redactString(id)).join("|")),
        escapeCsvCell(text(entry.stepId)),
        escapeCsvCell(entry.stepNumber === null ? "" : entry.stepNumber),
        escapeCsvCell(text(entry.runId)),
        escapeCsvCell(text(entry.status)),
        escapeCsvCell(text(entry.verdict)),
        escapeCsvCell(text(entry.runStatus)),
        escapeCsvCell(entry.attempt === null ? "" : entry.attempt),
        escapeCsvCell(entry.costCents),
        escapeCsvCell(entry.latencyMs === null ? "" : entry.latencyMs),
        escapeCsvCell(text(entry.createdAt)),
        escapeCsvCell(text(entry.finishedAt)),
      ].join(","),
    );
  }
  return `${lines.join("\r\n")}\r\n`;
}
