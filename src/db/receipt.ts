/**
 * db/receipt.ts — signed, offline-verifiable receipt for a store migration.
 *
 * One canonical `dirgha.receipt/v1` kind, `db.migration`
 * (`dirgha.db.migration/v1`): the source store fingerprint, the target label
 * (never credentials), whether this was a dry run, the diff summary and the
 * verification verdict. The payload is deterministic apart from `issued_at`.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { CryptoKeyInput } from '../receipts/canonical.js';
import { signReceipt, verifyReceipt, type ReceiptVerifyOptions } from '../receipts/receipt.js';
import type { CanonicalReceipt, ReceiptVerification } from '../receipts/schema.js';
import type { MigrationPlan, MigrationVerification } from './migrate.js';

export const DB_MIGRATION_KIND = 'db.migration' as const;
export const DB_MIGRATION_SCHEMA = 'dirgha.db.migration/v1' as const;

export interface DbMigrationReceiptPayload {
  schema: typeof DB_MIGRATION_SCHEMA;
  migration: 'sqlite_to_postgres';
  source: { tables: number; rows: number; digest: string };
  target: { label: string; tables: number; rows: number };
  dry_run: boolean;
  diff: { tables: number; up_to_date: boolean; changes: number };
  verification: {
    ok: boolean;
    tables: number;
    rows: number;
    digests_equal: boolean;
    foreign_keys: { source: number; target: number; ok: boolean };
  };
  issued_at: string;
}

export interface DbMigrationReceiptInput {
  plan: MigrationPlan;
  verification?: MigrationVerification;
  dryRun: boolean;
  issuedAt?: string;
}

export function buildDbMigrationReceiptPayload(
  input: DbMigrationReceiptInput,
): DbMigrationReceiptPayload {
  const { plan } = input;
  const verification = input.verification;
  const changed = plan.diff.tables.filter(
    (diff) =>
      !diff.targetExists ||
      diff.targetRows !== diff.sourceRows ||
      diff.missingColumns.length > 0 ||
      diff.extraColumns.length > 0,
  ).length;
  return {
    schema: DB_MIGRATION_SCHEMA,
    migration: plan.migration,
    source: {
      tables: plan.source.tables.length,
      rows: plan.source.rows,
      digest: plan.source.digest,
    },
    target: {
      label: plan.target.label,
      tables: plan.target.tables,
      rows: plan.target.rows,
    },
    dry_run: input.dryRun,
    diff: {
      tables: plan.diff.tables.length,
      up_to_date: plan.diff.upToDate,
      changes: changed,
    },
    verification: {
      ok: verification?.ok ?? false,
      tables: verification?.tables.length ?? 0,
      rows: verification?.tables.reduce((sum, table) => sum + table.targetRows, 0) ?? 0,
      digests_equal: verification?.tables.every((table) => table.sourceDigest === table.targetDigest) ?? false,
      foreign_keys: {
        source:
          verification?.foreignKeys.source ??
          plan.statements.filter((s) => s.startsWith('ALTER TABLE') && s.includes('FOREIGN KEY')).length,
        target: verification?.foreignKeys.target ?? 0,
        ok: verification?.foreignKeys.ok ?? false,
      },
    },
    issued_at: input.issuedAt ?? new Date().toISOString(),
  };
}

export function signDbMigrationReceipt(
  payload: DbMigrationReceiptPayload,
  privateKey: CryptoKeyInput,
  options: { keyId: string; issuedAt?: string; nonce?: string },
): CanonicalReceipt {
  return signReceipt(payload as unknown as Record<string, unknown>, privateKey, {
    keyId: options.keyId,
    kind: DB_MIGRATION_KIND,
    issuedAt: options.issuedAt ?? payload.issued_at,
    nonce: options.nonce,
  });
}

export function verifyDbMigrationReceipt(
  receipt: unknown,
  options: ReceiptVerifyOptions = {},
): ReceiptVerification {
  const result = verifyReceipt(receipt, options);
  if (!result.ok) return result;
  const payload = result.payload as Partial<DbMigrationReceiptPayload> | undefined;
  if (!payload || payload.schema !== DB_MIGRATION_SCHEMA) {
    return { ...result, ok: false, state: 'failed', reason: 'db_migration_schema_mismatch' };
  }
  if (
    !payload.dry_run &&
    (payload.verification?.ok !== true ||
      payload.verification?.digests_equal !== true ||
      payload.verification?.foreign_keys?.ok !== true)
  ) {
    return { ...result, ok: false, state: 'failed', reason: 'db_migration_unverified' };
  }
  return result;
}
