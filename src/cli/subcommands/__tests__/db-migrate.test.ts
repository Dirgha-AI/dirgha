import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dbSubcommand, normalizeDirection, resolvePostgresUrl, runDbMigrate } from '../db.js';
import { MemoryPostgres } from '../../../db/__tests__/support/memory-target.js';
import { capture } from './capture-stdio.js';

const _require = createRequire(import.meta.url);

function seedFile(path: string): void {
  const Database = _require('better-sqlite3') as new (
    file: string,
    options?: { readonly?: boolean },
  ) => { exec(sql: string): void; prepare(sql: string): { run(...p: unknown[]): unknown }; close(): void };
  const db = new Database(path);
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, started_at INTEGER NOT NULL);
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      content TEXT NOT NULL
    );
  `);
  db.prepare('INSERT INTO sessions (id, started_at) VALUES (?, ?)').run('s1', 1);
  db.prepare('INSERT INTO messages (session_id, content) VALUES (?, ?)').run('s1', 'hello');
  db.close();
}

interface DryRunOutput {
  ok: boolean;
  dry_run: boolean;
  applied: boolean;
  plan: {
    source: { tables: string[]; rows: number };
    diff: { tables: Array<{ table: string; targetExists: boolean }> };
    statements: string[];
  };
  verification: unknown;
  receipt: { path: string; payload_sha256: string; key_id: string };
}

describe('db migrate CLI', () => {
  let dir: string;
  let sqlitePath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dirgha-db-migrate-'));
    sqlitePath = join(dir, 'dirgha.db');
    seedFile(sqlitePath);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('normalises the direction argument and resolves the target URL', () => {
    expect(normalizeDirection('sqlite→postgres')).toBe('sqlite->postgres');
    expect(normalizeDirection('sqlite->postgres')).toBe('sqlite->postgres');
    expect(normalizeDirection('sqlite-to-postgres')).toBe('sqlite->postgres');
    expect(normalizeDirection('postgres→sqlite')).toBeNull();
    expect(resolvePostgresUrl({ 'postgres-url': 'postgres://flag/db' }, { DIRGHA_POSTGRES_URL: 'postgres://env/db' })).toBe(
      'postgres://flag/db',
    );
    expect(resolvePostgresUrl({}, { DIRGHA_POSTGRES_URL: 'postgres://env/db' })).toBe('postgres://env/db');
    expect(resolvePostgresUrl({}, {})).toBe('');
  });

  it('prints help', async () => {
    const result = await capture(() => dbSubcommand.run(['migrate', '--help'], { cwd: dir }));
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/Usage: dirgha db migrate sqlite→postgres/);
  });

  it('dry run prints the diff, writes a signed receipt and touches no target', async () => {
    const target = new MemoryPostgres();
    const result = await capture(() =>
      runDbMigrate(
        ['migrate', 'sqlite→postgres', '--sqlite', sqlitePath, '--json', '--receipt-out', join(dir, 'receipt.json')],
        dir,
        { target },
      ),
    );
    expect(result.code).toBe(0);
    const payload = JSON.parse(result.out) as DryRunOutput;
    expect(payload.ok).toBe(true);
    expect(payload.dry_run).toBe(true);
    expect(payload.applied).toBe(false);
    expect(payload.verification).toBeNull();
    expect(target.applyCalls).toBe(0);
    expect(payload.plan.source.tables).toEqual(['sessions', 'messages']);
    expect(payload.plan.source.rows).toBe(2);
    expect(payload.plan.diff.tables.every((diff) => !diff.targetExists)).toBe(true);
    expect(payload.plan.statements.some((s) => s.includes('CREATE TABLE IF NOT EXISTS "messages"'))).toBe(true);

    const receipt = JSON.parse(await readFile(payload.receipt.path, 'utf8')) as {
      schema: string;
      kind: string;
      key_id: string;
      payload: { schema: string; dry_run: boolean };
    };
    expect(receipt.schema).toBe('dirgha.receipt/v1');
    expect(receipt.kind).toBe('db.migration');
    expect(receipt.key_id).toBe(payload.receipt.key_id);
    expect(receipt.payload.schema).toBe('dirgha.db.migration/v1');
    expect(receipt.payload.dry_run).toBe(true);
  });

  it('--apply migrates, verifies, writes the plan and the signed receipt', async () => {
    const target = new MemoryPostgres();
    const outPath = join(dir, 'plan.json');
    const result = await capture(() =>
      runDbMigrate(
        ['migrate', 'sqlite→postgres', '--sqlite', sqlitePath, '--apply', '--json', '--out', outPath, '--receipt-out', join(dir, 'receipt.json')],
        dir,
        { target },
      ),
    );
    expect(result.code).toBe(0);
    const payload = JSON.parse(result.out) as DryRunOutput & {
      verification: { ok: boolean; foreignKeys: { ok: boolean; source: number; target: number } } | null;
    };
    expect(payload.dry_run).toBe(false);
    expect(payload.applied).toBe(true);
    expect(payload.verification?.ok).toBe(true);
    expect(payload.verification?.foreignKeys).toMatchObject({ ok: true, source: 1, target: 1 });
    expect(target.applyCalls).toBe(1);
    expect(target.tables.get('messages')?.rows).toHaveLength(1);
    expect(JSON.parse(await readFile(outPath, 'utf8'))).toMatchObject({ migration: 'sqlite_to_postgres' });

    const receipt = JSON.parse(await readFile(payload.receipt.path, 'utf8')) as {
      payload: { dry_run: boolean; verification: { ok: boolean; digests_equal: boolean } };
    };
    expect(receipt.payload.dry_run).toBe(false);
    expect(receipt.payload.verification).toMatchObject({ ok: true, digests_equal: true });
  });

  it('--apply exits 1 when verification fails and records the failure in the receipt', async () => {
    const target = new MemoryPostgres();
    target.dropOneRowOf = 'messages';
    const result = await capture(() =>
      runDbMigrate(
        ['migrate', 'sqlite→postgres', '--sqlite', sqlitePath, '--apply', '--json', '--receipt-out', join(dir, 'receipt.json')],
        dir,
        { target },
      ),
    );
    expect(result.code).toBe(1);
    const payload = JSON.parse(result.out) as DryRunOutput & {
      ok: boolean;
      verification: { ok: boolean; issues: string[] } | null;
    };
    expect(payload.ok).toBe(false);
    expect(payload.verification?.ok).toBe(false);
    expect(payload.verification?.issues.join('\n')).toContain('messages: row count 1 (source) != 0 (target)');
    const receipt = JSON.parse(await readFile(payload.receipt.path, 'utf8')) as {
      payload: { verification: { ok: boolean; digests_equal: boolean } };
    };
    expect(receipt.payload.verification.ok).toBe(false);
    expect(receipt.payload.verification.digests_equal).toBe(false);
  });

  it('rejects --apply with --dry-run as a usage error', async () => {
    const result = await capture(() =>
      runDbMigrate(['migrate', 'sqlite→postgres', '--sqlite', sqlitePath, '--apply', '--dry-run'], dir),
    );
    expect(result.code).toBe(2);
    expect(result.err).toMatch(/--apply and --dry-run cannot be combined/);
  });

  it('rejects an unknown direction with exit code 2', async () => {
    const result = await capture(() =>
      dbSubcommand.run(['migrate', 'postgres→sqlite', '--sqlite', sqlitePath], { cwd: dir }),
    );
    expect(result.code).toBe(2);
    expect(result.err).toMatch(/Unknown migration direction/);
  });

  it('fails with exit code 1 when the SQLite file is missing', async () => {
    const result = await capture(() =>
      dbSubcommand.run(['migrate', 'sqlite→postgres', '--sqlite', join(dir, 'nope.db')], {
        cwd: dir,
      }),
    );
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/Cannot open SQLite database/);
  });
});
