/**
 * db/postgres-psql.ts — the PostgreSQL target backed by the `psql` CLI.
 *
 * No new dependency: live writes go through one `--single-transaction` file
 * (with `SET CONSTRAINTS ALL DEFERRED` so deferrable foreign keys are checked
 * at commit, after every row is in); the runner is injectable for tests.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execCommandRunner, type CommandRunner } from '../git/runner.js';
import { quoteIdent, type PgAffinity } from './sqlite-schema.js';
import type {
  PostgresCopy,
  PostgresForeignKey,
  PostgresSequence,
  PostgresTarget,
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

function sqlLiteral(value: unknown, affinity?: PgAffinity): string {
  if (value === null || value === undefined) return 'NULL';
  if (affinity === 'blob' || (!affinity && (Buffer.isBuffer(value) || value instanceof Uint8Array))) {
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
      return `'\\x${Buffer.from(value).toString('hex')}'::bytea`;
    }
    if (typeof value === 'string') {
      const bytes = value.startsWith('\\x')
        ? Buffer.from(value.slice(2), 'hex')
        : Buffer.from(value, 'utf8');
      return `'\\x${bytes.toString('hex')}'::bytea`;
    }
    return `'\\x${Buffer.from(String(value), 'utf8').toString('hex')}'::bytea`;
  }
  if (affinity === 'text') return `'${String(value).replace(/'/g, "''")}'`;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  const text = String(value);
  if (affinity && /^-?\d+(\.\d+)?$/.test(text.trim())) return text.trim();
  return `'${text.replace(/'/g, "''")}'`;
}

export function insertStatements(copy: PostgresCopy, batchSize = 250): string[] {
  const columns = copy.columns.map(quoteIdent).join(', ');
  const statements: string[] = [];
  for (let offset = 0; offset < copy.rows.length; offset += batchSize) {
    const batch = copy.rows.slice(offset, offset + batchSize);
    const values = batch
      .map((row) => `(${row.map((value, index) => sqlLiteral(value, copy.affinities?.[index])).join(', ')})`)
      .join(',\n  ');
    statements.push(`INSERT INTO ${quoteIdent(copy.table)} (${columns}) VALUES\n  ${values};`);
  }
  return statements;
}

/** Reset an identity sequence; an empty table restarts at 1, not 2. */
export function sequenceStatement(sequence: PostgresSequence): string {
  const table = quoteIdent(sequence.table);
  const column = quoteIdent(sequence.column);
  return `SELECT setval(pg_get_serial_sequence('${table.replace(/'/g, "''")}', '${sequence.column.replace(/'/g, "''")}'), COALESCE((SELECT MAX(${column}) FROM ${table}), 1), EXISTS (SELECT 1 FROM ${table}));`;
}

export function applyScript(
  statements: string[],
  copies: PostgresCopy[],
  sequences: PostgresSequence[],
  batchSize = 250,
): string {
  const lines: string[] = [...statements, 'SET CONSTRAINTS ALL DEFERRED;'];
  for (const copy of copies) lines.push(...insertStatements(copy, batchSize));
  for (const sequence of sequences) lines.push(sequenceStatement(sequence));
  return `${lines.join('\n')}\n`;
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
        `SELECT con.conname AS cname, rel.relname AS table_name, att.attname AS column_name,
                frel.relname AS ref_table, fatt.attname AS ref_column, k.ord AS pos
           FROM pg_constraint con
           JOIN pg_class rel ON rel.oid = con.conrelid
           JOIN pg_class frel ON frel.oid = con.confrelid
           JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord) ON true
           JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = k.attnum
           JOIN LATERAL unnest(con.confkey) WITH ORDINALITY AS fk(attnum, ord) ON fk.ord = k.ord
           JOIN pg_attribute fatt ON fatt.attrelid = con.confrelid AND fatt.attnum = fk.attnum
          WHERE con.contype = 'f' AND rel.relnamespace = 'public'::regnamespace
          ORDER BY rel.relname, con.conname, k.ord`,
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
      const dir = await mkdtemp(join(tmpdir(), 'dirgha-pg-migrate-'));
      const file = join(dir, 'migrate.sql');
      try {
        await writeFile(file, applyScript(statements, copies, sequences, batchSize), {
          encoding: 'utf8',
          mode: 0o600,
        });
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
