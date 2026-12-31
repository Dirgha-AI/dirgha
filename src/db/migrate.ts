/**
 * db/migrate.ts — migrate the SQLite store to PostgreSQL.
 *
 * Three phases, all testable without a live server: plan (diff the SQLite
 * schema and rows against the target), apply (schema, rows and identity
 * sequences in one transaction), verify (every table, foreign key, row count
 * and row-content digest equal). The target is the `PostgresTarget` interface;
 * tests inject an in-memory target with the same contract as `psql`.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  digestRows,
  readSqliteRows,
  readSqliteTables,
  sqliteAffinity,
  type PgAffinity,
  type SqliteQueryable,
  type SqliteTable,
} from './sqlite-schema.js';
import {
  identityColumns,
  orderTables,
  schemaStatements,
} from './postgres-plan.js';

export interface PostgresForeignKey {
  table: string;
  columns: string[];
  referencedTable: string;
  referencedColumns: string[];
}

export interface PostgresTableInfo {
  columns: string[];
  rowCount: number;
}

export interface PostgresTargetInfo {
  tables: Record<string, PostgresTableInfo>;
  foreignKeys: PostgresForeignKey[];
}

export interface PostgresCopy {
  table: string;
  columns: string[];
  /** Column affinities, so the target can encode values for a typed column. */
  affinities?: PgAffinity[];
  rows: unknown[][];
}

export interface PostgresSequence {
  table: string;
  column: string;
}

export interface PostgresTarget {
  /** Safe label for output (never includes credentials). */
  describe(): string;
  inspect(): Promise<PostgresTargetInfo>;
  /**
   * Apply the schema statements, copy every row and reset identity sequences
   * in one transaction with foreign-key checks deferred to commit
   * (`SET CONSTRAINTS ALL DEFERRED` after the DDL), so cyclic and
   * self-referencing rows load after the deferrable constraints exist.
   */
  apply(
    statements: string[],
    copies: PostgresCopy[],
    sequences: PostgresSequence[],
  ): Promise<void>;
  readRows(table: string, columns: string[]): Promise<Array<Record<string, unknown>>>;
  close(): Promise<void>;
}

export interface TableDiff {
  table: string;
  sourceRows: number;
  targetRows: number | null;
  targetExists: boolean;
  missingColumns: string[];
  extraColumns: string[];
}

export interface MigrationPlan {
  migration: 'sqlite_to_postgres';
  source: { tables: string[]; rows: number; digest: string };
  target: { label: string; tables: number; rows: number };
  diff: { tables: TableDiff[]; upToDate: boolean };
  statements: string[];
  rowCounts: Record<string, number>;
}

export interface TableVerification {
  table: string;
  sourceRows: number;
  targetRows: number;
  sourceDigest: string;
  targetDigest: string;
  equal: boolean;
}

export interface ForeignKeyVerification {
  ok: boolean;
  source: number;
  target: number;
  missing: string[];
}

export interface MigrationVerification {
  ok: boolean;
  tables: TableVerification[];
  foreignKeys: ForeignKeyVerification;
  issues: string[];
}

export interface MigrationResult {
  plan: MigrationPlan;
  applied: boolean;
  verification?: MigrationVerification;
}

export function foreignKeyKey(fk: PostgresForeignKey): string {
  return `${fk.table}(${fk.columns.join(',')})->${fk.referencedTable}(${fk.referencedColumns.join(',')})`;
}

function sourceDigest(tables: SqliteTable[], rows: Map<string, Array<Record<string, unknown>>>): string {
  const ordered = orderTables(tables);
  const parts = ordered.map((table) => `${table.name}:${digestRows(rows.get(table.name) ?? [], table.columns)}`);
  return digestRows(
    [{ digest: parts.join('|') }],
    [{ name: 'digest', type: 'TEXT', notNull: true, primaryKey: false, defaultValue: null }],
  );
}

export function buildMigrationPlan(
  tables: SqliteTable[],
  rows: Map<string, Array<Record<string, unknown>>>,
  targetInfo: PostgresTargetInfo,
  targetLabel: string,
): MigrationPlan {
  const ordered = orderTables(tables);
  const rowCounts: Record<string, number> = {};
  const diffs: TableDiff[] = [];
  let sourceRows = 0;
  for (const table of ordered) {
    const count = rows.get(table.name)?.length ?? 0;
    rowCounts[table.name] = count;
    sourceRows += count;
    const existing = targetInfo.tables[table.name];
    const sourceColumns = table.columns.map((column) => column.name);
    const missingColumns = existing
      ? sourceColumns.filter((column) => !existing.columns.includes(column))
      : sourceColumns;
    const extraColumns = existing
      ? existing.columns.filter((column) => !sourceColumns.includes(column))
      : [];
    diffs.push({
      table: table.name,
      sourceRows: count,
      targetRows: existing ? existing.rowCount : null,
      targetExists: existing !== undefined,
      missingColumns,
      extraColumns,
    });
  }
  const targetTables = Object.values(targetInfo.tables);
  const upToDate =
    targetTables.length === ordered.length &&
    diffs.every(
      (diff) =>
        diff.targetExists &&
        diff.targetRows === diff.sourceRows &&
        diff.missingColumns.length === 0 &&
        diff.extraColumns.length === 0,
    );
  return {
    migration: 'sqlite_to_postgres',
    source: {
      tables: ordered.map((table) => table.name),
      rows: sourceRows,
      digest: sourceDigest(ordered, rows),
    },
    target: {
      label: targetLabel,
      tables: targetTables.length,
      rows: targetTables.reduce((sum, table) => sum + table.rowCount, 0),
    },
    diff: { tables: diffs, upToDate },
    statements: schemaStatements(ordered),
    rowCounts,
  };
}

function verifyMigration(
  tables: SqliteTable[],
  rows: Map<string, Array<Record<string, unknown>>>,
  targetInfo: PostgresTargetInfo,
  targetRows: Map<string, Array<Record<string, unknown>>>,
): MigrationVerification {
  const ordered = orderTables(tables);
  const issues: string[] = [];
  const tableResults: TableVerification[] = [];
  for (const table of ordered) {
    const source = rows.get(table.name) ?? [];
    const target = targetRows.get(table.name) ?? [];
    const sourceDigest = digestRows(source, table.columns);
    const targetDigest = digestRows(target, table.columns);
    const equal =
      source.length === target.length &&
      sourceDigest === targetDigest &&
      targetInfo.tables[table.name]?.columns.join(',') ===
        table.columns.map((column) => column.name).join(',');
    if (!equal) {
      if (source.length !== target.length) {
        issues.push(
          `${table.name}: row count ${source.length} (source) != ${target.length} (target)`,
        );
      } else if (sourceDigest !== targetDigest) {
        issues.push(`${table.name}: row content digest differs`);
      } else {
        issues.push(`${table.name}: column set differs at the target`);
      }
    }
    tableResults.push({
      table: table.name,
      sourceRows: source.length,
      targetRows: target.length,
      sourceDigest,
      targetDigest,
      equal,
    });
  }

  const sourceKeys = new Set(tables.flatMap((table) => table.foreignKeys.map(foreignKeyKey)));
  const targetKeys = new Set(targetInfo.foreignKeys.map(foreignKeyKey));
  const missing = [...sourceKeys].filter((key) => !targetKeys.has(key)).sort();
  if (missing.length > 0) {
    issues.push(`${missing.length} foreign key(s) missing at the target: ${missing.join('; ')}`);
  }

  return {
    ok: issues.length === 0,
    tables: tableResults,
    foreignKeys: {
      ok: missing.length === 0,
      source: sourceKeys.size,
      target: targetKeys.size,
      missing,
    },
    issues,
  };
}

export async function migrateSqliteToPostgres(options: {
  db: SqliteQueryable;
  target: PostgresTarget;
  dryRun?: boolean;
}): Promise<MigrationResult> {
  const { db, target } = options;
  const dryRun = options.dryRun === true;
  const tables = readSqliteTables(db);
  const ordered = orderTables(tables);
  const rows = new Map<string, Array<Record<string, unknown>>>();
  for (const table of ordered) {
    rows.set(table.name, readSqliteRows(db, table.name));
  }
  const targetInfo = await target.inspect();
  const plan = buildMigrationPlan(tables, rows, targetInfo, target.describe());
  if (dryRun) {
    return { plan, applied: false };
  }

  const copies: PostgresCopy[] = ordered.map((table) => ({
    table: table.name,
    columns: table.columns.map((column) => column.name),
    affinities: table.columns.map((column) => sqliteAffinity(column.type)),
    rows: (rows.get(table.name) ?? []).map((row) =>
      table.columns.map((column) => row[column.name] ?? null),
    ),
  }));
  await target.apply(plan.statements, copies, identityColumns(ordered));

  const afterInfo = await target.inspect();
  const targetRows = new Map<string, Array<Record<string, unknown>>>();
  for (const table of ordered) {
    const columns = table.columns.map((column) => column.name);
    targetRows.set(table.name, await target.readRows(table.name, columns));
  }
  const verification = verifyMigration(tables, rows, afterInfo, targetRows);
  return { plan, applied: true, verification };
}
