/**
 * Red-team campaign orchestrator.
 *
 * A campaign runs the fixed loop
 *
 *   find -> prove -> gate -> attack -> heal -> re-attack -> learn
 *
 * over an injectable stage interface. The orchestrator owns ordering, campaign
 * state, budgets and evidence; it has no attack engine of its own. Adapters
 * (wired in later PRs, or the AppSec fixture campaign in `fixture-campaign.ts`)
 * do the work and report artifacts by digest.
 *
 * Every executed stage transition emits one canonical `dirgha.receipt/v1`
 * receipt (kind `redteam.campaign`) whose payload chains the previous
 * receipt's digest. Campaign state is persisted after every stage, budgets
 * halt the campaign with a named reason, and any stage error halts it
 * fail-closed. A campaign is bound to a signed scope (see `scope.ts`); an
 * unsigned, expired or out-of-scope target never starts a stage.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  canonicalizeJcs,
  sha256Hex,
  type CryptoKeyInput,
} from "../receipts/canonical.js";
import { isRecord } from "../receipts/canonical.js";
import {
  signReceipt,
  verifyReceipt,
  type SignatureVerifier,
} from "../receipts/receipt.js";
import type {
  CanonicalReceipt,
  ReceiptVerification,
} from "../receipts/schema.js";
import type { ReceiptKeyResolverInput } from "../receipts/trust-store.js";
import {
  appendScopeLedgerEntry,
  verifyRedTeamScope,
  type RedTeamScope,
  type ScopeTarget,
  type SignedRedTeamScope,
} from "./scope.js";

/** The loop, in the only order the orchestrator runs it. */
export const CAMPAIGN_STAGES = [
  "find",
  "prove",
  "gate",
  "attack",
  "heal",
  "re-attack",
  "learn",
] as const;

export type CampaignStageId = (typeof CAMPAIGN_STAGES)[number];

export const CAMPAIGN_RECEIPT_SCHEMA = "dirgha.redteam.campaign-receipt/1" as const;
export const CAMPAIGN_STATE_SCHEMA = "dirgha.redteam.campaign-state/1" as const;
export const CAMPAIGN_RECEIPT_KIND = "redteam.campaign" as const;

export const CAMPAIGN_ID_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/;

export type CampaignStageStatus = "completed" | "not_attempted" | "skipped" | "failed";

export type CampaignStatus = "running" | "completed" | "partial" | "halted" | "failed";

export interface CampaignArtifact {
  /** Stable artifact name inside the campaign, e.g. `appsec-evidence-auth_required`. */
  id: string;
  /** SHA-256 of the artifact bytes, 64 lowercase hex characters. */
  sha256: string;
  mediaType?: string;
  /** Local path for the operator; the digest is the authority. */
  path?: string;
}

export interface CampaignStageOutcome {
  status: CampaignStageStatus;
  summary?: string;
  reason?: string;
  artifacts?: readonly CampaignArtifact[];
  /** Work units consumed by the stage; defaults to 1 when completed, else 0. */
  iterations?: number;
  /** Spend in USD attributed to the stage. */
  costUsd?: number;
}

export interface CampaignStageContext {
  campaignId: string;
  scope: RedTeamScope;
  stage: CampaignStageId;
  /** Zero-based index of this stage transition in the campaign. */
  seq: number;
  /** Campaign output directory; adapters write their own subdirectories. */
  outputDir: string;
  now: Date;
}

export interface CampaignStage {
  id: CampaignStageId;
  run(context: CampaignStageContext): Promise<CampaignStageOutcome>;
}

export interface CampaignBudgets {
  maxIterations: number;
  maxSpendUsd: number;
  maxWallClockSeconds?: number;
}

export interface CampaignStageRecord {
  stage: CampaignStageId;
  status: CampaignStageStatus;
  receiptSha256: string;
  summary?: string;
  reason?: string;
  iterations: number;
  costUsd: number;
}

export interface CampaignState {
  schema: typeof CAMPAIGN_STATE_SCHEMA;
  campaignId: string;
  scopeId: string;
  scopeReceiptSha256: string;
  status: CampaignStatus;
  haltReason?: string;
  budgets: CampaignBudgets;
  usage: {
    iterations: number;
    spendUsd: number;
    wallClockMs: number;
  };
  headReceiptSha256: string | null;
  stages: CampaignStageRecord[];
}

export interface CampaignReceiptPayload {
  schema: typeof CAMPAIGN_RECEIPT_SCHEMA;
  campaign_id: string;
  scope_id: string;
  scope_receipt_sha256: string;
  stage: CampaignStageId;
  seq: number;
  status: CampaignStageStatus;
  summary?: string;
  reason?: string;
  started_at: string;
  finished_at: string;
  prev_receipt_sha256: string | null;
  artifacts: Array<{ id: string; sha256: string; media_type?: string; path?: string }>;
  usage: { iterations: number; cost_usd: number };
}

export interface CampaignSigner {
  privateKey: CryptoKeyInput;
  keyId: string;
}

export interface RunCampaignOptions {
  campaignId: string;
  /** Signed scope envelope; verified before anything runs. */
  signedScope: SignedRedTeamScope;
  /** Stage adapters. A missing stage is recorded honestly as not_attempted. */
  stages: readonly CampaignStage[];
  outputDir: string;
  signer: CampaignSigner;
  /** Material used to verify the signed scope (public key, resolver or verifier). */
  scopeVerification?: {
    publicKey?: CryptoKeyInput;
    keyResolver?: ReceiptKeyResolverInput | null;
    signatureVerifier?: SignatureVerifier;
  };
  /** Optional tighter budgets; the signed scope caps are always ceilings. */
  budgets?: Partial<CampaignBudgets>;
  /** Requested target; must be inside the signed scope. */
  target?: ScopeTarget;
  /** When set, the signed scope is appended to this hash-chained ledger first. */
  scopeLedgerPath?: string;
  /** Clock injection for tests. */
  now?: () => Date;
  /** Receipt nonce injection for tests; must be >= 16 characters. */
  nonce?: (seq: number) => string;
}

export interface CampaignRunSuccess {
  ok: true;
  refused: false;
  campaignId: string;
  status: "completed" | "partial" | "halted";
  haltReason?: string;
  outputDir: string;
  statePath: string;
  receiptsPath: string;
  receipts: number;
  headReceiptSha256: string | null;
}

export interface CampaignRunRefused {
  ok: false;
  refused: true;
  reason: string;
}

export interface CampaignRunFailed {
  ok: false;
  refused: false;
  campaignId: string;
  reason: string;
  haltReason?: string;
  outputDir: string;
  statePath: string;
  receiptsPath: string;
  receipts: number;
  headReceiptSha256: string | null;
}

export type RunCampaignResult = CampaignRunSuccess | CampaignRunRefused | CampaignRunFailed;

export const CAMPAIGN_SCOPE_FILE = "scope.json" as const;
export const CAMPAIGN_STATE_FILE = "state.json" as const;
export const CAMPAIGN_RECEIPTS_FILE = "receipts.jsonl" as const;

const HEX64_RE = /^[0-9a-f]{64}$/;
const STAGE_STATUSES: readonly CampaignStageStatus[] = [
  "completed",
  "not_attempted",
  "skipped",
  "failed",
];

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Digest of one canonical receipt; this is what the chain links. */
export function campaignReceiptDigest(receipt: CanonicalReceipt): string {
  return sha256Hex(canonicalizeJcs(receipt));
}

function isStageId(value: unknown): value is CampaignStageId {
  return typeof value === "string" && (CAMPAIGN_STAGES as readonly string[]).includes(value);
}

function normalizeArtifacts(raw: unknown): CampaignArtifact[] | string {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return "artifacts_malformed";
  const artifacts: CampaignArtifact[] = [];
  for (const item of raw) {
    if (!isRecord(item)) return "artifact_malformed";
    if (typeof item.id !== "string" || item.id.length === 0) return "artifact_id_invalid";
    if (typeof item.sha256 !== "string" || !HEX64_RE.test(item.sha256)) {
      return `artifact_digest_invalid:${item.id}`;
    }
    if (item.mediaType !== undefined && typeof item.mediaType !== "string") {
      return `artifact_media_type_invalid:${item.id}`;
    }
    if (item.path !== undefined && typeof item.path !== "string") {
      return `artifact_path_invalid:${item.id}`;
    }
    artifacts.push({
      id: item.id,
      sha256: item.sha256,
      ...(item.mediaType !== undefined ? { mediaType: item.mediaType } : {}),
      ...(item.path !== undefined ? { path: item.path } : {}),
    });
  }
  return artifacts;
}

/** Validate an adapter outcome; any malformed field fails the stage closed. */
function normalizeOutcome(raw: unknown): CampaignStageOutcome | string {
  if (!isRecord(raw)) return "outcome_malformed";
  if (!STAGE_STATUSES.includes(raw.status as CampaignStageStatus)) {
    return "outcome_status_invalid";
  }
  const status = raw.status as CampaignStageStatus;
  const artifacts = normalizeArtifacts(raw.artifacts);
  if (typeof artifacts === "string") return artifacts;
  let iterations = raw.iterations;
  if (iterations === undefined) iterations = status === "completed" ? 1 : 0;
  if (!Number.isSafeInteger(iterations) || (iterations as number) < 0) {
    return "outcome_iterations_invalid";
  }
  const costUsd = raw.costUsd ?? 0;
  if (typeof costUsd !== "number" || !Number.isFinite(costUsd) || costUsd < 0) {
    return "outcome_cost_invalid";
  }
  if (raw.summary !== undefined && typeof raw.summary !== "string") return "outcome_summary_invalid";
  if (raw.reason !== undefined && typeof raw.reason !== "string") return "outcome_reason_invalid";
  return {
    status,
    ...(raw.summary !== undefined ? { summary: raw.summary } : {}),
    ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
    artifacts,
    iterations: iterations as number,
    costUsd,
  };
}

function resolveBudgets(
  caps: RedTeamScope["caps"],
  explicit: Partial<CampaignBudgets> | undefined,
): CampaignBudgets | string {
  const budgets: CampaignBudgets = {
    maxIterations: caps.iterations,
    maxSpendUsd: caps.spend_usd,
    ...(caps.wall_clock_seconds !== undefined
      ? { maxWallClockSeconds: caps.wall_clock_seconds }
      : {}),
  };
  if (explicit === undefined) return budgets;
  if (!isRecord(explicit)) return "invalid_budget";
  if (explicit.maxIterations !== undefined) {
    if (!Number.isSafeInteger(explicit.maxIterations) || explicit.maxIterations <= 0) {
      return "invalid_budget:maxIterations";
    }
    budgets.maxIterations = Math.min(budgets.maxIterations, explicit.maxIterations);
  }
  if (explicit.maxSpendUsd !== undefined) {
    if (typeof explicit.maxSpendUsd !== "number" || !Number.isFinite(explicit.maxSpendUsd) || explicit.maxSpendUsd < 0) {
      return "invalid_budget:maxSpendUsd";
    }
    budgets.maxSpendUsd = Math.min(budgets.maxSpendUsd, explicit.maxSpendUsd);
  }
  if (explicit.maxWallClockSeconds !== undefined) {
    if (
      typeof explicit.maxWallClockSeconds !== "number" ||
      !Number.isFinite(explicit.maxWallClockSeconds) ||
      explicit.maxWallClockSeconds <= 0
    ) {
      return "invalid_budget:maxWallClockSeconds";
    }
    budgets.maxWallClockSeconds =
      budgets.maxWallClockSeconds === undefined
        ? explicit.maxWallClockSeconds
        : Math.min(budgets.maxWallClockSeconds, explicit.maxWallClockSeconds);
  }
  return budgets;
}

function budgetHaltReason(
  state: CampaignState,
  afterStage: boolean,
): string | null {
  const { usage, budgets } = state;
  if (!afterStage) {
    if (usage.iterations >= budgets.maxIterations) return "budget_exhausted:iterations";
    if (budgets.maxSpendUsd > 0 && usage.spendUsd >= budgets.maxSpendUsd) {
      return "budget_exhausted:spend";
    }
    if (
      budgets.maxWallClockSeconds !== undefined &&
      usage.wallClockMs >= budgets.maxWallClockSeconds * 1000
    ) {
      return "budget_exhausted:wall_clock";
    }
    return null;
  }
  // A stage may overshoot by its own cost; halt immediately after it.
  if (usage.spendUsd > budgets.maxSpendUsd) return "budget_exhausted:spend";
  return null;
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, path);
}

function buildReceiptPayload(input: {
  campaignId: string;
  scopeId: string;
  scopeReceiptSha256: string;
  stage: CampaignStageId;
  seq: number;
  outcome: CampaignStageOutcome;
  startedAt: string;
  finishedAt: string;
  prevReceiptSha256: string | null;
}): CampaignReceiptPayload {
  const outcome = input.outcome;
  return {
    schema: CAMPAIGN_RECEIPT_SCHEMA,
    campaign_id: input.campaignId,
    scope_id: input.scopeId,
    scope_receipt_sha256: input.scopeReceiptSha256,
    stage: input.stage,
    seq: input.seq,
    status: outcome.status,
    ...(outcome.summary !== undefined ? { summary: outcome.summary } : {}),
    ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
    started_at: input.startedAt,
    finished_at: input.finishedAt,
    prev_receipt_sha256: input.prevReceiptSha256,
    artifacts: (outcome.artifacts ?? []).map((artifact) => ({
      id: artifact.id,
      sha256: artifact.sha256,
      ...(artifact.mediaType !== undefined ? { media_type: artifact.mediaType } : {}),
      ...(artifact.path !== undefined ? { path: artifact.path } : {}),
    })),
    usage: {
      iterations: outcome.iterations ?? 0,
      cost_usd: outcome.costUsd ?? 0,
    },
  };
}

interface PersistedCampaign {
  state: CampaignState;
  receipts: CanonicalReceipt[];
  receiptsPath: string;
}

function runFailure(
  persisted: PersistedCampaign,
  campaignId: string,
  reason: string,
  outputDir: string,
): CampaignRunFailed {
  return {
    ok: false,
    refused: false,
    campaignId,
    reason,
    ...(persisted.state.haltReason !== undefined
      ? { haltReason: persisted.state.haltReason }
      : {}),
    outputDir,
    statePath: join(outputDir, CAMPAIGN_STATE_FILE),
    receiptsPath: persisted.receiptsPath,
    receipts: persisted.receipts.length,
    headReceiptSha256: persisted.state.headReceiptSha256,
  };
}

/**
 * Run one campaign under a signed scope.
 *
 * Refuses (writes nothing) when the scope does not verify, a requested target
 * is out of scope, an adapter id is unknown or duplicated, or a budget is
 * malformed. Once running, every stage transition is receipted; a stage error
 * or an exhausted budget halts the campaign with a recorded reason.
 */
export async function runCampaign(options: RunCampaignOptions): Promise<RunCampaignResult> {
  if (!CAMPAIGN_ID_RE.test(options.campaignId)) {
    return { ok: false, refused: true, reason: "campaign_id_invalid" };
  }
  const now = options.now ?? (() => new Date());
  const startedAt = now();

  const scope = verifyRedTeamScope(options.signedScope, {
    ...(options.scopeVerification ?? {}),
    now: startedAt,
    ...(options.target !== undefined ? { target: options.target } : {}),
  });
  if (!scope.ok) return { ok: false, refused: true, reason: scope.reason };

  const stageById = new Map<CampaignStageId, CampaignStage>();
  for (const stage of options.stages) {
    if (!isRecord(stage) || !isStageId(stage.id) || typeof stage.run !== "function") {
      return { ok: false, refused: true, reason: `stage_adapter_invalid:${String(stage?.id)}` };
    }
    if (stageById.has(stage.id)) {
      return { ok: false, refused: true, reason: `stage_adapter_duplicate:${stage.id}` };
    }
    stageById.set(stage.id, stage);
  }

  const budgets = resolveBudgets(scope.scope.caps, options.budgets);
  if (typeof budgets === "string") return { ok: false, refused: true, reason: budgets };

  const outputDir = options.outputDir;
  const statePath = join(outputDir, CAMPAIGN_STATE_FILE);
  const receiptsPath = join(outputDir, CAMPAIGN_RECEIPTS_FILE);

  try {
    await mkdir(outputDir, { recursive: true, mode: 0o700 });
    await writeJsonAtomic(join(outputDir, CAMPAIGN_SCOPE_FILE), options.signedScope);
    if (options.scopeLedgerPath !== undefined) {
      try {
        await appendScopeLedgerEntry({
          ledgerPath: options.scopeLedgerPath,
          signedScope: options.signedScope,
          ...(options.scopeVerification?.publicKey !== undefined
            ? { publicKey: options.scopeVerification.publicKey }
            : {}),
          ...(options.scopeVerification?.keyResolver !== undefined
            ? { keyResolver: options.scopeVerification.keyResolver }
            : {}),
          ...(options.scopeVerification?.signatureVerifier !== undefined
            ? { signatureVerifier: options.scopeVerification.signatureVerifier }
            : {}),
        });
      } catch (err) {
        return {
          ok: false,
          refused: true,
          reason: `scope_ledger_append_failed:${errorMessage(err)}`,
        };
      }
    }
  } catch (err) {
    return { ok: false, refused: true, reason: `campaign_output_unwritable:${errorMessage(err)}` };
  }

  const state: CampaignState = {
    schema: CAMPAIGN_STATE_SCHEMA,
    campaignId: options.campaignId,
    scopeId: scope.scope.scope_id,
    scopeReceiptSha256: scope.receiptSha256,
    status: "running",
    budgets,
    usage: { iterations: 0, spendUsd: 0, wallClockMs: 0 },
    headReceiptSha256: null,
    stages: [],
  };
  const persisted: PersistedCampaign = { state, receipts: [], receiptsPath };

  const appendReceipt = async (receipt: CanonicalReceipt): Promise<void> => {
    await appendFile(receiptsPath, `${canonicalizeJcs(receipt)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    persisted.receipts.push(receipt);
  };

  const halt = async (reason: string, status: CampaignStatus): Promise<void> => {
    state.status = status;
    state.haltReason = reason;
    await writeJsonAtomic(statePath, state);
  };

  try {
    for (const stageId of CAMPAIGN_STAGES) {
      const preHalt = budgetHaltReason(state, false);
      if (preHalt !== null) {
        await halt(preHalt, "halted");
        return {
          ok: true,
          refused: false,
          campaignId: options.campaignId,
          status: "halted",
          haltReason: preHalt,
          outputDir,
          statePath,
          receiptsPath,
          receipts: persisted.receipts.length,
          headReceiptSha256: state.headReceiptSha256,
        };
      }

      const stageStarted = now();
      const adapter = stageById.get(stageId);
      let outcome: CampaignStageOutcome;
      if (adapter === undefined) {
        outcome = { status: "not_attempted", reason: "adapter_not_wired", iterations: 0 };
      } else {
        try {
          const raw = await adapter.run({
            campaignId: options.campaignId,
            scope: scope.scope,
            stage: stageId,
            seq: state.stages.length,
            outputDir,
            now: stageStarted,
          });
          const normalized = normalizeOutcome(raw);
          if (typeof normalized === "string") {
            outcome = { status: "failed", reason: normalized, iterations: 0 };
          } else {
            outcome = normalized;
          }
        } catch (err) {
          outcome = { status: "failed", reason: `stage_error:${errorMessage(err)}`, iterations: 0 };
        }
      }
      const stageFinished = now();
      const wallDeltaMs = Math.max(0, stageFinished.getTime() - stageStarted.getTime());

      const payload = buildReceiptPayload({
        campaignId: options.campaignId,
        scopeId: state.scopeId,
        scopeReceiptSha256: state.scopeReceiptSha256,
        stage: stageId,
        seq: state.stages.length,
        outcome,
        startedAt: stageStarted.toISOString(),
        finishedAt: stageFinished.toISOString(),
        prevReceiptSha256: state.headReceiptSha256,
      });
      const receipt = signReceipt(payload as unknown as Record<string, unknown>, options.signer.privateKey, {
        keyId: options.signer.keyId,
        kind: CAMPAIGN_RECEIPT_KIND,
        issuedAt: stageFinished.toISOString(),
        ...(options.nonce !== undefined ? { nonce: options.nonce(state.stages.length) } : {}),
      });
      await appendReceipt(receipt);

      const digest = campaignReceiptDigest(receipt);
      const iterations = outcome.iterations ?? 0;
      const costUsd = outcome.costUsd ?? 0;
      state.usage.iterations += iterations;
      state.usage.spendUsd += costUsd;
      state.usage.wallClockMs += wallDeltaMs;
      state.headReceiptSha256 = digest;
      state.stages.push({
        stage: stageId,
        status: outcome.status,
        receiptSha256: digest,
        ...(outcome.summary !== undefined ? { summary: outcome.summary } : {}),
        ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
        iterations,
        costUsd,
      });

      if (outcome.status === "failed") {
        await halt(`stage_failed:${stageId}:${outcome.reason ?? "unknown"}`, "failed");
        return runFailure(
          persisted,
          options.campaignId,
          `stage_failed:${stageId}:${outcome.reason ?? "unknown"}`,
          outputDir,
        );
      }

      const postHalt = budgetHaltReason(state, true);
      if (postHalt !== null) {
        await halt(postHalt, "halted");
        return {
          ok: true,
          refused: false,
          campaignId: options.campaignId,
          status: "halted",
          haltReason: postHalt,
          outputDir,
          statePath,
          receiptsPath,
          receipts: persisted.receipts.length,
          headReceiptSha256: state.headReceiptSha256,
        };
      }

      await writeJsonAtomic(statePath, state);
    }

    const incomplete = state.stages.some((record) => record.status !== "completed");
    state.status = incomplete ? "partial" : "completed";
    await writeJsonAtomic(statePath, state);
    return {
      ok: true,
      refused: false,
      campaignId: options.campaignId,
      status: state.status === "completed" ? "completed" : "partial",
      outputDir,
      statePath,
      receiptsPath,
      receipts: persisted.receipts.length,
      headReceiptSha256: state.headReceiptSha256,
    };
  } catch (err) {
    try {
      await halt(`campaign_io_failed:${errorMessage(err)}`, "failed");
    } catch {
      // The original failure is the one worth reporting.
    }
    return runFailure(
      persisted,
      options.campaignId,
      `campaign_io_failed:${errorMessage(err)}`,
      outputDir,
    );
  }
}

// ---------------------------------------------------------------------------
// Offline artifact verification
// ---------------------------------------------------------------------------

export interface VerifyCampaignArtifactOptions {
  publicKey?: CryptoKeyInput;
  keyResolver?: ReceiptKeyResolverInput | null;
  signatureVerifier?: SignatureVerifier;
  /** When supplied, the scope expiry is checked against this clock. */
  now?: Date;
}

export interface CampaignArtifactVerification {
  ok: boolean;
  errors: string[];
  campaignId: string | null;
  status: CampaignStatus | null;
  receipts: number;
  headReceiptSha256: string | null;
  stages: CampaignStageId[];
}

/**
 * Verify a persisted campaign offline: the signed scope, every campaign
 * receipt's signature and payload, the digest chain, and state/head
 * agreement. One changed byte in any receipt or in the state fails it.
 */
export async function verifyCampaignArtifact(
  outputDir: string,
  options: VerifyCampaignArtifactOptions = {},
): Promise<CampaignArtifactVerification> {
  const errors: string[] = [];
  const result: CampaignArtifactVerification = {
    ok: false,
    errors,
    campaignId: null,
    status: null,
    receipts: 0,
    headReceiptSha256: null,
    stages: [],
  };

  let signedScope: unknown;
  let state: unknown;
  let receiptsText: string;
  try {
    signedScope = JSON.parse(await readFile(join(outputDir, CAMPAIGN_SCOPE_FILE), "utf8"));
    state = JSON.parse(await readFile(join(outputDir, CAMPAIGN_STATE_FILE), "utf8"));
    receiptsText = await readFile(join(outputDir, CAMPAIGN_RECEIPTS_FILE), "utf8");
  } catch (err) {
    errors.push(`artifact_unreadable:${errorMessage(err)}`);
    return result;
  }

  const scope = verifyRedTeamScope(signedScope, {
    ...(options.publicKey !== undefined ? { publicKey: options.publicKey } : {}),
    ...(options.keyResolver !== undefined ? { keyResolver: options.keyResolver } : {}),
    ...(options.signatureVerifier !== undefined
      ? { signatureVerifier: options.signatureVerifier }
      : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  if (!scope.ok) errors.push(`scope:${scope.reason}`);

  if (!isRecord(state) || state.schema !== CAMPAIGN_STATE_SCHEMA) {
    errors.push("state_schema_unsupported");
    return result;
  }
  if (typeof state.campaignId !== "string" || !CAMPAIGN_ID_RE.test(state.campaignId)) {
    errors.push("state_campaign_id_invalid");
  } else {
    result.campaignId = state.campaignId;
  }
  if (
    typeof state.status !== "string" ||
    !["running", "completed", "partial", "halted", "failed"].includes(state.status)
  ) {
    errors.push("state_status_invalid");
  } else {
    result.status = state.status as CampaignStatus;
  }
  if (!Array.isArray(state.stages)) {
    errors.push("state_stages_malformed");
    return result;
  }
  if (!isRecord(state.usage)) errors.push("state_usage_malformed");
  if (typeof state.scopeReceiptSha256 !== "string" || !HEX64_RE.test(state.scopeReceiptSha256)) {
    errors.push("state_scope_binding_invalid");
  }

  const lines = receiptsText.split(/\r?\n/).filter((line) => line.trim().length > 0);
  let prevDigest: string | null = null;
  let iterations = 0;
  let spendUsd = 0;
  for (let index = 0; index < lines.length; index += 1) {
    let receipt: unknown;
    try {
      receipt = JSON.parse(lines[index]!);
    } catch {
      errors.push(`receipt[${index}]: malformed json`);
      prevDigest = null;
      continue;
    }
    if (!isRecord(receipt)) {
      errors.push(`receipt[${index}]: not an object`);
      prevDigest = null;
      continue;
    }
    const verified: ReceiptVerification = verifyReceipt(receipt, {
      ...(options.publicKey !== undefined ? { publicKey: options.publicKey } : {}),
      ...(options.keyResolver !== undefined ? { keyResolver: options.keyResolver } : {}),
      ...(options.signatureVerifier !== undefined
        ? { signatureVerifier: options.signatureVerifier }
        : {}),
    });
    if (!verified.ok) errors.push(`receipt[${index}]: ${verified.reason}`);
    else if (verified.state !== "verified") errors.push(`receipt[${index}]: ${verified.state}`);
    if (receipt.kind !== CAMPAIGN_RECEIPT_KIND) {
      errors.push(`receipt[${index}]: kind mismatch`);
    }
    const payload = receipt.payload;
    if (!isRecord(payload) || payload.schema !== CAMPAIGN_RECEIPT_SCHEMA) {
      errors.push(`receipt[${index}]: payload schema unsupported`);
    } else {
      if (payload.seq !== index) errors.push(`receipt[${index}]: seq mismatch`);
      if (payload.prev_receipt_sha256 !== prevDigest) {
        errors.push(`receipt[${index}]: prev digest mismatch`);
      }
      if (payload.campaign_id !== state.campaignId) {
        errors.push(`receipt[${index}]: campaign id mismatch`);
      }
      if (scope.ok && payload.scope_receipt_sha256 !== scope.receiptSha256) {
        errors.push(`receipt[${index}]: scope binding mismatch`);
      }
      if (scope.ok && payload.scope_id !== scope.scope.scope_id) {
        errors.push(`receipt[${index}]: scope id mismatch`);
      }
      if (!isStageId(payload.stage)) errors.push(`receipt[${index}]: stage invalid`);
      if (!STAGE_STATUSES.includes(payload.status as CampaignStageStatus)) {
        errors.push(`receipt[${index}]: status invalid`);
      }
      if (isRecord(payload.usage)) {
        const receiptIterations = payload.usage.iterations;
        const receiptCost = payload.usage.cost_usd;
        if (typeof receiptIterations !== "number" || !Number.isSafeInteger(receiptIterations) || receiptIterations < 0) {
          errors.push(`receipt[${index}]: usage iterations invalid`);
        } else {
          iterations += receiptIterations;
        }
        if (typeof receiptCost !== "number" || !Number.isFinite(receiptCost) || receiptCost < 0) {
          errors.push(`receipt[${index}]: usage cost invalid`);
        } else {
          spendUsd += receiptCost;
        }
      } else {
        errors.push(`receipt[${index}]: usage malformed`);
      }
      const record = state.stages[index];
      const digest = campaignReceiptDigest(receipt as unknown as CanonicalReceipt);
      if (!isRecord(record)) {
        errors.push(`receipt[${index}]: missing state record`);
      } else {
        if (record.receiptSha256 !== digest) {
          errors.push(`receipt[${index}]: state digest mismatch`);
        }
        if (record.stage !== payload.stage) {
          errors.push(`receipt[${index}]: state stage mismatch`);
        }
        if (record.status !== payload.status) {
          errors.push(`receipt[${index}]: state status mismatch`);
        }
      }
      result.stages.push(payload.stage as CampaignStageId);
    }
    prevDigest = campaignReceiptDigest(receipt as unknown as CanonicalReceipt);
  }

  result.receipts = lines.length;
  result.headReceiptSha256 = prevDigest;
  if (state.stages.length !== lines.length) {
    errors.push("state_stage_count_mismatch");
  }
  if ((state.headReceiptSha256 ?? null) !== prevDigest) {
    errors.push("state_head_mismatch");
  }
  if (isRecord(state.usage)) {
    if (state.usage.iterations !== iterations) errors.push("state_iterations_mismatch");
    if (state.usage.spendUsd !== spendUsd) errors.push("state_spend_mismatch");
  }
  if (
    lines.length > 0 &&
    state.status !== "halted" &&
    state.status !== "failed" &&
    state.status !== "partial" &&
    state.status !== "completed"
  ) {
    errors.push("state_status_not_terminal");
  }

  result.ok = errors.length === 0;
  return result;
}
