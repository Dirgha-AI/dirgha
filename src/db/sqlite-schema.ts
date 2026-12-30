/**
 * db/sqlite-schema.ts — read a SQLite store's schema and rows for migration.
 *
 * Uses better-sqlite3 (already a dependency) through a minimal queryable
 * interface. SQLite-only artefacts (`sqlite_*` tables, FTS5 virtual tables and
 * their shadow tables) are skipped: Postgres has its own full-text search.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const _require = createRequire(import.meta.url);

export type PgAffinity = 'integer' | 'real' | 'blob' | 'text' | 'numeric';

export interface SqliteColumn {
  name: string;
  /** Declared type exactly as SQLite reports it (may be empty). */
  type: string;
  notNull: boolean;
  primaryKey: boolean;
  /** SQLite default expression, verbatim, or null. */
  defaultValue: string | null;
}

export interface SqliteForeignKey {
  table: string;
  columns: string[];
  referencedTable: string;
  referencedColumns: string[];
  onUpdate: string;
  onDelete: string;
}

export interface SqliteIndex {
  name: string;
  unique: boolean;
  columns: string[];
  partial: boolean;
}

export interface SqliteTable {
  name: string;
  columns: SqliteColumn[];
  primaryKey: string[];
  foreignKeys: SqliteForeignKey[];
  indexes: SqliteIndex[];
  rowCount: number;
}

export interface SqliteQueryable {
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
}

export interface SqliteHandle extends SqliteQueryable {
  close(): void;
}

/**
 * SQLite's type-affinity rules (https://www.sqlite.org/datatype3.html §3.1),
 * with one deliberate deviation: an empty declared type maps to `text`
 * instead of SQLite's BLOB affinity, because untyped columns normally hold
 * text or numbers and TEXT is the useful PostgreSQL type for both.
 */
export function sqliteAffinity(declared: string): PgAffinity {
  const type = declared.toUpperCase();
  if (type.includes('INT')) return 'integer';
  if (type.includes('CHAR') || type.includes('CLOB') || type.includes('TEXT')) return 'text';
  if (type.trim() === '') return 'text';
  if (type.includes('BLOB')) return 'blob';
  if (type.includes('REAL') || type.includes('FLOA') || type.includes('DOUB')) return 'real';
  return 'numeric';
}

export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** Open a SQLite file read-only with the store's existing dependency. */
export function openSqliteDatabase(path: string): SqliteHandle {
  const Database = _require('better-sqlite3') as new (
    file: string,
    options?: { readonly?: boolean; fileMustExist?: boolean },
  ) => SqliteHandle;
  return new Database(path, { readonly: true, fileMustExist: true });
}

function normaliseAction(action: string): string {
  const upper = (action || '').toUpperCase().replace(/\s+/g, ' ').trim();
  return upper === '' ? 'NO ACTION' : upper;
}

/** Read every migratable table, its columns, primary key, foreign keys and indexes. */
export function readSqliteTables(db: SqliteQueryable): SqliteTable[] {
  const master = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all() as Array<{ name: string; sql: string | null }>;

  const virtual = new Set(
    master
      .filter((row) => row.sql !== null && /^CREATE\s+VIRTUAL\s+TABLE/i.test(row.sql.trim()))
      .map((row) => row.name),
  );
  const isShadow = (name: string): boolean =>
    [...virtual].some((name0) => name.startsWith(`${name0}_`));

  const tables: SqliteTable[] = [];
  for (const row of master) {
    const name = row.name;
    if (name.startsWith('sqlite_') || virtual.has(name) || isShadow(name)) continue;

    const columnInfo = db
      .prepare(`PRAGMA table_info(${quoteIdent(name)})`)
      .all() as Array<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
      pk: number;
    }>;
    const columns = columnInfo.map((col) => ({
      name: col.name,
      type: col.type ?? '',
      notNull: col.notnull === 1,
      primaryKey: col.pk > 0,
      defaultValue: col.dflt_value,
    }));
    // `pk` is the 1-based position inside a composite primary key, which can
    // differ from the column declaration order.
    const primaryKey = columnInfo
      .filter((col) => col.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((col) => col.name);

    const fkRows = db
      .prepare(`PRAGMA foreign_key_list(${quoteIdent(name)})`)
      .all() as Array<{
      id: number;
      seq: number;
      table: string;
      from: string;
      to: string | null;
      on_update: string;
      on_delete: string;
    }>;
    const foreignKeys: SqliteForeignKey[] = [];
    const byId = new Map<number, typeof fkRows>();
    for (const fk of fkRows) {
      const list = byId.get(fk.id) ?? [];
      list.push(fk);
      byId.set(fk.id, list);
    }
    for (const group of [...byId.values()].sort((a, b) => a[0].id - b[0].id)) {
      const ordered = [...group].sort((a, b) => a.seq - b.seq);
      const referencedColumns = ordered.map((fk) => fk.to ?? '');
      if (referencedColumns.some((col) => col === '')) {
        const target = master.find((entry) => entry.name === ordered[0].table);
        const targetPk = target
          ? (db.prepare(`PRAGMA table_info(${quoteIdent(target.name)})`).all() as Array<{
              name: string;
              pk: number;
            }>)
              .filter((col) => col.pk > 0)
              .sort((a, b) => a.pk - b.pk)
              .map((col) => col.name)
          : [];
        for (let i = 0; i < referencedColumns.length; i += 1) {
          if (referencedColumns[i] === '') referencedColumns[i] = targetPk[i] ?? '';
        }
      }
      foreignKeys.push({
        table: name,
        columns: ordered.map((fk) => fk.from),
        referencedTable: ordered[0].table,
        referencedColumns,
        onUpdate: normaliseAction(ordered[0].on_update),
        onDelete: normaliseAction(ordered[0].on_delete),
      });
    }

    const indexRows = db
      .prepare(`PRAGMA index_list(${quoteIdent(name)})`)
      .all() as Array<{ name: string; unique: number; origin: string; partial: number }>;
    const indexes: SqliteIndex[] = [];
    for (const index of indexRows) {
      // 'c' = CREATE INDEX, 'u' = inline UNIQUE constraint, 'pk' = primary key.
      if (index.origin !== 'c' && index.origin !== 'u') continue;
      const info = db
        .prepare(`PRAGMA index_info(${quoteIdent(index.name)})`)
        .all() as Array<{ seqno: number; name: string | null }>;
      const indexColumns = info
        .sort((a, b) => a.seqno - b.seqno)
        .map((entry) => entry.name)
        .filter((entry): entry is string => entry !== null);
      if (indexColumns.length === 0) continue;
      const autoNamed = index.name.startsWith('sqlite_autoindex_');
      indexes.push({
        name: autoNamed
          ? `uq_${name}_${indexColumns.join('_')}`.replace(/[^A-Za-z0-9_]/g, '_')
          : index.name,
        unique: index.unique === 1,
        columns: indexColumns,
        partial: index.partial === 1,
      });
    }

    const countRow = db
      .prepare(`SELECT COUNT(*) AS count FROM ${quoteIdent(name)}`)
      .all() as Array<{ count: number }>;
    tables.push({
      name,
      columns,
      primaryKey,
      foreignKeys,
      indexes,
      rowCount: Number(countRow[0]?.count ?? 0),
    });
  }
  return tables;
}

export function readSqliteRows(
  db: SqliteQueryable,
  table: string,
): Array<Record<string, unknown>> {
  return db.prepare(`SELECT * FROM ${quoteIdent(table)}`).all() as Array<
    Record<string, unknown>
  >;
}

/** Normalise one cell so SQLite and Postgres values compare equal. */
export function normalizeCell(value: unknown, affinity: PgAffinity): unknown {
  if (value === null || value === undefined) return null;
  switch (affinity) {
    case 'integer': {
      if (typeof value === 'bigint') return value.toString();
      if (typeof value === 'number') return String(Math.trunc(value));
      return String(value).trim();
    }
    case 'real':
    case 'numeric':
      return Number(value);
    case 'blob': {
      if (Buffer.isBuffer(value)) return value.toString('base64');
      if (value instanceof Uint8Array) return Buffer.from(value).toString('base64');
      if (typeof value === 'string') {
        // psql returns bytea as `\x<hex>`; a plain string is text stored in a
        // BLOB-affinity column and is compared by its UTF-8 bytes.
        if (value.startsWith('\\x')) return Buffer.from(value.slice(2), 'hex').toString('base64');
        return Buffer.from(value, 'utf8').toString('base64');
      }
      return Buffer.from(String(value), 'utf8').toString('base64');
    }
    default: {
      if (value instanceof Uint8Array) return Buffer.from(value).toString('base64');
      return String(value);
    }
  }
}

/**
 * Order-independent digest of a table's rows, normalised per column affinity.
 * Both sides of the migration compute this so any content difference shows up
 * even when the row counts match.
 */
export function digestRows(
  rows: Array<Record<string, unknown>>,
  columns: SqliteColumn[],
): string {
  const lines = rows.map((row) =>
    JSON.stringify(
      columns.map((column) => normalizeCell(row[column.name], sqliteAffinity(column.type))),
    ),
  );
  lines.sort();
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}
