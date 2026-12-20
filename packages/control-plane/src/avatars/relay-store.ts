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

export type RelayStatus = "active" | "target_hit" | "completed" | "parked" | "failed" | "cancelled";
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
export const RELAY_MAX_LEGS_LIMIT = 100;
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
  budgetCents: number;
  spentCents: number;
  legBudgetCents: number;
  maxLegs: number;
  legsUsed: number;
  status: RelayStatus;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RelayLegRow {
  id: string;
  relayId: string;
  workspaceId: string;
  legNumber: number;
  slotIndex: number;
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
  goalPrompt: string;
  direction: RelayDirection;
  targetScore: number | null;
  baseScore: number | null;
  baseArtifact: { filename: string; content: string; sha256: string } | null;
  avatarId: string | null;
  artifactPath: string;
  instructions: string | null;
  model: string | null;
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
    budgetCents: num(row.budget_cents),
    spentCents: num(row.spent_cents),
    legBudgetCents: num(row.leg_budget_cents),
    maxLegs: num(row.max_legs),
    legsUsed: num(row.legs_used),
    status: str(row.status) as RelayStatus,
    createdBy: nullableStr(row.created_by),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function toLeg(row: Row): RelayLegRow {
  return {
    id: str(row.id),
    relayId: str(row.relay_id),
    workspaceId: str(row.workspace_id),
    legNumber: num(row.leg_number),
    slotIndex: num(row.slot_index),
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
    budgetCents: row.budgetCents,
    spentCents: row.spentCents,
    legBudgetCents: row.legBudgetCents,
    maxLegs: row.maxLegs,
    legsUsed: row.legsUsed,
    status: row.status,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function relayLegDto(row: RelayLegRow): Record<string, unknown> {
  return {
    id: row.id,
    relayId: row.relayId,
    workspaceId: row.workspaceId,
    legNumber: row.legNumber,
    slotIndex: row.slotIndex,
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
}

/** Create a relay loop, its hidden backing automation and its first leg. */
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
  const nowIso = input.nowIso;
  const seedSha = sha256Hex(input.seedArtifact);
  return repo.transaction(() => {
    repo.db
      .prepare(
        `INSERT INTO avatar_relays
           (id, workspace_id, avatar_id, name, goal_prompt, direction,
            evaluator_cmd, evaluator_args_json, artifact_path,
            target_score, best_score, best_artifact, best_sha256,
            budget_cents, spent_cents, leg_budget_cents, max_legs, legs_used,
            status, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, 'active', ?, ?, ?)`,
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
        input.createdBy,
        nowIso,
        nowIso,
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
      },
      nowIso,
    );

    const relay = relayById(repo, input.workspaceId, input.id) as RelayRow;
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

    const queued = repo.db
      .prepare(
        "SELECT id, run_id, spend_reservation_id FROM avatar_relay_legs WHERE relay_id = ? AND workspace_id = ? AND status = 'queued'",
      )
      .all(relay.id, workspaceId) as Row[];
    const cancelledLegIds: string[] = [];
    const releasedReservationIds: string[] = [];
    let releasedCents = 0;
    for (const row of queued) {
      const legId = str(row.id);
      const runId = nullableStr(row.run_id);
      const reservationId = nullableStr(row.spend_reservation_id);
      cancelledLegIds.push(legId);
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
            SET best_score = ?, best_artifact = ?, best_sha256 = ?, updated_at = ?
          WHERE id = ? AND workspace_id = ?`,
      )
      .run(leg.resultScore, leg.resultArtifact, artifactSha256, nowIso, relay.id, workspaceId);
    appendRelayEvent(
      repo,
      relay.id,
      workspaceId,
      "relay_leg_promoted",
      {
        legId: leg.id,
        legNumber: leg.legNumber,
        score: leg.resultScore,
        previousBestScore,
        reason: trimmedReason,
      },
      nowIso,
    );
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
    goalPrompt: relay.goalPrompt,
    direction: relay.direction,
    targetScore: leg.targetScore,
    baseScore: leg.baseScore,
    baseArtifact,
    avatarId: relay.avatarId,
    artifactPath: relay.artifactPath,
    instructions: avatar ? avatar.instructions : null,
    model: avatar ? avatar.model : null,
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
    const sha256 = sha256Hex(candidate);
    const bytes = Buffer.byteLength(candidate, "utf8");

    let verdict: string;
    let accepted = false;
    let evaluatorOk = false;
    let scoreOut: number | null = null;

    if (evaluation.ok && typeof evaluation.score === "number" && Number.isFinite(evaluation.score)) {
      evaluatorOk = true;
      scoreOut = evaluation.score;
      const improved = relay.bestScore === null ? true : improves(scoreOut, relay.bestScore, relay.direction);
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
                SET best_score = ?, best_artifact = ?, best_sha256 = ?, updated_at = ?
              WHERE id = ? AND workspace_id = ?`,
          )
          .run(scoreOut, candidate, sha256, nowIso, relay.id, workspaceId);
        appendRelayEvent(
          repo,
          relay.id,
          workspaceId,
          "relay_leg_scored",
          {
            legId: leg.id,
            legNumber: leg.legNumber,
            ok: true,
            score: scoreOut,
            verdict: "promoted",
            artifactSha256: sha256,
          },
          nowIso,
        );
        appendRelayEvent(
          repo,
          relay.id,
          workspaceId,
          "relay_best_promoted",
          {
            legId: leg.id,
            legNumber: leg.legNumber,
            previousScore,
            score: scoreOut,
            previousArtifactSha256,
            artifactSha256: sha256,
          },
          nowIso,
        );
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
        appendRelayEvent(
          repo,
          relay.id,
          workspaceId,
          "relay_leg_scored",
          {
            legId: leg.id,
            legNumber: leg.legNumber,
            ok: true,
            score: scoreOut,
            verdict: "not_improved",
            artifactSha256: sha256,
          },
          nowIso,
        );
        appendRelayEvent(
          repo,
          relay.id,
          workspaceId,
          "relay_leg_rejected",
          {
            legId: leg.id,
            legNumber: leg.legNumber,
            score: scoreOut,
            bestScore: relay.bestScore,
            verdict: "not_improved",
          },
          nowIso,
        );
        verdict = "not_improved";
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
      appendRelayEvent(
        repo,
        relay.id,
        workspaceId,
        "relay_leg_scored",
        {
          legId: leg.id,
          legNumber: leg.legNumber,
          ok: false,
          score: null,
          verdict: "evaluator_error",
          artifactSha256: sha256,
        },
        nowIso,
      );
      appendRelayEvent(
        repo,
        relay.id,
        workspaceId,
        "relay_leg_failed",
        { legId: leg.id, legNumber: leg.legNumber, error },
        nowIso,
      );
      verdict = "evaluator_error";
      evaluatorOk = false;
      scoreOut = null;
    }

    relay = relayById(repo, workspaceId, relay.id) as RelayRow;
    let finalRelay = relay;
    let nextLegId: string | null = null;

    if (relay.status === "active") {
      if (
        relay.targetScore !== null &&
        relay.bestScore !== null &&
        hitsTarget(relay.bestScore, relay.targetScore, relay.direction)
      ) {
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
