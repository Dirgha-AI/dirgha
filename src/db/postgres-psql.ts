/**
 * db/postgres-psql.ts — the PostgreSQL target backed by the `psql` CLI.
 *
 * No new dependency: the migration speaks to PostgreSQL through `psql`, the
 * same way the forge helper speaks to GitHub through `gh`. The runner is
 * injectable so tests can drive a fake psql; live writes go through one
 * `--single-transaction` file so a failure leaves nothing half-applied.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execCommandRunner, type CommandRunner } from '../git/runner.js';
import { quoteIdent } from './sqlite-schema.js';
import type {
  PostgresTarget,
  PostgresCopy,
  PostgresForeignKey,
  PostgresSequence,
  PostgresTargetInfo,
} from './migrate.js';

export interface PsqlTargetOptions {
  runner?: CommandRunner;
  cwd?: string;
  /** Rows per INSERT statement (default 250). */
  batchSize?: number;
}

/** `host:port/database` only — never the credentials in the URL. */
export function describePostgresUrl(url: string): string {
  try {
    const parsed = new URL(url.trim());
    const port = parsed.port || '5432';
    const database = parsed.pathname.replace(/^\//, '') || '(default)';
    return `${parsed.hostname}:${port}/${database}`;
  } catch {
    return 'postgres (unparseable connection string)';
  }
}

function sqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return `'\\x${Buffer.from(value).toString('hex')}'::bytea`;
  }
  return `'${String(value).replace(/'/g, "''")}'`;
}

export function insertStatements(copy: PostgresCopy, batchSize = 250): string[] {
  const columns = copy.columns.map(quoteIdent).join(', ');
  const statements: string[] = [];
  for (let offset = 0; offset < copy.rows.length; offset += batchSize) {
    const batch = copy.rows.slice(offset, offset + batchSize);
    const values = batch
      .map((row) => `(${row.map((value) => sqlLiteral(value)).join(', ')})`)
      .join(',\n  ');
    statements.push(`INSERT INTO ${quoteIdent(copy.table)} (${columns}) VALUES\n  ${values};`);
  }
  return statements;
}

export function sequenceStatement(sequence: PostgresSequence): string {
  const table = quoteIdent(sequence.table);
  const column = quoteIdent(sequence.column);
  return `SELECT setval(pg_get_serial_sequence('${table.replace(/'/g, "''")}', '${sequence.column.replace(/'/g, "''")}'), COALESCE((SELECT MAX(${column}) FROM ${table}), 1), true);`;
}

export function createPsqlTarget(url: string, options: PsqlTargetOptions = {}): PostgresTarget {
  const runner = options.runner ?? execCommandRunner;
  const cwd = options.cwd ?? process.cwd();
  const batchSize = options.batchSize ?? 250;

  const run = async (args: string[]): Promise<string> => {
    const result = await runner('psql', args, { cwd, timeoutMs: 120_000 });
    if (result.exitCode !== 0) {
      const detail = (result.stderr || result.stdout).trim().split('\n').slice(-5).join(' | ');
      throw new Error(`psql failed (exit ${result.exitCode}): ${detail.slice(0, 500)}`);
    }
    return result.stdout;
  };

  const queryJson = async (sql: string): Promise<unknown[]> => {
    const out = await run([
      '--dbname',
      url,
      '-X',
      '-q',
      '-A',
      '-t',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      `SELECT COALESCE(json_agg(t), '[]'::json)::text FROM (${sql}) t`,
    ]);
    const text = out.trim();
    if (text === '') return [];
    return JSON.parse(text) as unknown[];
  };

  return {
    describe: () => describePostgresUrl(url),

    async inspect(): Promise<PostgresTargetInfo> {
      const columnRows = (await queryJson(
        "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, ordinal_position",
      )) as Array<{ table_name: string; column_name: string }>;
      const tables: PostgresTargetInfo['tables'] = {};
      for (const row of columnRows) {
        const entry = tables[row.table_name] ?? { columns: [], rowCount: 0 };
        entry.columns.push(row.column_name);
        tables[row.table_name] = entry;
      }
      for (const name of Object.keys(tables)) {
        const countRows = (await queryJson(
          `SELECT COUNT(*)::text AS n FROM ${quoteIdent(name)}`,
        )) as Array<{ n: string }>;
        tables[name].rowCount = Number(countRows[0]?.n ?? 0);
      }
      const fkRows = (await queryJson(
        `SELECT tc.constraint_name AS cname, tc.table_name AS table_name, kcu.column_name AS column_name,
                ccu.table_name AS ref_table, ccu.column_name AS ref_column, kcu.ordinal_position AS pos
           FROM information_schema.table_constraints tc
           JOIN information_schema.key_column_usage kcu
             ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
           JOIN information_schema.constraint_column_usage ccu
             ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
          WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = 'public'
          ORDER BY tc.table_name, tc.constraint_name, kcu.ordinal_position`,
      )) as Array<{
        cname: string;
        table_name: string;
        column_name: string;
        ref_table: string;
        ref_column: string;
        pos: number;
      }>;
      const grouped = new Map<string, PostgresForeignKey>();
      for (const row of fkRows) {
        const key = `${row.table_name}:${row.cname}`;
        const fk = grouped.get(key) ?? {
          table: row.table_name,
          columns: [],
          referencedTable: row.ref_table,
          referencedColumns: [],
        };
        fk.columns.push(row.column_name);
        fk.referencedColumns.push(row.ref_column);
        grouped.set(key, fk);
      }
      return { tables, foreignKeys: [...grouped.values()] };
    },

    async apply(
      statements: string[],
      copies: PostgresCopy[],
      sequences: PostgresSequence[],
    ): Promise<void> {
      const lines: string[] = [...statements];
      for (const copy of copies) lines.push(...insertStatements(copy, batchSize));
      for (const sequence of sequences) lines.push(sequenceStatement(sequence));
      const dir = await mkdtemp(join(tmpdir(), 'dirgha-pg-migrate-'));
      const file = join(dir, 'migrate.sql');
      try {
        await writeFile(file, `${lines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
        await run([
          '--dbname',
          url,
          '-X',
          '-q',
          '-v',
          'ON_ERROR_STOP=1',
          '--single-transaction',
          '-f',
          file,
        ]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },

    async readRows(table: string, columns: string[]): Promise<Array<Record<string, unknown>>> {
      const select = columns.map(quoteIdent).join(', ');
      const rows = await queryJson(`SELECT ${select} FROM ${quoteIdent(table)}`);
      return rows as Array<Record<string, unknown>>;
    },

    async close(): Promise<void> {
      /* psql is one process per call; nothing to release. */
    },
  };
}
