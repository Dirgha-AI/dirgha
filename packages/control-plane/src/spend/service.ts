/**
 * Dirgha Spend integration for the control plane.
 *
 * Wires avatar, team and relay budgets to the shared Spend Authority ledger
 * (`src/spend/`) with idempotent reserve/commit/release, hierarchical team
 * envelopes, approval-gated cap raises, and signed ledger audit links. The
 * ledger is local internal usage credits only; it never holds user funds.
 */

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AppConfig } from "../config.ts";
import type { Repository } from "../db/repository.ts";
import { canonicalizeJcs, generateEd25519Keypair, sha256Hex } from "../lib/crypto.ts";
import { getOrCreateKey, loadPrivateKey } from "../policies/keys.ts";
import { SpendLedger } from "../../../../src/spend/ledger.ts";
import type {
  AuthorizeResult,
  CommitResult,
  EnvelopeCapsUpdateResult,
  ReleaseResult,
  SpendEnvelope,
  SpendExport,
  SpendRemaining,
  SpendScope,
  SpendSigner,
} from "../../../../src/spend/types.ts";
import { applyMeteredUsage, type AvatarRow } from "../avatars/store.ts";
import { applyTeamUsage, listTeamBudgetsForAvatar } from "../avatars/team-store.ts";

export const SPEND_BUDGET_MAX_CENTS = 100_000_000;
export const SPEND_CURRENCY = "usd_cents" as const;

export interface OpenSpendOptions {
  dryRun?: boolean;
  now?: () => Date;
}

export interface ScopeBudgetCaps {
  perTxCap: number;
  dayCap: number;
  lifetimeCap: number;
  cumulativeCap: number;
}

function cumulativeFor(budgetCents: number): number {
  return Math.min(Number.MAX_SAFE_INTEGER, budgetCents * 100);
}

/** Caps derived from a lifetime budget: all spend caps track the budget. */
export function capsForBudget(budgetCents: number): ScopeBudgetCaps {
  const cumulativeCap = cumulativeFor(budgetCents);
  return {
    perTxCap: budgetCents,
    // The lifetime budget is the binding cap for avatar/team/relay budgets;
    // the UTC-day and cumulative churn bounds stay explicit and fail-closed.
    dayCap: cumulativeCap,
    lifetimeCap: budgetCents,
    cumulativeCap,
  };
}

export function scopeForAvatar(avatarId: string): SpendScope {
  return { kind: "avatar", id: avatarId };
}

export function scopeForTeam(teamId: string): SpendScope {
  return { kind: "team", id: teamId };
}

export function scopeForRelay(relayId: string): SpendScope {
  return { kind: "relay", id: relayId };
}

export function envelopeIdFor(scope: SpendScope): string {
  return `env_${scope.kind}_${scope.id}`;
}

/** Per-workspace ledger file beside the control-plane SQLite database. */
export function spendLedgerPath(config: AppConfig, workspaceId: string): string {
  const dbPath = config.dbPath;
  if (dbPath === ":memory:") return ":memory:";
  const dir = join(dirname(dbPath), "spend");
  return join(dir, `${sha256Hex(workspaceId).slice(0, 24)}.sqlite`);
}

function ephemeralSigner(): SpendSigner {
  const keypair = generateEd25519Keypair();
  return {
    privateKeyPem: keypair.privateKeyPem,
    publicKeyPem: keypair.publicKeyPem,
    kid: "ephemeral-dry-run",
  };
}

/**
 * Open the shared ledger signed by the workspace Ed25519 key. Dry-run never
 * mints a workspace key or creates a file: it uses the existing key when one
 * exists and an in-memory ephemeral signer otherwise.
 */
export function openWorkspaceSpendLedger(
  repo: Repository,
  config: AppConfig,
  workspaceId: string,
  options: OpenSpendOptions = {},
): SpendLedger {
  const dryRun = options.dryRun === true;
  let signer: SpendSigner;
  if (dryRun) {
    const existing = repo.workspaceKey(workspaceId);
    const privateKeyPem = existing ? loadPrivateKey(repo, config, workspaceId) : undefined;
    signer = privateKeyPem && existing
      ? {
          privateKeyPem,
          publicKeyPem: existing.publicKeyPem,
          kid: existing.keyFingerprint,
        }
      : ephemeralSigner();
  } else {
    const key = getOrCreateKey(repo, config, workspaceId, options.now?.() ?? new Date());
    const privateKeyPem = loadPrivateKey(repo, config, workspaceId);
    if (!privateKeyPem) throw new Error("workspace signing key is unavailable");
    signer = { privateKeyPem, publicKeyPem: key.publicKeyPem, kid: key.keyFingerprint };
  }
  return SpendLedger.open({
    path: spendLedgerPath(config, workspaceId),
    dryRun,
    signer,
    now: options.now,
  });
}

export function ensureScopeEnvelope(
  ledger: SpendLedger,
  workspaceId: string,
  scope: SpendScope,
  budgetCents: number,
): SpendEnvelope {
  const id = envelopeIdFor(scope);
  const existing = ledger.getEnvelope(id);
  if (existing) return existing;
  const caps = capsForBudget(budgetCents);
  return ledger.createEnvelope({
    id,
    workspaceId,
    scope,
    currency: SPEND_CURRENCY,
    ...caps,
  });
}

export interface SpendAuditLink {
  auditId: string;
  auditHash: string;
  kind: string;
}

export interface SpendReceiptLink {
  receiptId: string;
  entrySeq: number;
  entryHash: string;
  policyVersionHash: string;
}

function latestAuditFor(
  exported: SpendExport,
  envelopeId: string,
  reservationId: string,
  kinds: string[],
): SpendAuditLink | null {
  for (let index = exported.audit.length - 1; index >= 0; index -= 1) {
    const event = exported.audit[index]!;
    if (event.envelopeId !== envelopeId || event.reservationId !== reservationId) continue;
    if (!kinds.includes(event.kind)) continue;
    return { auditId: event.id, auditHash: event.hash, kind: event.kind };
  }
  return null;
}

export interface SpendScopeLink {
  scope: SpendScope;
  envelopeId: string;
  reservationId: string;
  receiptId: string;
  entrySeq: number;
  entryHash: string;
  policyVersionHash: string;
  auditId: string | null;
  auditHash: string | null;
  idempotent: boolean;
}

export interface AvatarUsageSpendSummary {
  dryRun: boolean;
  idempotent: boolean;
  envelopeId: string;
  reservationId: string;
  receiptId: string;
  entrySeq: number;
  entryHash: string;
  policyVersionHash: string;
  auditId: string | null;
  auditHash: string | null;
  scopes: SpendScopeLink[];
}

export interface AvatarUsageSpendFailure {
  ok: false;
  scope: "avatar" | "team";
  scopeId: string;
  reasonCode: string;
  message: string;
  envelopeId: string;
  remaining: SpendRemaining | null;
  detail?: string;
}

export type AvatarUsageSpendResult =
  | { ok: true; avatar: AvatarRow; spend: AvatarUsageSpendSummary | null; dryRun: boolean }
  | AvatarUsageSpendFailure;

function usageActionDigest(
  workspaceId: string,
  scope: SpendScope,
  cents: number,
): string {
  return `sha256:${sha256Hex(
    canonicalizeJcs({
      kind: "avatar.usage",
      workspaceId,
      scopeKind: scope.kind,
      scopeId: scope.id,
      cents,
    }),
  )}`;
}

/**
 * Record metered avatar usage against the shared spend ledger. Parent team
 * envelopes are reserved before the avatar envelope; any denial releases the
 * partial reservations and returns a reason without touching avatar rows.
 * Replaying the same idempotency key returns the original committed usage
 * without double-charging.
 */
export function recordAvatarUsageWithSpend(input: {
  repo: Repository;
  config: AppConfig;
  workspaceId: string;
  avatar: AvatarRow;
  cents: number;
  note: string | null;
  idempotencyKey: string;
  dryRun: boolean;
  now: Date;
}): AvatarUsageSpendResult {
  const { repo, config, workspaceId, avatar, cents, note, idempotencyKey, dryRun, now } = input;
  const teams = listTeamBudgetsForAvatar(repo.db, workspaceId, avatar.id).filter(
    (team) => team.budgetCents > 0,
  );
  const avatarHasEnvelope = avatar.budgetCents > 0;
  if (!avatarHasEnvelope && teams.length === 0) {
    if (dryRun) return { ok: true, avatar, spend: null, dryRun: true };
    const nowIso = now.toISOString();
    const result = applyMeteredUsage(repo, workspaceId, avatar.id, cents, nowIso);
    if (!result.ok) {
      return {
        ok: false,
        scope: "avatar",
        scopeId: avatar.id,
        reasonCode: "ENVELOPE_NOT_FOUND",
        message: "Avatar budget exceeded",
        envelopeId: "",
        remaining: null,
      };
    }
    return { ok: true, avatar: result.avatar, spend: null, dryRun: false };
  }

  const ledger = openWorkspaceSpendLedger(repo, config, workspaceId, {
    dryRun,
    now: () => now,
  });
  try {
    const actionId = `avatar_usage:${avatar.id}`;
    const purpose = note && note.trim().length > 0 ? note.trim() : "avatar usage";
    const targets: Array<{ scope: SpendScope; budgetCents: number }> = [
      ...teams.map((team) => ({ scope: scopeForTeam(team.id), budgetCents: team.budgetCents })),
      ...(avatarHasEnvelope
        ? [{ scope: scopeForAvatar(avatar.id), budgetCents: avatar.budgetCents }]
        : []),
    ];
    const reserved: Array<{
      scope: SpendScope;
      envelopeId: string;
      reservationId: string;
      authorized: Extract<AuthorizeResult, { status: "allowed" }>;
    }> = [];
    const releaseReserved = (reason: string): void => {
      for (const entry of reserved) {
        if (entry.authorized.reservationStatus === "in_flight") {
          ledger.release({ reservationId: entry.reservationId, reason });
        }
      }
    };
    for (const target of targets) {
      const envelope = ensureScopeEnvelope(ledger, workspaceId, target.scope, target.budgetCents);
      const actionDigest = usageActionDigest(workspaceId, target.scope, cents);
      const authorized = ledger.authorize({
        envelopeId: envelope.id,
        idempotencyKey,
        actionId,
        actionDigest,
        amount: cents,
        payee: null,
        purpose,
      });
      if (authorized.status !== "allowed") {
        releaseReserved(`usage_denied:${authorized.reasonCode}`);
        const isTeam = target.scope.kind === "team";
        return {
          ok: false,
          scope: isTeam ? "team" : "avatar",
          scopeId: target.scope.id,
          reasonCode: authorized.reasonCode,
          message: isTeam ? "Team budget exceeded" : "Avatar budget exceeded",
          envelopeId: authorized.envelopeId,
          remaining: authorized.remaining,
          ...(authorized.detail === undefined ? {} : { detail: authorized.detail }),
        };
      }
      reserved.push({
        scope: target.scope,
        envelopeId: envelope.id,
        reservationId: authorized.reservationId,
        authorized,
      });
    }

    const settlementRef = `usage:${avatar.id}:${idempotencyKey}`;
    const commits: Array<{
      scope: SpendScope;
      envelopeId: string;
      reservationId: string;
      commit: Extract<CommitResult, { status: "committed" }>;
    }> = [];
    for (const entry of reserved) {
      const commit = ledger.commit({ reservationId: entry.reservationId, settlementRef });
      if (commit.status !== "committed") {
        releaseReserved(`usage_commit_failed:${commit.reasonCode}`);
        return {
          ok: false,
          scope: entry.scope.kind === "team" ? "team" : "avatar",
          scopeId: entry.scope.id,
          reasonCode: commit.reasonCode,
          message: entry.scope.kind === "team" ? "Team budget exceeded" : "Avatar budget exceeded",
          envelopeId: entry.envelopeId,
          remaining: null,
          ...(commit.detail === undefined ? {} : { detail: commit.detail }),
        };
      }
      commits.push({
        scope: entry.scope,
        envelopeId: entry.envelopeId,
        reservationId: entry.reservationId,
        commit,
      });
    }

    const exported = ledger.exportState();
    const links: SpendScopeLink[] = commits.map((entry) => {
      const receipt = entry.commit.receipt;
      const audit = latestAuditFor(exported, entry.envelopeId, entry.reservationId, [
        "reservation.committed",
        "reservation.reserved",
      ]);
      return {
        scope: entry.scope,
        envelopeId: entry.envelopeId,
        reservationId: entry.reservationId,
        receiptId: receipt.receiptId,
        entrySeq: receipt.ledger.entrySeq,
        entryHash: receipt.ledger.entryHash,
        policyVersionHash: receipt.policyVersionHash,
        auditId: audit?.auditId ?? null,
        auditHash: audit?.auditHash ?? null,
        idempotent: entry.commit.idempotent,
      };
    });
    const primary = links.find((link) => link.scope.kind === "avatar") ?? links[0]!;
    const anyNew = commits.some((entry) => !entry.commit.idempotent);
    let updatedAvatar = avatar;
    if (!dryRun && anyNew) {
      const nowIso = now.toISOString();
      const avatarUpdate = applyMeteredUsage(repo, workspaceId, avatar.id, cents, nowIso);
      if (avatarUpdate.ok) updatedAvatar = avatarUpdate.avatar;
      for (const entry of commits) {
        if (entry.scope.kind === "team" && !entry.commit.idempotent) {
          applyTeamUsage(repo, workspaceId, entry.scope.id, cents, nowIso);
        }
      }
    }
    const summary: AvatarUsageSpendSummary = {
      dryRun,
      idempotent: !anyNew,
      envelopeId: primary.envelopeId,
      reservationId: primary.reservationId,
      receiptId: primary.receiptId,
      entrySeq: primary.entrySeq,
      entryHash: primary.entryHash,
      policyVersionHash: primary.policyVersionHash,
      auditId: primary.auditId,
      auditHash: primary.auditHash,
      scopes: links,
    };
    return { ok: true, avatar: updatedAvatar, spend: summary, dryRun };
  } finally {
    ledger.close();
  }
}

export interface SpendRaiseResult {
  ok: boolean;
  envelope?: SpendEnvelope;
  auditId?: string;
  auditHash?: string;
  policyVersionHash?: string;
  reasonCode?: string;
  detail?: string;
}

/**
 * Apply an approved budget raise to the shared envelope. When the envelope
 * does not exist yet it is created at the old budget (or the new one when the
 * old budget was legacy unlimited 0) and then updated with the approval id so
 * the signed audit chain always records the approval that caused the raise.
 */
export function raiseScopeEnvelope(input: {
  repo: Repository;
  config: AppConfig;
  workspaceId: string;
  scope: SpendScope;
  oldBudgetCents: number;
  additionalCents: number;
  approvalId: string;
  reason: string;
  now: Date;
}): SpendRaiseResult {
  const { repo, config, workspaceId, scope, oldBudgetCents, additionalCents, approvalId, reason, now } = input;
  const newBudgetCents = oldBudgetCents + additionalCents;
  const ledger = openWorkspaceSpendLedger(repo, config, workspaceId, { now: () => now });
  try {
    if (oldBudgetCents > 0) {
      ensureScopeEnvelope(ledger, workspaceId, scope, oldBudgetCents);
    } else if (!ledger.getEnvelope(envelopeIdFor(scope))) {
      ensureScopeEnvelope(ledger, workspaceId, scope, newBudgetCents);
    }
    const result: EnvelopeCapsUpdateResult = ledger.updateEnvelopeCaps({
      envelopeId: envelopeIdFor(scope),
      ...capsForBudget(newBudgetCents),
      reason,
      approvalId,
    });
    if (result.status !== "updated") {
      return {
        ok: false,
        reasonCode: result.reasonCode,
        ...(result.detail === undefined ? {} : { detail: result.detail }),
      };
    }
    return {
      ok: true,
      envelope: result.envelope,
      auditId: result.auditEvent.id,
      auditHash: result.auditEvent.hash,
      policyVersionHash: result.envelope.policyVersionHash,
    };
  } finally {
    ledger.close();
  }
}

/** Sync an envelope when a budget is lowered or set directly (not a raise). */
export function syncScopeEnvelopeCaps(input: {
  repo: Repository;
  config: AppConfig;
  workspaceId: string;
  scope: SpendScope;
  budgetCents: number;
  reason: string;
  now: Date;
}): SpendRaiseResult {
  const { repo, config, workspaceId, scope, budgetCents, reason, now } = input;
  if (!existsSync(spendLedgerPath(config, workspaceId))) return { ok: true };
  const ledger = openWorkspaceSpendLedger(repo, config, workspaceId, { now: () => now });
  try {
    const envelopeId = envelopeIdFor(scope);
    if (!ledger.getEnvelope(envelopeId)) return { ok: true };
    if (budgetCents <= 0) {
      return { ok: false, reasonCode: "INVALID_CAP_UPDATE", detail: "budget must be positive for an active envelope" };
    }
    const result = ledger.updateEnvelopeCaps({
      envelopeId,
      ...capsForBudget(budgetCents),
      reason,
    });
    if (result.status !== "updated") {
      return {
        ok: false,
        reasonCode: result.reasonCode,
        ...(result.detail === undefined ? {} : { detail: result.detail }),
      };
    }
    return {
      ok: true,
      envelope: result.envelope,
      auditId: result.auditEvent.id,
      auditHash: result.auditEvent.hash,
      policyVersionHash: result.envelope.policyVersionHash,
    };
  } finally {
    ledger.close();
  }
}

export interface RelayLegSpendReserve {
  ok: true;
  envelopeId: string;
  reservationId: string;
  receiptId: string;
  policyVersionHash: string;
  auditId: string | null;
  auditHash: string | null;
}

export interface RelayLegSpendDenied {
  ok: false;
  reasonCode: string;
  envelopeId: string;
  remaining: SpendRemaining | null;
  detail?: string;
}

export function reserveRelayLegSpend(input: {
  repo: Repository;
  config: AppConfig;
  workspaceId: string;
  relayId: string;
  legId: string;
  legNumber: number;
  budgetCents: number;
  legBudgetCents: number;
  now: Date;
}): RelayLegSpendReserve | RelayLegSpendDenied {
  const { repo, config, workspaceId, relayId, legId, legNumber, budgetCents, legBudgetCents, now } = input;
  const ledger = openWorkspaceSpendLedger(repo, config, workspaceId, { now: () => now });
  try {
    const scope = scopeForRelay(relayId);
    const envelope = ensureScopeEnvelope(ledger, workspaceId, scope, budgetCents);
    const actionDigest = `sha256:${sha256Hex(
      canonicalizeJcs({
        kind: "relay.leg",
        workspaceId,
        relayId,
        legNumber,
        legBudgetCents,
      }),
    )}`;
    const authorized = ledger.authorize({
      envelopeId: envelope.id,
      idempotencyKey: `relay:${relayId}:leg:${legNumber}`,
      actionId: `relay_leg:${legId}`,
      actionDigest,
      amount: legBudgetCents,
      payee: null,
      purpose: `relay leg ${legNumber}`,
    });
    if (authorized.status !== "allowed") {
      return {
        ok: false,
        reasonCode: authorized.reasonCode,
        envelopeId: authorized.envelopeId,
        remaining: authorized.remaining,
        ...(authorized.detail === undefined ? {} : { detail: authorized.detail }),
      };
    }
    const exported = ledger.exportState();
    const audit = latestAuditFor(exported, envelope.id, authorized.reservationId, ["reservation.reserved"]);
    return {
      ok: true,
      envelopeId: envelope.id,
      reservationId: authorized.reservationId,
      receiptId: authorized.receiptId,
      policyVersionHash: authorized.policyVersionHash,
      auditId: audit?.auditId ?? null,
      auditHash: audit?.auditHash ?? null,
    };
  } finally {
    ledger.close();
  }
}

export function commitRelayLegSpend(input: {
  repo: Repository;
  config: AppConfig;
  workspaceId: string;
  reservationId: string;
  legId: string;
  now: Date;
}): CommitResult | null {
  const { repo, config, workspaceId, reservationId, legId, now } = input;
  if (!existsSync(spendLedgerPath(config, workspaceId))) return null;
  const ledger = openWorkspaceSpendLedger(repo, config, workspaceId, { now: () => now });
  try {
    return ledger.commit({
      reservationId,
      settlementRef: `relay_leg:${legId}:succeeded`,
    });
  } finally {
    ledger.close();
  }
}

export function releaseRelayLegSpend(input: {
  repo: Repository;
  config: AppConfig;
  workspaceId: string;
  reservationId: string;
  reason: string;
  now: Date;
}): ReleaseResult | null {
  const { repo, config, workspaceId, reservationId, reason, now } = input;
  if (!existsSync(spendLedgerPath(config, workspaceId))) return null;
  const ledger = openWorkspaceSpendLedger(repo, config, workspaceId, { now: () => now });
  try {
    return ledger.release({ reservationId, reason });
  } finally {
    ledger.close();
  }
}

/** Read the workspace spend ledger export (live or dry-run snapshot). */
export function readWorkspaceSpendExport(
  repo: Repository,
  config: AppConfig,
  workspaceId: string,
  options: OpenSpendOptions = {},
): SpendExport {
  const ledger = openWorkspaceSpendLedger(repo, config, workspaceId, options);
  try {
    return ledger.exportState();
  } finally {
    ledger.close();
  }
}
