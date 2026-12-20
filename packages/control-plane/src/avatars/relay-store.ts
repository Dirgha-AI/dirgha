/**
 * Avatar relay persistence (Wave 3, P0 single-slot relay).
 *
 * A relay loop stores the frozen evaluator configuration, the current best
 * artifact and score, and a hard leg/budget ledger. Each leg is a queued
 * `automation_runs` row bound through `relay_leg_id`, so legs are claimed,
 * leased, heartbeated and completed by the existing durable runner with no
 * second lease mechanism.
 *
 * Every read and write is workspace-scoped. The evaluator command/arguments
 * are stored on the relay row for the control plane host only and are never
 * included in the leg brief DTO or in events. Events record hashes and scores,
 * never lease tokens or artifact bodies.
 */

import type { AppConfig } from "../config.ts";
import type { Repository } from "../db/repository.ts";
import { newId, sha256Hex } from "../lib/crypto.ts";
import {
  commitRelayLegSpend,
  releaseRelayLegSpend,
  reserveRelayLegSpend,
} from "../spend/service.ts";
import { safeEqualHex } from "../http/guards.ts";
import {
  AutomationRunNotFoundError,
  LeaseConflictError,
  automationRunByIdInWorkspace,
  createAutomationRun,
  type AutomationRunRow,
} from "../automations/store.ts";
import { avatarById } from "./store.ts";
import { ARTIFACT_MAX_BYTES, isValidArtifactPath } from "./relay-evaluator.ts";
import type { RelayDirection } from "./relay-brief.ts";

export type { RelayDirection } from "./relay-brief.ts";

export type RelayStatus =
  | "active"
  | "awaiting_approval"
  | "paused"
  | "target_hit"
  | "completed"
  | "parked"
  | "failed"
  | "cancelled";
export type RelayMode = "single" | "swarm";
export type RelayTier = "tight" | "medium" | "bold";
export type RelaySlotStatus = "pending" | "active" | "completed" | "failed" | "cancelled";
export type RelayLegStatus =
  | "queued"
  | "claimed"
  | "running"
  | "scored"
  | "promoted"
  | "rejected"
  | "failed"
  | "cancelled";

export const RELAY_DIRECTIONS: readonly RelayDirection[] = ["minimize", "maximize"] as const;
export const RELAY_MODES: readonly RelayMode[] = ["single", "swarm"] as const;
export const RELAY_TIERS: readonly RelayTier[] = ["tight", "medium", "bold"] as const;
export const RELAY_MAX_LEGS_LIMIT = 100;
export const RELAY_MAX_SLOTS = 8;
export const RELAY_BUDGET_MAX_CENTS = 100_000_000;

export interface RelayRow {
  id: string;
  workspaceId: string;
  avatarId: string | null;
  name: string;
  goalPrompt: string;
  direction: RelayDirection;
  evaluatorCmd: string;
  evaluatorArgs: string[];
  artifactPath: string;
  targetScore: number | null;
  bestScore: number | null;
  bestArtifact: string | null;
  bestSha256: string | null;
  bestLegId: string | null;
  bestSlotIndex: number | null;
  budgetCents: number;
  spentCents: number;
  legBudgetCents: number;
  maxLegs: number;
  legsUsed: number;
  status: RelayStatus;
  mode: RelayMode;
  slotCount: number;
  maxConcurrentLegs: number;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  appliedAt: string | null;
}

export interface RelayLegRow {
  id: string;
  relayId: string;
  workspaceId: string;
  legNumber: number;
  slotIndex: number;
  tier: string | null;
  runId: string | null;
  status: RelayLegStatus;
  baseScore: number | null;
  baseArtifact: string | null;
  baseSha256: string | null;
  targetScore: number | null;
  resultScore: number | null;
  resultArtifact: string | null;
  resultSha256: string | null;
  verdict: string | null;
  error: string | null;
  spendReservationId: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface RelaySlotRow {
  id: string;
  relayId: string;
  workspaceId: string;
  slotIndex: number;
  tier: RelayTier;
  direction: RelayDirection;
  targetScore: number | null;
  status: RelaySlotStatus;
  legsUsed: number;
  bestScore: number | null;
  bestArtifact: string | null;
  bestSha256: string | null;
  lastLegId: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface RelayEventRow {
  id: string;
  relayId: string;
  workspaceId: string;
  seq: number;
  kind: string;
  data: unknown;
  createdAt: string;
}

export interface RelayLegContextDto {
  runId: string;
  relayId: string;
  legId: string;
  legNumber: number;
  slotIndex: number;
  tier: string | null;
  mode: RelayMode;
  slotCount: number;
  goalPrompt: string;
  direction: RelayDirection;
  targetScore: number | null;
  baseScore: number | null;
  baseArtifact: { filename: string; content: string; sha256: string } | null;
  avatarId: string | null;
  artifactPath: string;
  instructions: string | null;
  model: string | null;
  roleModels?: Partial<Record<"planner" | "writer" | "reviewer", string>>;
}

export interface RelayFanIn {
  winnerLegId: string | null;
  winnerSlotIndex: number | null;
  winnerScore: number | null;
  winnerArtifactSha256: string | null;
  candidateCount: number;
}

export interface RelayArtifactResult {
  artifact: { sha256: string; bytes: number };
  score: number | null;
  ok: boolean;
  verdict: string;
  accepted: boolean;
  bestScore: number | null;
  relayStatus: RelayStatus;
  nextLegId: string | null;
  nextLegIds: string[];
  fanIn: RelayFanIn | null;
}

export class RelayValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RelayValidationError";
  }
}

export class RelayConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RelayConflictError";
  }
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

function parseStringArray(value: unknown): string[] {
  if (typeof value !== "string" || value.length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function parseJsonValue(value: unknown): unknown {
  if (typeof value !== "string") return {};
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

function toRelay(row: Row): RelayRow {
  return {
    id: str(row.id),
    workspaceId: str(row.workspace_id),
    avatarId: nullableStr(row.avatar_id),
    name: str(row.name),
    goalPrompt: str(row.goal_prompt),
    direction: (str(row.direction) === "maximize" ? "maximize" : "minimize") as RelayDirection,
    evaluatorCmd: str(row.evaluator_cmd),
    evaluatorArgs: parseStringArray(row.evaluator_args_json),
    artifactPath: str(row.artifact_path) || "artifact.txt",
    targetScore: nullableNum(row.target_score),
    bestScore: nullableNum(row.best_score),
    bestArtifact: nullableStr(row.best_artifact),
    bestSha256: nullableStr(row.best_sha256),
    bestLegId: nullableStr(row.best_leg_id),
    bestSlotIndex: nullableNum(row.best_slot_index),
    budgetCents: num(row.budget_cents),
    spentCents: num(row.spent_cents),
    legBudgetCents: num(row.leg_budget_cents),
    maxLegs: num(row.max_legs),
    legsUsed: num(row.legs_used),
    status: str(row.status) as RelayStatus,
    mode: (str(row.mode) === "swarm" ? "swarm" : "single") as RelayMode,
    slotCount: Math.max(1, num(row.slot_count) || 1),
    maxConcurrentLegs: num(row.max_concurrent_legs),
    createdBy: nullableStr(row.created_by),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
    startedAt: nullableStr(row.started_at),
    appliedAt: nullableStr(row.applied_at),
  };
}

function toLeg(row: Row): RelayLegRow {
  return {
    id: str(row.id),
    relayId: str(row.relay_id),
    workspaceId: str(row.workspace_id),
    legNumber: num(row.leg_number),
    slotIndex: num(row.slot_index),
    tier: nullableStr(row.tier),
    runId: nullableStr(row.run_id),
    status: str(row.status) as RelayLegStatus,
    baseScore: nullableNum(row.base_score),
    baseArtifact: nullableStr(row.base_artifact),
    baseSha256: nullableStr(row.base_sha256),
    targetScore: nullableNum(row.target_score),
    resultScore: nullableNum(row.result_score),
    resultArtifact: nullableStr(row.result_artifact),
    resultSha256: nullableStr(row.result_sha256),
    verdict: nullableStr(row.verdict),
    error: nullableStr(row.error),
    spendReservationId: nullableStr(row.spend_reservation_id),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
    finishedAt: nullableStr(row.finished_at),
  };
}

function toSlot(row: Row): RelaySlotRow {
  const tier = str(row.tier);
  return {
    id: str(row.id),
    relayId: str(row.relay_id),
    workspaceId: str(row.workspace_id),
    slotIndex: num(row.slot_index),
    tier: (RELAY_TIERS as readonly string[]).includes(tier) ? (tier as RelayTier) : "medium",
    direction: (str(row.direction) === "maximize" ? "maximize" : "minimize") as RelayDirection,
    targetScore: nullableNum(row.target_score),
    status: str(row.status) as RelaySlotStatus,
    legsUsed: num(row.legs_used),
    bestScore: nullableNum(row.best_score),
    bestArtifact: nullableStr(row.best_artifact),
    bestSha256: nullableStr(row.best_sha256),
    lastLegId: nullableStr(row.last_leg_id),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
    finishedAt: nullableStr(row.finished_at),
  };
}

function toEvent(row: Row): RelayEventRow {
  return {
    id: str(row.id),
    relayId: str(row.relay_id),
    workspaceId: str(row.workspace_id),
    seq: num(row.seq),
    kind: str(row.kind),
    data: parseJsonValue(row.data_json),
    createdAt: str(row.created_at),
  };
}

// ── DTOs ───────────────────────────────────────────────────────────────────

export function relayDto(row: RelayRow): Record<string, unknown> {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    avatarId: row.avatarId,
    name: row.name,
    goalPrompt: row.goalPrompt,
    direction: row.direction,
    evaluatorCmd: row.evaluatorCmd,
    evaluatorArgs: row.evaluatorArgs,
    artifactPath: row.artifactPath,
    targetScore: row.targetScore,
    bestScore: row.bestScore,
    bestArtifact: row.bestArtifact,
    bestSha256: row.bestSha256,
    bestLegId: row.bestLegId,
    bestSlotIndex: row.bestSlotIndex,
    budgetCents: row.budgetCents,
    spentCents: row.spentCents,
    legBudgetCents: row.legBudgetCents,
    maxLegs: row.maxLegs,
    legsUsed: row.legsUsed,
    status: row.status,
    mode: row.mode,
    slotCount: row.slotCount,
    maxConcurrentLegs: row.maxConcurrentLegs,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    startedAt: row.startedAt,
    appliedAt: row.appliedAt,
  };
}

export function relayLegDto(row: RelayLegRow): Record<string, unknown> {
  return {
    id: row.id,
    relayId: row.relayId,
    workspaceId: row.workspaceId,
    legNumber: row.legNumber,
    slotIndex: row.slotIndex,
    tier: row.tier,
    runId: row.runId,
    status: row.status,
    baseScore: row.baseScore,
    baseArtifact: row.baseArtifact,
    baseSha256: row.baseSha256,
    targetScore: row.targetScore,
    resultScore: row.resultScore,
    resultArtifact: row.resultArtifact,
    resultSha256: row.resultSha256,
    verdict: row.verdict,
    error: row.error,
    spendReservationId: row.spendReservationId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    finishedAt: row.finishedAt,
  };
}

export function relaySlotDto(row: RelaySlotRow): Record<string, unknown> {
  return {
    id: row.id,
    relayId: row.relayId,
    workspaceId: row.workspaceId,
    slotIndex: row.slotIndex,
    tier: row.tier,
    direction: row.direction,
    targetScore: row.targetScore,
    status: row.status,
    legsUsed: row.legsUsed,
    bestScore: row.bestScore,
    bestArtifact: row.bestArtifact,
    bestSha256: row.bestSha256,
    lastLegId: row.lastLegId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    finishedAt: row.finishedAt,
  };
}

export function relayEventDto(row: RelayEventRow): Record<string, unknown> {
  return {
    id: row.id,
    relayId: row.relayId,
    seq: row.seq,
    kind: row.kind,
    data: row.data,
    createdAt: row.createdAt,
  };
}

// ── artifact hygiene ───────────────────────────────────────────────────────

const ARTIFACT_SECRET_PATTERNS: RegExp[] = [
  /\bdrg_[A-Za-z0-9_-]{16,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
];

/** Redact obvious credential shapes before a candidate is evaluated or stored. */
export function redactArtifactContent(content: string): string {
  let redacted = content;
  for (const pattern of ARTIFACT_SECRET_PATTERNS) {
    redacted = redacted.replace(pattern, "[REDACTED]");
  }
  return redacted;
}

// ── reads ──────────────────────────────────────────────────────────────────

export function relayById(repo: Repository, workspaceId: string, relayId: string): RelayRow | undefined {
  const row = repo.db
    .prepare("SELECT * FROM avatar_relays WHERE id = ? AND workspace_id = ?")
    .get(relayId, workspaceId) as Row | undefined;
  return row ? toRelay(row) : undefined;
}

export function listRelays(repo: Repository, workspaceId: string): RelayRow[] {
  const rows = repo.db
    .prepare("SELECT * FROM avatar_relays WHERE workspace_id = ? ORDER BY created_at DESC, rowid DESC")
    .all(workspaceId) as Row[];
  return rows.map(toRelay);
}

export function listRelayLegs(repo: Repository, workspaceId: string, relayId: string): RelayLegRow[] {
  const rows = repo.db
    .prepare(
      "SELECT * FROM avatar_relay_legs WHERE relay_id = ? AND workspace_id = ? ORDER BY leg_number ASC, rowid ASC",
    )
    .all(relayId, workspaceId) as Row[];
  return rows.map(toLeg);
}

export function listRelayEvents(repo: Repository, workspaceId: string, relayId: string): RelayEventRow[] {
  const rows = repo.db
    .prepare("SELECT * FROM avatar_relay_events WHERE relay_id = ? AND workspace_id = ? ORDER BY seq ASC")
    .all(relayId, workspaceId) as Row[];
  return rows.map(toEvent);
}

export function relayLegById(repo: Repository, workspaceId: string, legId: string): RelayLegRow | undefined {
  const row = repo.db
    .prepare("SELECT * FROM avatar_relay_legs WHERE id = ? AND workspace_id = ?")
    .get(legId, workspaceId) as Row | undefined;
  return row ? toLeg(row) : undefined;
}

export function listRelaySlots(repo: Repository, workspaceId: string, relayId: string): RelaySlotRow[] {
  const rows = repo.db
    .prepare(
      "SELECT * FROM avatar_relay_slots WHERE relay_id = ? AND workspace_id = ? ORDER BY slot_index ASC, rowid ASC",
    )
    .all(relayId, workspaceId) as Row[];
  return rows.map(toSlot);
}

export function relaySlotByIndex(
  repo: Repository,
  workspaceId: string,
  relayId: string,
  slotIndex: number,
): RelaySlotRow | undefined {
  const row = repo.db
    .prepare(
      "SELECT * FROM avatar_relay_slots WHERE relay_id = ? AND workspace_id = ? AND slot_index = ?",
    )
    .get(relayId, workspaceId, slotIndex) as Row | undefined;
  return row ? toSlot(row) : undefined;
}

// ── events ─────────────────────────────────────────────────────────────────

export function appendRelayEvent(
  repo: Repository,
  relayId: string,
  workspaceId: string,
  kind: string,
  data: unknown,
  nowIso: string,
): RelayEventRow {
  const next = repo.db
    .prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM avatar_relay_events WHERE relay_id = ?")
    .get(relayId) as Row;
  const seq = num(next.next);
  const id = newId("revy");
  const dataJson = JSON.stringify(data ?? {}) ?? "{}";
  repo.db
    .prepare(
      `INSERT INTO avatar_relay_events
         (id, relay_id, workspace_id, seq, kind, data_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, relayId, workspaceId, seq, kind, dataJson, nowIso);
  return { id, relayId, workspaceId, seq, kind, data: parseJsonValue(dataJson), createdAt: nowIso };
}

// ── objective helpers ──────────────────────────────────────────────────────

export function improves(score: number, best: number, direction: RelayDirection): boolean {
  return direction === "minimize" ? score < best : score > best;
}

export function hitsTarget(score: number, target: number, direction: RelayDirection): boolean {
  return direction === "minimize" ? score <= target : score >= target;
}

export interface RelayTierTargets {
  tight: number | null;
  medium: number | null;
  bold: number | null;
}

/**
 * Deterministic tiered targets for swarm lanes. With a loop target, `tight`
 * is the loop target itself and `medium`/`bold` stretch a quarter and a half
 * of the seed-to-target gap past it (lower for minimize, higher for maximize).
 * Without a target, all tiers are null unless explicitly supplied.
 */
export function computeRelayTierTargets(
  seedScore: number,
  targetScore: number | null,
  direction: RelayDirection,
  overrides?: Partial<RelayTierTargets>,
): RelayTierTargets {
  if (targetScore === null) {
    return {
      tight: overrides?.tight ?? null,
      medium: overrides?.medium ?? null,
      bold: overrides?.bold ?? null,
    };
  }
  const gap = Math.abs(seedScore - targetScore);
  const step = gap > 0 ? gap * 0.25 : Math.max(Math.abs(targetScore) * 0.1, 1);
  const sign = direction === "minimize" ? -1 : 1;
  const round = (value: number): number => Number(value.toFixed(6));
  return {
    tight: overrides?.tight ?? targetScore,
    medium: overrides?.medium ?? round(targetScore + sign * step),
    bold: overrides?.bold ?? round(targetScore + sign * step * 2),
  };
}

export interface RelayCandidateKey {
  legId: string;
  slotIndex: number;
  score: number;
  artifactSha256: string;
}

/**
 * Deterministic fan-in ordering: better score first (direction-aware), then
 * lower slot index, then lexicographically smaller artifact hash, then leg id.
 * Arrival order never affects the winner.
 */
export function compareRelayCandidates(
  a: RelayCandidateKey,
  b: RelayCandidateKey,
  direction: RelayDirection,
): number {
  if (a.score !== b.score) {
    const aBetter = direction === "minimize" ? a.score < b.score : a.score > b.score;
    return aBetter ? -1 : 1;
  }
  if (a.slotIndex !== b.slotIndex) return a.slotIndex - b.slotIndex;
  if (a.artifactSha256 !== b.artifactSha256) return a.artifactSha256 < b.artifactSha256 ? -1 : 1;
  if (a.legId !== b.legId) return a.legId < b.legId ? -1 : 1;
  return 0;
}

/** Select the deterministic best scored leg among candidates, or null when empty. */
export function selectBestRelayLeg(
  legs: RelayLegRow[],
  direction: RelayDirection,
): RelayLegRow | null {
  const scored = legs.filter(
    (leg): leg is RelayLegRow & { resultScore: number; resultArtifact: string } =>
      leg.resultScore !== null && Number.isFinite(leg.resultScore) && leg.resultArtifact !== null,
  );
  if (scored.length === 0) return null;
  let best = scored[0] as RelayLegRow;
  for (const leg of scored.slice(1)) {
    const bestKey: RelayCandidateKey = {
      legId: best.id,
      slotIndex: best.slotIndex,
      score: best.resultScore as number,
      artifactSha256: best.resultSha256 ?? sha256Hex(best.resultArtifact as string),
    };
    const legKey: RelayCandidateKey = {
      legId: leg.id,
      slotIndex: leg.slotIndex,
      score: leg.resultScore as number,
      artifactSha256: leg.resultSha256 ?? sha256Hex(leg.resultArtifact as string),
    };
    if (compareRelayCandidates(legKey, bestKey, direction) < 0) best = leg;
  }
  return best;
}

function relayAutomationId(repo: Repository, relay: RelayRow): string {
  const row = repo.db
    .prepare("SELECT id FROM automations WHERE workspace_id = ? AND kind = 'relay' AND name = ?")
    .get(relay.workspaceId, `relay:${relay.id}`) as Row | undefined;
  const id = row ? str(row.id) : "";
  if (!id) throw new RelayValidationError("Relay backing automation is missing");
  return id;
}

// ── enqueue + create + cancel ──────────────────────────────────────────────

interface EnqueueOutcome {
  relay: RelayRow;
  leg: RelayLegRow | null;
}

/**
 * Enqueue the next leg inside the caller's transaction, or park/complete the
 * relay when the budget or leg cap blocks dispatch. Budget is charged at
 * enqueue time (reserve-before-dispatch).
 */
function enqueueLegTx(
  repo: Repository,
  relay: RelayRow,
  nowIso: string,
  config?: AppConfig,
): EnqueueOutcome {
  if (relay.status !== "active") return { relay, leg: null };

  if (relay.legsUsed >= relay.maxLegs) {
    repo.db
      .prepare("UPDATE avatar_relays SET status = 'completed', updated_at = ? WHERE id = ? AND workspace_id = ?")
      .run(nowIso, relay.id, relay.workspaceId);
    appendRelayEvent(
      repo,
      relay.id,
      relay.workspaceId,
      "relay_loop_completed",
      {
        reason: "max_legs",
        bestScore: relay.bestScore,
        bestArtifactSha256: relay.bestSha256,
        legs: relay.legsUsed,
        spentCents: relay.spentCents,
      },
      nowIso,
    );
    return { relay: relayById(repo, relay.workspaceId, relay.id) as RelayRow, leg: null };
  }

  const legNumber = relay.legsUsed + 1;
  const legId = newId("rleg");
  const runId = newId("arun");
  const useLedger = config !== undefined && relay.budgetCents > 0 && relay.legBudgetCents > 0;
  let spendReservationId: string | null = null;
  let spendRef: Record<string, unknown> | null = null;

  if (useLedger) {
    const reserved = reserveRelayLegSpend({
      repo,
      config,
      workspaceId: relay.workspaceId,
      relayId: relay.id,
      legId,
      legNumber,
      budgetCents: relay.budgetCents,
      legBudgetCents: relay.legBudgetCents,
      now: new Date(nowIso),
    });
    if (!reserved.ok) {
      repo.db
        .prepare("UPDATE avatar_relays SET status = 'parked', updated_at = ? WHERE id = ? AND workspace_id = ?")
        .run(nowIso, relay.id, relay.workspaceId);
      appendRelayEvent(
        repo,
        relay.id,
        relay.workspaceId,
        "relay_budget_parked",
        {
          spentCents: relay.spentCents,
          budgetCents: relay.budgetCents,
          legBudgetCents: relay.legBudgetCents,
          legsUsed: relay.legsUsed,
          reasonCode: reserved.reasonCode,
          envelopeId: reserved.envelopeId,
          remaining: reserved.remaining,
          approvalRequired: true,
        },
        nowIso,
      );
      return { relay: relayById(repo, relay.workspaceId, relay.id) as RelayRow, leg: null };
    }
    spendReservationId = reserved.reservationId;
    spendRef = {
      envelopeId: reserved.envelopeId,
      reservationId: reserved.reservationId,
      receiptId: reserved.receiptId,
      policyVersionHash: reserved.policyVersionHash,
      auditId: reserved.auditId,
      auditHash: reserved.auditHash,
    };
  } else if (relay.budgetCents > 0 && relay.spentCents + relay.legBudgetCents > relay.budgetCents) {
    repo.db
      .prepare("UPDATE avatar_relays SET status = 'parked', updated_at = ? WHERE id = ? AND workspace_id = ?")
      .run(nowIso, relay.id, relay.workspaceId);
    appendRelayEvent(
      repo,
      relay.id,
      relay.workspaceId,
      "relay_budget_parked",
      {
        spentCents: relay.spentCents,
        budgetCents: relay.budgetCents,
        legBudgetCents: relay.legBudgetCents,
        legsUsed: relay.legsUsed,
        reasonCode: "CAP_LIFETIME",
        approvalRequired: true,
      },
      nowIso,
    );
    return { relay: relayById(repo, relay.workspaceId, relay.id) as RelayRow, leg: null };
  }

  const automationId = relayAutomationId(repo, relay);
  const spentCents = relay.spentCents + relay.legBudgetCents;

  repo.db
    .prepare(
      `INSERT INTO avatar_relay_legs
         (id, relay_id, workspace_id, leg_number, slot_index, run_id, status,
          base_score, base_artifact, base_sha256, target_score,
          result_score, result_artifact, result_sha256, verdict, error,
          spend_reservation_id, created_at, updated_at, finished_at)
       VALUES (?, ?, ?, ?, 0, ?, 'queued', ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, ?, NULL)`,
    )
    .run(
      legId,
      relay.id,
      relay.workspaceId,
      legNumber,
      runId,
      relay.bestScore,
      relay.bestArtifact,
      relay.bestSha256,
      relay.targetScore,
      spendReservationId,
      nowIso,
      nowIso,
    );

  createAutomationRun(repo, {
    id: runId,
    automationId,
    workspaceId: relay.workspaceId,
    status: "queued",
    trigger: "manual",
    runId: null,
    relayLegId: legId,
    createdAt: nowIso,
  });

  repo.db
    .prepare(
      "UPDATE avatar_relays SET spent_cents = ?, legs_used = ?, updated_at = ? WHERE id = ? AND workspace_id = ?",
    )
    .run(spentCents, legNumber, nowIso, relay.id, relay.workspaceId);

  appendRelayEvent(
    repo,
    relay.id,
    relay.workspaceId,
    "relay_leg_enqueued",
    {
      legId,
      legNumber,
      runId,
      baseScore: relay.bestScore,
      baseArtifactSha256: relay.bestSha256,
      targetScore: relay.targetScore,
      ...(spendRef === null ? {} : { spend: spendRef }),
    },
    nowIso,
  );

  const leg = relayLegById(repo, relay.workspaceId, legId) as RelayLegRow;
  return { relay: relayById(repo, relay.workspaceId, relay.id) as RelayRow, leg };
}

// ── swarm lanes (AV2) ──────────────────────────────────────────────────────

interface SwarmFillOutcome {
  relay: RelayRow;
  leg: RelayLegRow | null;
  legs: RelayLegRow[];
  enqueuedLegIds: string[];
}

function activeRelayLegCount(repo: Repository, workspaceId: string, relayId: string): number {
  const row = repo.db
    .prepare(
      `SELECT COUNT(*) AS total FROM avatar_relay_legs
        WHERE relay_id = ? AND workspace_id = ? AND status IN ('queued','claimed','running')`,
    )
    .get(relayId, workspaceId) as Row;
  return num(row.total);
}

function slotHasActiveLeg(
  repo: Repository,
  workspaceId: string,
  relayId: string,
  slotIndex: number,
): boolean {
  const row = repo.db
    .prepare(
      `SELECT COUNT(*) AS total FROM avatar_relay_legs
        WHERE relay_id = ? AND workspace_id = ? AND slot_index = ?
          AND status IN ('queued','claimed','running')`,
    )
    .get(relayId, workspaceId, slotIndex) as Row;
  return num(row.total) > 0;
}

function enqueueSwarmLegTx(
  repo: Repository,
  relay: RelayRow,
  slot: RelaySlotRow,
  nowIso: string,
): RelayLegRow {
  const automationId = relayAutomationId(repo, relay);
  const legId = newId("rleg");
  const runId = newId("arun");
  const legNumber = relay.legsUsed + 1;
  const spentCents = relay.spentCents + relay.legBudgetCents;

  repo.db
    .prepare(
      `INSERT INTO avatar_relay_legs
         (id, relay_id, workspace_id, leg_number, slot_index, tier, run_id, status,
          base_score, base_artifact, base_sha256, target_score,
          result_score, result_artifact, result_sha256, verdict, error,
          created_at, updated_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, NULL)`,
    )
    .run(
      legId,
      relay.id,
      relay.workspaceId,
      legNumber,
      slot.slotIndex,
      slot.tier,
      runId,
      relay.bestScore,
      relay.bestArtifact,
      relay.bestSha256,
      slot.targetScore,
      nowIso,
      nowIso,
    );

  createAutomationRun(repo, {
    id: runId,
    automationId,
    workspaceId: relay.workspaceId,
    status: "queued",
    trigger: "manual",
    runId: null,
    relayLegId: legId,
    createdAt: nowIso,
  });

  repo.db
    .prepare(
      "UPDATE avatar_relays SET spent_cents = ?, legs_used = ?, updated_at = ? WHERE id = ? AND workspace_id = ?",
    )
    .run(spentCents, legNumber, nowIso, relay.id, relay.workspaceId);
  repo.db
    .prepare(
      `UPDATE avatar_relay_slots
          SET status = 'active', legs_used = legs_used + 1, last_leg_id = ?, updated_at = ?
        WHERE id = ? AND workspace_id = ?`,
    )
    .run(legId, nowIso, slot.id, relay.workspaceId);

  appendRelayEvent(
    repo,
    relay.id,
    relay.workspaceId,
    "relay_leg_enqueued",
    {
      legId,
      legNumber,
      runId,
      slotIndex: slot.slotIndex,
      slotId: slot.id,
      tier: slot.tier,
      direction: slot.direction,
      baseScore: relay.bestScore,
      baseArtifactSha256: relay.bestSha256,
      targetScore: slot.targetScore,
    },
    nowIso,
  );

  return relayLegById(repo, relay.workspaceId, legId) as RelayLegRow;
}

function appendSwarmFanInTx(
  repo: Repository,
  relay: RelayRow,
  reason: string,
  nowIso: string,
): RelayFanIn {
  const legs = listRelayLegs(repo, relay.workspaceId, relay.id);
  const best = selectBestRelayLeg(legs, relay.direction);
  const scored = legs
    .filter((leg) => leg.resultScore !== null && leg.resultArtifact !== null)
    .sort((a, b) => a.legNumber - b.legNumber);
  const winnerLegId = best ? best.id : null;
  const winnerSlotIndex = best ? best.slotIndex : null;
  const winnerScore = best ? best.resultScore : null;
  const winnerArtifactSha256 = best
    ? (best.resultSha256 ?? sha256Hex(best.resultArtifact as string))
    : null;
  if (best) {
    repo.db
      .prepare(
        `UPDATE avatar_relays
            SET best_score = ?, best_artifact = ?, best_sha256 = ?,
                best_leg_id = ?, best_slot_index = ?, updated_at = ?
          WHERE id = ? AND workspace_id = ?`,
      )
      .run(
        winnerScore,
        best.resultArtifact,
        winnerArtifactSha256,
        best.id,
        best.slotIndex,
        nowIso,
        relay.id,
        relay.workspaceId,
      );
  }
  appendRelayEvent(
    repo,
    relay.id,
    relay.workspaceId,
    "relay_swarm_fanin",
    {
      reason,
      direction: relay.direction,
      winnerLegId,
      winnerSlotIndex,
      winnerScore,
      winnerArtifactSha256,
      candidateCount: scored.length,
      candidates: scored.map((leg) => ({
        legId: leg.id,
        legNumber: leg.legNumber,
        slotIndex: leg.slotIndex,
        tier: leg.tier,
        score: leg.resultScore,
        artifactSha256: leg.resultSha256,
      })),
    },
    nowIso,
  );
  return {
    winnerLegId,
    winnerSlotIndex,
    winnerScore,
    winnerArtifactSha256,
    candidateCount: scored.length,
  };
}

function finishSwarmTx(
  repo: Repository,
  relay: RelayRow,
  reason: "target_hit" | "max_legs" | "slot_targets",
  nowIso: string,
): RelayRow {
  const fanIn = appendSwarmFanInTx(repo, relay, reason, nowIso);
  const status: RelayStatus = reason === "target_hit" ? "target_hit" : "completed";
  repo.db
    .prepare(
      `UPDATE avatar_relay_slots
          SET status = 'completed', updated_at = ?, finished_at = COALESCE(finished_at, ?)
        WHERE relay_id = ? AND workspace_id = ? AND status IN ('pending','active')`,
    )
    .run(nowIso, nowIso, relay.id, relay.workspaceId);
  repo.db
    .prepare("UPDATE avatar_relays SET status = ?, updated_at = ? WHERE id = ? AND workspace_id = ?")
    .run(status, nowIso, relay.id, relay.workspaceId);
  const finalRelay = relayById(repo, relay.workspaceId, relay.id) as RelayRow;
  appendRelayEvent(
    repo,
    relay.id,
    relay.workspaceId,
    "relay_loop_completed",
    {
      reason,
      bestScore: finalRelay.bestScore,
      bestArtifactSha256: finalRelay.bestSha256,
      legs: finalRelay.legsUsed,
      spentCents: finalRelay.spentCents,
      slotCount: finalRelay.slotCount,
      winnerLegId: fanIn.winnerLegId,
      winnerSlotIndex: fanIn.winnerSlotIndex,
    },
    nowIso,
  );
  return relayById(repo, relay.workspaceId, relay.id) as RelayRow;
}

function cancelQueuedLegsTx(
  repo: Repository,
  workspaceId: string,
  relayId: string,
  nowIso: string,
  excludeLegId?: string,
): string[] {
  const queued = repo.db
    .prepare(
      "SELECT id, run_id FROM avatar_relay_legs WHERE relay_id = ? AND workspace_id = ? AND status = 'queued'",
    )
    .all(relayId, workspaceId) as Row[];
  const cancelled: string[] = [];
  for (const row of queued) {
    const legId = str(row.id);
    if (excludeLegId && legId === excludeLegId) continue;
    const runId = nullableStr(row.run_id);
    cancelled.push(legId);
    repo.db
      .prepare(
        "UPDATE avatar_relay_legs SET status = 'cancelled', updated_at = ?, finished_at = ? WHERE id = ? AND workspace_id = ?",
      )
      .run(nowIso, nowIso, legId, workspaceId);
    if (runId) {
      repo.db
        .prepare(
          `UPDATE automation_runs
              SET status = 'skipped', error = 'relay_cancelled', finished_at = ?, updated_at = ?
            WHERE id = ? AND workspace_id = ? AND status = 'queued'`,
        )
        .run(nowIso, nowIso, runId, workspaceId);
    }
  }
  return cancelled;
}

/**
 * Fill swarm lanes up to `maxConcurrentLegs`, charging budget at enqueue time
 * (reserve-before-dispatch). Each slot holds at most one active leg. When no
 * lane can start because the next leg would exceed the budget the relay parks;
 * when the global leg cap is reached and no lane is active the swarm completes
 * with a deterministic fan-in event.
 */
function fillSwarmLegsTx(
  repo: Repository,
  relayInput: RelayRow,
  nowIso: string,
  opts: { preferredSlotIndex?: number } = {},
): SwarmFillOutcome {
  let relay = relayById(repo, relayInput.workspaceId, relayInput.id) ?? relayInput;
  if (relay.status !== "active") {
    return { relay, leg: null, legs: [], enqueuedLegIds: [] };
  }
  const slots = listRelaySlots(repo, relay.workspaceId, relay.id);
  if (slots.length === 0) {
    return { relay, leg: null, legs: [], enqueuedLegIds: [] };
  }
  const maxConcurrent =
    relay.maxConcurrentLegs > 0 ? Math.min(relay.maxConcurrentLegs, relay.slotCount) : relay.slotCount;
  const preferred = opts.preferredSlotIndex ?? 0;
  const preferredSlot = slots.find((slot) => slot.slotIndex === preferred);
  const ordered = preferredSlot
    ? [preferredSlot, ...slots.filter((slot) => slot.slotIndex !== preferred)]
    : slots;
  const enqueued: RelayLegRow[] = [];

  while (true) {
    const activeCount = activeRelayLegCount(repo, relay.workspaceId, relay.id);
    if (activeCount >= maxConcurrent) break;
    const slot = ordered.find(
      (candidate) =>
        (candidate.status === "pending" || candidate.status === "active") &&
        !slotHasActiveLeg(repo, relay.workspaceId, relay.id, candidate.slotIndex),
    );
    if (!slot) break;
    if (relay.legsUsed >= relay.maxLegs) break;
    if (relay.budgetCents > 0 && relay.spentCents + relay.legBudgetCents > relay.budgetCents) {
      repo.db
        .prepare("UPDATE avatar_relays SET status = 'parked', updated_at = ? WHERE id = ? AND workspace_id = ?")
        .run(nowIso, relay.id, relay.workspaceId);
      appendRelayEvent(
        repo,
        relay.id,
        relay.workspaceId,
        "relay_budget_parked",
        {
          spentCents: relay.spentCents,
          budgetCents: relay.budgetCents,
          legBudgetCents: relay.legBudgetCents,
          legsUsed: relay.legsUsed,
          activeLegs: activeCount,
          slotCount: relay.slotCount,
        },
        nowIso,
      );
      relay = relayById(repo, relay.workspaceId, relay.id) as RelayRow;
      break;
    }
    const leg = enqueueSwarmLegTx(repo, relay, slot, nowIso);
    enqueued.push(leg);
    relay = relayById(repo, relay.workspaceId, relay.id) as RelayRow;
  }

  relay = relayById(repo, relay.workspaceId, relay.id) as RelayRow;
  if (
    relay.status === "active" &&
    relay.legsUsed >= relay.maxLegs &&
    activeRelayLegCount(repo, relay.workspaceId, relay.id) === 0
  ) {
    relay = finishSwarmTx(repo, relay, "max_legs", nowIso);
  }
  return {
    relay,
    leg: enqueued[0] ?? null,
    legs: enqueued,
    enqueuedLegIds: enqueued.map((leg) => leg.id),
  };
}

export interface RelaySlotConfigInput {
  tier?: RelayTier;
  direction?: RelayDirection;
  targetScore?: number | null;
}

export interface CreateRelayInput {
  id: string;
  workspaceId: string;
  avatarId: string | null;
  name: string;
  goalPrompt: string;
  direction: RelayDirection;
  evaluatorCmd: string;
  evaluatorArgs: string[];
  artifactPath: string;
  targetScore: number | null;
  budgetCents: number;
  legBudgetCents: number;
  maxLegs: number;
  seedArtifact: string;
  seedScore: number;
  createdBy: string | null;
  nowIso: string;
  mode?: RelayMode;
  slotCount?: number;
  maxConcurrentLegs?: number;
  requireStartApproval?: boolean;
  tierTargets?: Partial<RelayTierTargets>;
  slotConfigs?: RelaySlotConfigInput[];
}

/** Create a relay loop, its hidden backing automation and its first leg(s). */
export function createRelay(
  repo: Repository,
  input: CreateRelayInput,
  config?: AppConfig,
): { relay: RelayRow; leg: RelayLegRow | null } {
  if (!isValidArtifactPath(input.artifactPath)) throw new RelayValidationError("Invalid artifactPath");
  const seedBytes = Buffer.byteLength(input.seedArtifact, "utf8");
  if (seedBytes > ARTIFACT_MAX_BYTES) {
    throw new RelayValidationError(`seedArtifact exceeds ${ARTIFACT_MAX_BYTES} bytes`);
  }
  const mode: RelayMode = input.mode ?? "single";
  if (!(RELAY_MODES as readonly string[]).includes(mode)) {
    throw new RelayValidationError("Invalid relay mode");
  }
  const slotCount = mode === "swarm" ? (input.slotCount ?? 3) : 1;
  if (mode === "swarm" && (!Number.isInteger(slotCount) || slotCount < 2 || slotCount > RELAY_MAX_SLOTS)) {
    throw new RelayValidationError(`Swarm slotCount must be an integer between 2 and ${RELAY_MAX_SLOTS}`);
  }
  const maxConcurrentLegs =
    mode === "swarm"
      ? Math.min(slotCount, Math.max(1, input.maxConcurrentLegs ?? slotCount))
      : 1;
  const requireStartApproval = input.requireStartApproval === true;
  const initialStatus: RelayStatus = requireStartApproval ? "awaiting_approval" : "active";
  const nowIso = input.nowIso;
  const seedSha = sha256Hex(input.seedArtifact);
  const tierTargets = computeRelayTierTargets(
    input.seedScore,
    input.targetScore,
    input.direction,
    input.tierTargets,
  );
  return repo.transaction(() => {
    repo.db
      .prepare(
        `INSERT INTO avatar_relays
           (id, workspace_id, avatar_id, name, goal_prompt, direction,
            evaluator_cmd, evaluator_args_json, artifact_path,
            target_score, best_score, best_artifact, best_sha256,
            budget_cents, spent_cents, leg_budget_cents, max_legs, legs_used,
            status, mode, slot_count, max_concurrent_legs,
            created_by, created_at, updated_at, started_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.workspaceId,
        input.avatarId,
        input.name,
        input.goalPrompt,
        input.direction,
        input.evaluatorCmd,
        JSON.stringify(input.evaluatorArgs),
        input.artifactPath,
        input.targetScore,
        input.seedScore,
        input.seedArtifact,
        seedSha,
        input.budgetCents,
        input.legBudgetCents,
        input.maxLegs,
        initialStatus,
        mode,
        slotCount,
        maxConcurrentLegs,
        input.createdBy,
        nowIso,
        nowIso,
        requireStartApproval ? null : nowIso,
      );

    // Hidden backing automation: a webhook-type row with no schedule so the
    // due-run scheduler never picks it up; it exists so automation_runs has a
    // valid automation_id and the runner's existing Avatar-loading path works.
    repo.db
      .prepare(
        `INSERT INTO automations
           (id, workspace_id, name, prompt, trigger_type, schedule, timezone, enabled,
            hook_token_hash, avatar_id, created_by, created_at, updated_at,
            last_run_at, next_run_at, kind)
         VALUES (?, ?, ?, ?, 'webhook', NULL, NULL, 1, NULL, ?, ?, ?, ?, NULL, NULL, 'relay')`,
      )
      .run(
        newId("auto"),
        input.workspaceId,
        `relay:${input.id}`,
        input.goalPrompt,
        input.avatarId,
        input.createdBy ?? "",
        nowIso,
        nowIso,
      );

    appendRelayEvent(
      repo,
      input.id,
      input.workspaceId,
      "relay_created",
      {
        name: input.name,
        direction: input.direction,
        targetScore: input.targetScore,
        seedScore: input.seedScore,
        bestArtifactSha256: seedSha,
        artifactPath: input.artifactPath,
        avatarId: input.avatarId,
        budgetCents: input.budgetCents,
        legBudgetCents: input.legBudgetCents,
        maxLegs: input.maxLegs,
        mode,
        slotCount,
        maxConcurrentLegs,
      },
      nowIso,
    );

    if (mode === "swarm") {
      const configs = input.slotConfigs ?? [];
      for (let slotIndex = 0; slotIndex < slotCount; slotIndex += 1) {
        const config = configs[slotIndex] ?? {};
        const tier = config.tier ?? RELAY_TIERS[slotIndex % RELAY_TIERS.length] as RelayTier;
        const direction = config.direction ?? input.direction;
        const targetScore =
          config.targetScore !== undefined ? config.targetScore : tierTargets[tier];
        const slotId = newId("rslot");
        repo.db
          .prepare(
            `INSERT INTO avatar_relay_slots
               (id, relay_id, workspace_id, slot_index, tier, direction, target_score,
                status, legs_used, best_score, best_artifact, best_sha256, last_leg_id,
                created_at, updated_at, finished_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, NULL, NULL, NULL, NULL, ?, ?, NULL)`,
          )
          .run(
            slotId,
            input.id,
            input.workspaceId,
            slotIndex,
            tier,
            direction,
            targetScore,
            nowIso,
            nowIso,
          );
        appendRelayEvent(
          repo,
          input.id,
          input.workspaceId,
          "relay_slot_assigned",
          {
            slotId,
            slotIndex,
            tier,
            direction,
            targetScore,
          },
          nowIso,
        );
      }
    }

    const relay = relayById(repo, input.workspaceId, input.id) as RelayRow;
    if (requireStartApproval) return { relay, leg: null };
    if (mode === "swarm") {
      const filled = fillSwarmLegsTx(repo, relay, nowIso, { preferredSlotIndex: 0 });
      return { relay: filled.relay, leg: filled.leg };
    }
    return enqueueLegTx(repo, relay, nowIso, config);
  });
}

/**
 * Cancel a relay loop: terminal status, queued legs marked cancelled and their
 * queued automation runs marked skipped. Idempotent.
 */
export function cancelRelay(
  repo: Repository,
  workspaceId: string,
  relayId: string,
  actorUserId: string | null,
  nowIso: string,
  config?: AppConfig,
): { relay: RelayRow; cancelledLegIds: string[] } | undefined {
  return repo.transaction(() => {
    const relay = relayById(repo, workspaceId, relayId);
    if (!relay) return undefined;
    if (relay.status === "cancelled") return { relay, cancelledLegIds: [] };

    const queuedSpendRows = repo.db
      .prepare(
        "SELECT id, spend_reservation_id FROM avatar_relay_legs WHERE relay_id = ? AND workspace_id = ? AND status = 'queued'",
      )
      .all(relay.id, workspaceId) as Row[];
    const cancelledLegIds = cancelQueuedLegsTx(repo, workspaceId, relay.id, nowIso);
    const releasedReservationIds: string[] = [];
    let releasedCents = 0;
    for (const row of queuedSpendRows) {
      const reservationId = nullableStr(row.spend_reservation_id);
      if (reservationId && config) {
        const released = releaseRelayLegSpend({
          repo,
          config,
          workspaceId,
          reservationId,
          reason: "relay_cancelled",
          now: new Date(nowIso),
        });
        if (released && released.status === "released" && !released.idempotent) {
          releasedReservationIds.push(reservationId);
          releasedCents += relay.legBudgetCents;
        }
      }
    }
    repo.db
      .prepare(
        `UPDATE avatar_relay_slots
            SET status = 'cancelled', updated_at = ?, finished_at = COALESCE(finished_at, ?)
          WHERE relay_id = ? AND workspace_id = ? AND status IN ('pending','active')`,
      )
      .run(nowIso, nowIso, relay.id, workspaceId);

    const spentCents = Math.max(0, relay.spentCents - releasedCents);
    repo.db
      .prepare(
        "UPDATE avatar_relays SET status = 'cancelled', spent_cents = ?, updated_at = ? WHERE id = ? AND workspace_id = ?",
      )
      .run(spentCents, nowIso, relay.id, workspaceId);
    appendRelayEvent(
      repo,
      relay.id,
      workspaceId,
      "relay_cancelled",
      {
        cancelledLegIds,
        legsUsed: relay.legsUsed,
        bestScore: relay.bestScore,
        actor: actorUserId,
        ...(releasedReservationIds.length > 0 ? { releasedReservationIds } : {}),
        mode: relay.mode,
        slotCount: relay.slotCount,
      },
      nowIso,
    );
    return { relay: relayById(repo, workspaceId, relay.id) as RelayRow, cancelledLegIds };
  });
}

// ── runner-up promotion (P1 slice) ─────────────────────────────────────────

export const RELAY_PROMOTE_REASON_MAX_LENGTH = 500;

export interface PromoteRelayLegResult {
  relay: RelayRow;
  promotedLegId: string;
}

/**
 * Switch the loop's base artifact and score to a previously scored runner-up
 * leg (P1). Only a leg of this relay with a numeric `resultScore` and a stored
 * `resultArtifact` is eligible: queued, unscored and failed legs are rejected.
 * The relay's status is left truthful (no auto-refill, no re-enqueue, no
 * status change) and the promotion is journaled as `relay_leg_promoted` with
 * ids, numbers and the optional reason only — never artifact bodies, lease
 * tokens or evaluator configuration.
 */
export function promoteRelayLeg(
  repo: Repository,
  workspaceId: string,
  relayId: string,
  legId: string,
  reason: string | null,
  nowIso: string,
): PromoteRelayLegResult | undefined {
  return repo.transaction(() => {
    const relay = relayById(repo, workspaceId, relayId);
    if (!relay) return undefined;
    if (relay.status === "cancelled") throw new RelayConflictError("Relay is cancelled");

    const trimmedLegId = typeof legId === "string" ? legId.trim() : "";
    if (trimmedLegId.length === 0) throw new RelayValidationError('Field "legId" is required');
    const trimmedReason =
      typeof reason === "string" && reason.trim().length > 0 ? reason.trim() : null;
    if (trimmedReason !== null && trimmedReason.length > RELAY_PROMOTE_REASON_MAX_LENGTH) {
      throw new RelayValidationError(
        `Field "reason" exceeds ${RELAY_PROMOTE_REASON_MAX_LENGTH} characters`,
      );
    }

    const leg = relayLegById(repo, workspaceId, trimmedLegId);
    if (!leg || leg.relayId !== relay.id) {
      throw new RelayValidationError("Relay leg not found for this relay");
    }
    if (
      leg.resultScore === null ||
      !Number.isFinite(leg.resultScore) ||
      leg.resultArtifact === null
    ) {
      throw new RelayConflictError("Relay leg has no scored artifact to promote");
    }

    const previousBestScore = relay.bestScore;
    const artifactSha256 = leg.resultSha256 ?? sha256Hex(leg.resultArtifact);
    repo.db
      .prepare(
        `UPDATE avatar_relays
            SET best_score = ?, best_artifact = ?, best_sha256 = ?,
                best_leg_id = ?, best_slot_index = ?, updated_at = ?
          WHERE id = ? AND workspace_id = ?`,
      )
      .run(
        leg.resultScore,
        leg.resultArtifact,
        artifactSha256,
        leg.id,
        leg.slotIndex,
        nowIso,
        relay.id,
        workspaceId,
      );
    if (relay.mode === "swarm") {
      const slot = relaySlotByIndex(repo, workspaceId, relay.id, leg.slotIndex);
      if (slot) {
        repo.db
          .prepare(
            `UPDATE avatar_relay_slots
                SET best_score = ?, best_artifact = ?, best_sha256 = ?, updated_at = ?
              WHERE id = ? AND workspace_id = ?`,
          )
          .run(leg.resultScore, leg.resultArtifact, artifactSha256, nowIso, slot.id, workspaceId);
      }
    }
    const eventData: Record<string, unknown> = {
      legId: leg.id,
      legNumber: leg.legNumber,
      score: leg.resultScore,
      previousBestScore,
      reason: trimmedReason,
    };
    if (relay.mode === "swarm") {
      eventData.slotIndex = leg.slotIndex;
      eventData.tier = leg.tier;
    }
    appendRelayEvent(repo, relay.id, workspaceId, "relay_leg_promoted", eventData, nowIso);
    return { relay: relayById(repo, workspaceId, relay.id) as RelayRow, promotedLegId: leg.id };
  });
}

// ── leg context (runner brief) ─────────────────────────────────────────────

/**
 * Return the brief for a relay-bound run, or null when the run is not a relay
 * leg. Never includes evaluator command/arguments, memories, chat or prior leg
 * outputs. Undefined means the run itself does not exist in this workspace.
 */
export function relayLegContextForRun(
  repo: Repository,
  workspaceId: string,
  run: AutomationRunRow,
): RelayLegContextDto | null {
  if (!run.relayLegId) return null;
  const leg = relayLegById(repo, workspaceId, run.relayLegId);
  if (!leg) return null;
  const relay = relayById(repo, workspaceId, leg.relayId);
  if (!relay) return null;
  const avatar = relay.avatarId ? avatarById(repo, workspaceId, relay.avatarId) : undefined;
  const slot =
    relay.mode === "swarm"
      ? relaySlotByIndex(repo, workspaceId, relay.id, leg.slotIndex)
      : undefined;
  const baseArtifact =
    leg.baseArtifact !== null
      ? {
          filename: relay.artifactPath,
          content: leg.baseArtifact,
          sha256: leg.baseSha256 ?? sha256Hex(leg.baseArtifact),
        }
      : null;
  return {
    runId: run.id,
    relayId: relay.id,
    legId: leg.id,
    legNumber: leg.legNumber,
    slotIndex: leg.slotIndex,
    tier: leg.tier ?? slot?.tier ?? null,
    mode: relay.mode,
    slotCount: relay.slotCount,
    goalPrompt: relay.goalPrompt,
    direction: slot?.direction ?? relay.direction,
    targetScore: leg.targetScore,
    baseScore: leg.baseScore,
    baseArtifact,
    avatarId: relay.avatarId,
    artifactPath: relay.artifactPath,
    instructions: avatar ? avatar.instructions : null,
    model: avatar ? avatar.model : null,
    roleModels: avatar ? avatar.roleModels : {},
  };
}

// ── artifact submission ────────────────────────────────────────────────────

export interface RelayArtifactPrecheck {
  run: AutomationRunRow;
  leg: RelayLegRow;
  relay: RelayRow;
}

/**
 * Validate that `leaseToken` is the live lease for a relay-bound run and that
 * its leg has not been scored yet. Throws AutomationRunNotFoundError,
 * LeaseConflictError, RelayValidationError or RelayConflictError.
 */
export function relayArtifactPrecheck(
  repo: Repository,
  workspaceId: string,
  runId: string,
  leaseToken: string,
  nowIso: string,
): RelayArtifactPrecheck {
  const run = automationRunByIdInWorkspace(repo, workspaceId, runId);
  if (!run) throw new AutomationRunNotFoundError();
  if (!run.relayLegId) throw new RelayValidationError("Run is not bound to a relay leg");

  const raw = repo.db
    .prepare("SELECT status, lease_token_hash, lease_expires_at FROM automation_runs WHERE id = ? AND workspace_id = ?")
    .get(runId, workspaceId) as Row | undefined;
  if (!raw) throw new AutomationRunNotFoundError();
  if (str(raw.status) !== "running") throw new LeaseConflictError("Run is not running under an active lease");
  const leaseTokenHash = nullableStr(raw.lease_token_hash);
  if (!leaseTokenHash) throw new LeaseConflictError("Run has no active lease");
  if (!safeEqualHex(sha256Hex(leaseToken), leaseTokenHash)) {
    throw new LeaseConflictError("Lease token does not match the active lease");
  }
  const leaseExpiresAt = nullableStr(raw.lease_expires_at);
  if (!leaseExpiresAt || leaseExpiresAt <= nowIso) throw new LeaseConflictError("Lease has expired");

  const leg = relayLegById(repo, workspaceId, run.relayLegId);
  if (!leg) throw new RelayValidationError("Relay leg not found for run");
  if (leg.runId !== run.id) throw new RelayValidationError("Relay leg does not match run");
  if (leg.status !== "queued" && leg.status !== "claimed" && leg.status !== "running") {
    throw new RelayConflictError("Relay leg already scored");
  }
  const relay = relayById(repo, workspaceId, leg.relayId);
  if (!relay) throw new RelayValidationError("Relay not found for leg");
  if (relay.status === "cancelled") throw new RelayConflictError("Relay is cancelled");
  return { run, leg, relay };
}

export interface RelayEvaluationInput {
  ok: boolean;
  score?: number;
  error?: string;
}

/**
 * Record a host evaluation for a submitted artifact: arbitrate best, append
 * events and advance the loop (target hit, max legs, budget park, or enqueue
 * the next leg from the updated best).
 */
export function recordRelayArtifact(
  repo: Repository,
  workspaceId: string,
  runId: string,
  leaseToken: string,
  candidate: string,
  evaluation: RelayEvaluationInput,
  nowIso: string,
  config?: AppConfig,
): RelayArtifactResult {
  return repo.transaction(() => {
    const pre = relayArtifactPrecheck(repo, workspaceId, runId, leaseToken, nowIso);
    const leg = pre.leg;
    let relay = pre.relay;
    const isSwarm = relay.mode === "swarm";
    const slot = isSwarm ? relaySlotByIndex(repo, workspaceId, relay.id, leg.slotIndex) : undefined;
    const sha256 = sha256Hex(candidate);
    const bytes = Buffer.byteLength(candidate, "utf8");

    let verdict: string;
    let accepted = false;
    let evaluatorOk = false;
    let scoreOut: number | null = null;

    if (evaluation.ok && typeof evaluation.score === "number" && Number.isFinite(evaluation.score)) {
      evaluatorOk = true;
      scoreOut = evaluation.score;
      let improved: boolean;
      if (!isSwarm) {
        improved = relay.bestScore === null ? true : improves(scoreOut, relay.bestScore, relay.direction);
      } else if (relay.bestScore === null || relay.bestArtifact === null) {
        improved = true;
      } else {
        const currentKey: RelayCandidateKey = {
          legId: relay.bestLegId ?? "",
          slotIndex: relay.bestSlotIndex ?? 0,
          score: relay.bestScore,
          artifactSha256: relay.bestSha256 ?? sha256Hex(relay.bestArtifact),
        };
        const candidateKey: RelayCandidateKey = {
          legId: leg.id,
          slotIndex: leg.slotIndex,
          score: scoreOut,
          artifactSha256: sha256,
        };
        improved = compareRelayCandidates(candidateKey, currentKey, relay.direction) < 0;
      }
      if (improved) {
        const previousScore = relay.bestScore;
        const previousArtifactSha256 = relay.bestSha256;
        repo.db
          .prepare(
            `UPDATE avatar_relay_legs
                SET status = 'promoted', result_score = ?, result_artifact = ?, result_sha256 = ?,
                    verdict = 'promoted', error = NULL, finished_at = ?, updated_at = ?
              WHERE id = ? AND workspace_id = ?`,
          )
          .run(scoreOut, candidate, sha256, nowIso, nowIso, leg.id, workspaceId);
        repo.db
          .prepare(
            `UPDATE avatar_relays
                SET best_score = ?, best_artifact = ?, best_sha256 = ?,
                    best_leg_id = ?, best_slot_index = ?, updated_at = ?
              WHERE id = ? AND workspace_id = ?`,
          )
          .run(
            scoreOut,
            candidate,
            sha256,
            leg.id,
            leg.slotIndex,
            nowIso,
            relay.id,
            workspaceId,
          );
        const scoredEvent: Record<string, unknown> = {
          legId: leg.id,
          legNumber: leg.legNumber,
          ok: true,
          score: scoreOut,
          verdict: "promoted",
          artifactSha256: sha256,
        };
        const promotedEvent: Record<string, unknown> = {
          legId: leg.id,
          legNumber: leg.legNumber,
          previousScore,
          score: scoreOut,
          previousArtifactSha256,
          artifactSha256: sha256,
        };
        if (isSwarm) {
          scoredEvent.slotIndex = leg.slotIndex;
          scoredEvent.tier = leg.tier;
          promotedEvent.slotIndex = leg.slotIndex;
          promotedEvent.tier = leg.tier;
        }
        appendRelayEvent(repo, relay.id, workspaceId, "relay_leg_scored", scoredEvent, nowIso);
        appendRelayEvent(repo, relay.id, workspaceId, "relay_best_promoted", promotedEvent, nowIso);
        verdict = "promoted";
        accepted = true;
      } else {
        repo.db
          .prepare(
            `UPDATE avatar_relay_legs
                SET status = 'rejected', result_score = ?, result_artifact = ?, result_sha256 = ?,
                    verdict = 'not_improved', error = NULL, finished_at = ?, updated_at = ?
              WHERE id = ? AND workspace_id = ?`,
          )
          .run(scoreOut, candidate, sha256, nowIso, nowIso, leg.id, workspaceId);
        const scoredEvent: Record<string, unknown> = {
          legId: leg.id,
          legNumber: leg.legNumber,
          ok: true,
          score: scoreOut,
          verdict: "not_improved",
          artifactSha256: sha256,
        };
        const rejectedEvent: Record<string, unknown> = {
          legId: leg.id,
          legNumber: leg.legNumber,
          score: scoreOut,
          bestScore: relay.bestScore,
          verdict: "not_improved",
        };
        if (isSwarm) {
          scoredEvent.slotIndex = leg.slotIndex;
          scoredEvent.tier = leg.tier;
          rejectedEvent.slotIndex = leg.slotIndex;
          rejectedEvent.tier = leg.tier;
        }
        appendRelayEvent(repo, relay.id, workspaceId, "relay_leg_scored", scoredEvent, nowIso);
        appendRelayEvent(repo, relay.id, workspaceId, "relay_leg_rejected", rejectedEvent, nowIso);
        verdict = "not_improved";
      }

      if (slot) {
        const slotImproved =
          slot.bestScore === null ||
          improves(scoreOut, slot.bestScore, slot.direction);
        const slotTargetHit =
          slot.targetScore !== null && hitsTarget(scoreOut, slot.targetScore, slot.direction);
        if (slotImproved) {
          repo.db
            .prepare(
              `UPDATE avatar_relay_slots
                  SET best_score = ?, best_artifact = ?, best_sha256 = ?, updated_at = ?
                WHERE id = ? AND workspace_id = ?`,
            )
            .run(scoreOut, candidate, sha256, nowIso, slot.id, workspaceId);
        }
        if (slotTargetHit) {
          repo.db
            .prepare(
              `UPDATE avatar_relay_slots
                  SET status = 'completed', updated_at = ?, finished_at = COALESCE(finished_at, ?)
                WHERE id = ? AND workspace_id = ?`,
            )
            .run(nowIso, nowIso, slot.id, workspaceId);
        }
      }
    } else {
      const error = (evaluation.error ?? "evaluator_error").slice(0, 300);
      repo.db
        .prepare(
          `UPDATE avatar_relay_legs
              SET status = 'failed', result_score = NULL, result_artifact = ?, result_sha256 = ?,
                  verdict = 'evaluator_error', error = ?, finished_at = ?, updated_at = ?
            WHERE id = ? AND workspace_id = ?`,
        )
        .run(candidate, sha256, error, nowIso, nowIso, leg.id, workspaceId);
      const scoredEvent: Record<string, unknown> = {
        legId: leg.id,
        legNumber: leg.legNumber,
        ok: false,
        score: null,
        verdict: "evaluator_error",
        artifactSha256: sha256,
      };
      const failedEvent: Record<string, unknown> = {
        legId: leg.id,
        legNumber: leg.legNumber,
        error,
      };
      if (isSwarm) {
        scoredEvent.slotIndex = leg.slotIndex;
        scoredEvent.tier = leg.tier;
        failedEvent.slotIndex = leg.slotIndex;
        failedEvent.tier = leg.tier;
      }
      appendRelayEvent(repo, relay.id, workspaceId, "relay_leg_scored", scoredEvent, nowIso);
      appendRelayEvent(repo, relay.id, workspaceId, "relay_leg_failed", failedEvent, nowIso);
      verdict = "evaluator_error";
      evaluatorOk = false;
      scoreOut = null;
    }

    relay = relayById(repo, workspaceId, relay.id) as RelayRow;
    let finalRelay = relay;
    let nextLegId: string | null = null;
    let nextLegIds: string[] = [];

    if (relay.status === "active") {
      const targetHit =
        relay.targetScore !== null &&
        relay.bestScore !== null &&
        hitsTarget(relay.bestScore, relay.targetScore, relay.direction);
      if (isSwarm) {
        if (targetHit) {
          cancelQueuedLegsTx(repo, workspaceId, relay.id, nowIso, leg.id);
          finalRelay = finishSwarmTx(repo, relay, "target_hit", nowIso);
        } else {
          const slots = listRelaySlots(repo, workspaceId, relay.id);
          const allSlotsDone =
            slots.length > 0 &&
            slots.every((candidate) => candidate.status === "completed" || candidate.status === "cancelled" || candidate.status === "failed");
          if (allSlotsDone) {
            cancelQueuedLegsTx(repo, workspaceId, relay.id, nowIso, leg.id);
            finalRelay = finishSwarmTx(repo, relay, "slot_targets", nowIso);
          } else {
            const filled = fillSwarmLegsTx(repo, relay, nowIso, { preferredSlotIndex: leg.slotIndex });
            finalRelay = filled.relay;
            nextLegIds = filled.enqueuedLegIds;
            nextLegId = filled.enqueuedLegIds[0] ?? null;
          }
        }
      } else if (targetHit) {
        repo.db
          .prepare("UPDATE avatar_relays SET status = 'target_hit', updated_at = ? WHERE id = ? AND workspace_id = ?")
          .run(nowIso, relay.id, workspaceId);
        appendRelayEvent(
          repo,
          relay.id,
          workspaceId,
          "relay_loop_completed",
          {
            reason: "target_hit",
            bestScore: relay.bestScore,
            bestArtifactSha256: relay.bestSha256,
            legs: relay.legsUsed,
            spentCents: relay.spentCents,
          },
          nowIso,
        );
        finalRelay = relayById(repo, workspaceId, relay.id) as RelayRow;
      } else {
        const enqueued = enqueueLegTx(repo, relay, nowIso, config);
        finalRelay = enqueued.relay;
        nextLegId = enqueued.leg ? enqueued.leg.id : null;
        nextLegIds = nextLegId ? [nextLegId] : [];
      }
    }

    let fanIn: RelayFanIn | null = null;
    if (isSwarm && (finalRelay.status === "completed" || finalRelay.status === "target_hit")) {
      const events = listRelayEvents(repo, workspaceId, finalRelay.id);
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index] as RelayEventRow;
        if (event.kind !== "relay_swarm_fanin" || typeof event.data !== "object" || event.data === null) continue;
        const data = event.data as Record<string, unknown>;
        fanIn = {
          winnerLegId: typeof data.winnerLegId === "string" ? data.winnerLegId : null,
          winnerSlotIndex: typeof data.winnerSlotIndex === "number" ? data.winnerSlotIndex : null,
          winnerScore: typeof data.winnerScore === "number" ? data.winnerScore : null,
          winnerArtifactSha256:
            typeof data.winnerArtifactSha256 === "string" ? data.winnerArtifactSha256 : null,
          candidateCount: typeof data.candidateCount === "number" ? data.candidateCount : 0,
        };
        break;
      }
    }

    return {
      artifact: { sha256, bytes },
      score: scoreOut,
      ok: evaluatorOk,
      verdict,
      accepted,
      bestScore: finalRelay.bestScore,
      relayStatus: finalRelay.status,
      nextLegId,
      nextLegIds,
      fanIn,
    };
  });
}

// ── spend settlement helpers (runner completion / failure) ────────────────

/** Commit the leg's in-flight spend reservation when its run succeeds. */
export function commitRelayLegSpendForRun(
  repo: Repository,
  config: AppConfig,
  workspaceId: string,
  legId: string,
  nowIso: string,
): { status: string } | null {
  const leg = relayLegById(repo, workspaceId, legId);
  if (!leg || !leg.spendReservationId) return null;
  const result = commitRelayLegSpend({
    repo,
    config,
    workspaceId,
    reservationId: leg.spendReservationId,
    legId: leg.id,
    now: new Date(nowIso),
  });
  return result ? { status: result.status } : null;
}

/**
 * Release a failed leg's in-flight reservation and return its budget to the
 * relay row exactly once (idempotent ledger release guards replay).
 */
export function releaseRelayLegSpendForRun(
  repo: Repository,
  config: AppConfig,
  workspaceId: string,
  legId: string,
  reason: string,
  nowIso: string,
): { released: boolean; reservationId: string | null } {
  const leg = relayLegById(repo, workspaceId, legId);
  if (!leg || !leg.spendReservationId) return { released: false, reservationId: null };
  const result = releaseRelayLegSpend({
    repo,
    config,
    workspaceId,
    reservationId: leg.spendReservationId,
    reason,
    now: new Date(nowIso),
  });
  if (!result || result.status !== "released") {
    return { released: false, reservationId: leg.spendReservationId };
  }
  if (!result.idempotent) {
    const relay = relayById(repo, workspaceId, leg.relayId);
    if (relay) {
      const spentCents = Math.max(0, relay.spentCents - relay.legBudgetCents);
      repo.db
        .prepare(
          "UPDATE avatar_relays SET spent_cents = ?, updated_at = ? WHERE id = ? AND workspace_id = ?",
        )
        .run(spentCents, nowIso, relay.id, workspaceId);
    }
  }
  return { released: true, reservationId: leg.spendReservationId };
}

/**
 * Move an approval-gated relay from `awaiting_approval` to `active` inside the
 * caller's transaction and dispatch its first leg(s). Returns null when the
 * relay is no longer awaiting approval (fail-closed for replayed approvals).
 */
export function startRelayAfterApprovalTx(
  repo: Repository,
  relay: RelayRow,
  approvalId: string,
  nowIso: string,
): { relay: RelayRow; legs: RelayLegRow[] } | null {
  const updated = repo.db
    .prepare(
      `UPDATE avatar_relays
          SET status = 'active', started_at = COALESCE(started_at, ?), updated_at = ?
        WHERE id = ? AND workspace_id = ? AND status = 'awaiting_approval'`,
    )
    .run(nowIso, nowIso, relay.id, relay.workspaceId);
  if (Number(updated.changes) !== 1) return null;
  appendRelayEvent(
    repo,
    relay.id,
    relay.workspaceId,
    "relay_started",
    { approvalId, mode: relay.mode, slotCount: relay.slotCount },
    nowIso,
  );
  const activeRelay = relayById(repo, relay.workspaceId, relay.id) as RelayRow;
  if (activeRelay.mode === "swarm") {
    const filled = fillSwarmLegsTx(repo, activeRelay, nowIso, { preferredSlotIndex: 0 });
    return { relay: filled.relay, legs: filled.legs };
  }
  const enqueued = enqueueLegTx(repo, activeRelay, nowIso);
  return { relay: enqueued.relay, legs: enqueued.leg ? [enqueued.leg] : [] };
}

/**
 * After an approved budget raise reactivates a parked swarm, fill lanes that
 * have no active leg again. Single-slot loops keep the P1 no-auto-enqueue rule.
 */
export function resumeSwarmAfterBudgetRaiseTx(
  repo: Repository,
  relay: RelayRow,
  nowIso: string,
): RelayRow {
  if (relay.mode !== "swarm" || relay.status !== "active") return relay;
  return fillSwarmLegsTx(repo, relay, nowIso, { preferredSlotIndex: 0 }).relay;
}
