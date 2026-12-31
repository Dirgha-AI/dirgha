/**
 * Signed receipt for a store migration (`db.migration`, `dirgha.db.migration/v1`).
 */

import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  buildDbMigrationReceiptPayload,
  signDbMigrationReceipt,
  verifyDbMigrationReceipt,
  type MigrationPlan,
  type MigrationVerification,
} from '../index.js';

const KEY_ID = 'test-key:db-migration';
const { privateKey, publicKey } = generateKeyPairSync('ed25519');

const plan: MigrationPlan = {
  migration: 'sqlite_to_postgres',
  source: { tables: ['sessions'], rows: 2, digest: 'a'.repeat(64) },
  target: { label: 'localhost:5432/dirgha', tables: 1, rows: 2 },
  diff: {
    tables: [
      {
        table: 'sessions',
        sourceRows: 2,
        targetRows: 2,
        targetExists: true,
        missingColumns: [],
        extraColumns: [],
      },
    ],
    upToDate: true,
  },
  statements: ['CREATE TABLE IF NOT EXISTS "sessions" ("id" TEXT NOT NULL);'],
  rowCounts: { sessions: 2 },
};

const verification: MigrationVerification = {
  ok: true,
  tables: [
    {
      table: 'sessions',
      sourceRows: 2,
      targetRows: 2,
      sourceDigest: 'a'.repeat(64),
      targetDigest: 'a'.repeat(64),
      equal: true,
    },
  ],
  foreignKeys: { ok: true, source: 0, target: 0, missing: [] },
  issues: [],
};

describe('db.migration receipt', () => {
  it('signs and verifies offline', () => {
    const payload = buildDbMigrationReceiptPayload({
      plan,
      verification,
      dryRun: false,
      issuedAt: '2026-12-31T00:00:00.000Z',
    });
    expect(payload.verification).toMatchObject({ ok: true, rows: 2, digests_equal: true });
    expect(payload.source).toEqual({ tables: 1, rows: 2, digest: 'a'.repeat(64) });
    expect(payload.diff).toEqual({ tables: 1, up_to_date: true, changes: 0 });

    const receipt = signDbMigrationReceipt(payload, privateKey, {
      keyId: KEY_ID,
      issuedAt: '2026-12-31T00:00:00.000Z',
    });
    expect(receipt.kind).toBe('db.migration');
    const verified = verifyDbMigrationReceipt(receipt, {
      publicKey,
      keyId: KEY_ID,
      now: new Date('2026-12-31T00:00:30.000Z'),
    });
    expect(verified.ok).toBe(true);
    expect(verified.kind).toBe('db.migration');
  });

  it('a dry run never claims verification passed', () => {
    const payload = buildDbMigrationReceiptPayload({ plan, dryRun: true });
    expect(payload.dry_run).toBe(true);
    expect(payload.verification.ok).toBe(false);
    const receipt = signDbMigrationReceipt(payload, privateKey, { keyId: KEY_ID });
    expect(verifyDbMigrationReceipt(receipt, { publicKey, keyId: KEY_ID }).ok).toBe(true);
  });

  it('refuses a non-dry-run receipt without a passed verification', () => {
    const payload = buildDbMigrationReceiptPayload({ plan, dryRun: false });
    const receipt = signDbMigrationReceipt(payload, privateKey, { keyId: KEY_ID });
    const verified = verifyDbMigrationReceipt(receipt, { publicKey, keyId: KEY_ID });
    expect(verified.ok).toBe(false);
    expect(verified.reason).toBe('db_migration_unverified');
  });

  it('rejects a non-dry-run receipt when digests or foreign keys are not ok', () => {
    const [first] = verification.tables;
    const digestMismatch = buildDbMigrationReceiptPayload({
      plan,
      verification: {
        ...verification,
        tables: [{ ...first, targetDigest: 'b'.repeat(64), equal: false }],
      },
      dryRun: false,
    });
    expect(digestMismatch.verification.ok).toBe(true);
    expect(digestMismatch.verification.digests_equal).toBe(false);
    const digestReceipt = signDbMigrationReceipt(digestMismatch, privateKey, { keyId: KEY_ID });
    expect(verifyDbMigrationReceipt(digestReceipt, { publicKey, keyId: KEY_ID })).toMatchObject({
      ok: false,
      reason: 'db_migration_unverified',
    });

    const fkMissing = buildDbMigrationReceiptPayload({
      plan,
      verification: {
        ...verification,
        foreignKeys: {
          ok: false,
          source: 1,
          target: 0,
          missing: ['messages(session_id)->sessions(id)'],
        },
      },
      dryRun: false,
    });
    expect(fkMissing.verification.ok).toBe(true);
    expect(fkMissing.verification.digests_equal).toBe(true);
    expect(fkMissing.verification.foreign_keys.ok).toBe(false);
    const fkReceipt = signDbMigrationReceipt(fkMissing, privateKey, { keyId: KEY_ID });
    expect(verifyDbMigrationReceipt(fkReceipt, { publicKey, keyId: KEY_ID })).toMatchObject({
      ok: false,
      reason: 'db_migration_unverified',
    });
  });

  it('rejects a tampered payload and a wrong schema marker', () => {
    const payload = buildDbMigrationReceiptPayload({ plan, verification, dryRun: false });
    const receipt = signDbMigrationReceipt(payload, privateKey, { keyId: KEY_ID });
    const tampered = JSON.parse(JSON.stringify(receipt)) as { payload: Record<string, unknown> };
    tampered.payload.dry_run = true;
    expect(verifyDbMigrationReceipt(tampered, { publicKey, keyId: KEY_ID }).ok).toBe(false);

    const wrongMarker = buildDbMigrationReceiptPayload({ plan, verification, dryRun: false }) as unknown as Record<string, unknown>;
    wrongMarker.schema = 'dirgha.other/v1';
    const wrongReceipt = signDbMigrationReceipt(wrongMarker as never, privateKey, { keyId: KEY_ID });
    const wrong = verifyDbMigrationReceipt(wrongReceipt, { publicKey, keyId: KEY_ID });
    expect(wrong.ok).toBe(false);
    expect(wrong.reason).toBe('kind_payload_mismatch');
  });
});
