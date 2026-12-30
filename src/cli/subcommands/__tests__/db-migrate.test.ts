import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dbSubcommand, normalizeDirection } from '../db.js';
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

  it('normalises the direction argument', () => {
    expect(normalizeDirection('sqlite→postgres')).toBe('sqlite->postgres');
    expect(normalizeDirection('sqlite->postgres')).toBe('sqlite->postgres');
    expect(normalizeDirection('sqlite-to-postgres')).toBe('sqlite->postgres');
    expect(normalizeDirection('postgres→sqlite')).toBeNull();
  });

  it('prints help', async () => {
    const result = await capture(() => dbSubcommand.run(['migrate', '--help'], { cwd: dir }));
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/Usage: dirgha db migrate sqlite→postgres/);
  });

  it('dry run prints the diff, writes a signed receipt and touches no target', async () => {
    const result = await capture(() =>
      dbSubcommand.run(
        [
          'migrate',
          'sqlite→postgres',
          '--sqlite',
          sqlitePath,
          '--dry-run',
          '--json',
          '--receipt-out',
          join(dir, 'receipt.json'),
        ],
        { cwd: dir },
      ),
    );
    expect(result.code).toBe(0);
    const payload = JSON.parse(result.out) as {
      ok: boolean;
      dry_run: boolean;
      applied: boolean;
      plan: { source: { tables: string[]; rows: number }; diff: { tables: Array<{ table: string; targetExists: boolean }> }; statements: string[] };
      verification: unknown;
      receipt: { path: string; payload_sha256: string; key_id: string };
    };
    expect(payload.ok).toBe(true);
    expect(payload.dry_run).toBe(true);
    expect(payload.applied).toBe(false);
    expect(payload.verification).toBeNull();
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
