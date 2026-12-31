/**
 * SQLite schema reading and PostgreSQL DDL translation.
 *
 * Seeds a real in-memory SQLite database with better-sqlite3 (tables, a
 * composite primary key, foreign keys with actions, indexes, an inline UNIQUE
 * constraint, an FTS5 virtual table and every column affinity) and checks the
 * reader and the pure DDL planner against it.
 */

import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import {
  digestRows,
  normalizeCell,
  quoteIdent,
  readSqliteTables,
  sqliteAffinity,
  type SqliteQueryable,
} from '../sqlite-schema.js';
import {
  foreignKeyDdl,
  identityColumns,
  indexDdl,
  isRowidAlias,
  orderTables,
  postgresType,
  schemaStatements,
  tableDdl,
} from '../postgres-plan.js';

const _require = createRequire(import.meta.url);
type MemoryDb = SqliteQueryable & {
  close(): void;
  exec(sql: string): void;
  prepare(sql: string): { run(...params: unknown[]): unknown; all(...params: unknown[]): unknown[] };
};
const openMemory = (): MemoryDb => new (_require('better-sqlite3') as new (file: string) => MemoryDb)(':memory:');

function seedSqlite(): SqliteQueryable {
  const db = openMemory();
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      model TEXT,
      cwd TEXT,
      started_at INTEGER NOT NULL,
      ended_at INTEGER
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      ts INTEGER NOT NULL
    );
    CREATE INDEX idx_messages_session ON messages(session_id);
    CREATE UNIQUE INDEX idx_messages_role ON messages(session_id, role);
    CREATE INDEX idx_messages_partial ON messages(content) WHERE role = 'user';
    CREATE VIRTUAL TABLE messages_fts USING fts5(
      content, session_id UNINDEXED, role UNINDEXED,
      content='messages', content_rowid='id'
    );
    CREATE TABLE graph_nodes (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      props TEXT,
      ts INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE graph_edges (
      src TEXT NOT NULL,
      dst TEXT NOT NULL,
      rel TEXT NOT NULL,
      PRIMARY KEY (src, dst, rel),
      FOREIGN KEY (src) REFERENCES graph_nodes(id) ON DELETE CASCADE,
      FOREIGN KEY (dst) REFERENCES graph_nodes(id) ON DELETE CASCADE
    );
    CREATE TABLE blobs (
      id INTEGER PRIMARY KEY,
      payload BLOB NOT NULL,
      weight REAL,
      amount NUMERIC
    );
  `);
  db.prepare('INSERT INTO sessions (id, started_at) VALUES (?, ?)').run('s1', 1);
  db.prepare('INSERT INTO messages (session_id, role, content, ts) VALUES (?, ?, ?, ?)').run('s1', 'user', 'hi', 2);
  db.prepare('INSERT INTO messages (session_id, role, content, ts) VALUES (?, ?, ?, ?)').run('s1', 'assistant', 'hello', 3);
  return db;
}

describe('sqlite schema reader', () => {
  it('maps SQLite type affinity and quotes identifiers', () => {
    expect(sqliteAffinity('INTEGER')).toBe('integer');
    expect(sqliteAffinity('TINYINT')).toBe('integer');
    expect(sqliteAffinity('VARCHAR(64)')).toBe('text');
    expect(sqliteAffinity('CLOB')).toBe('text');
    expect(sqliteAffinity('')).toBe('text');
    expect(sqliteAffinity('BLOB')).toBe('blob');
    expect(sqliteAffinity('REAL')).toBe('real');
    expect(sqliteAffinity('DOUBLE')).toBe('real');
    expect(sqliteAffinity('NUMERIC')).toBe('numeric');
    expect(sqliteAffinity('DECIMAL(10,2)')).toBe('numeric');
    expect(quoteIdent('odd"name')).toBe('"odd""name"');
  });

  it('reads tables, columns, primary keys, foreign keys, indexes and row counts', () => {
    const db = seedSqlite();
    const tables = readSqliteTables(db);
    db.close();
    const names = tables.map((table) => table.name);
    expect(names).toContain('sessions');
    expect(names).toContain('messages');
    expect(names).not.toContain('messages_fts');
    expect(names.some((name) => name.startsWith('messages_fts_'))).toBe(false);
    expect(names.some((name) => name.startsWith('sqlite_'))).toBe(false);

    const byName = new Map(tables.map((table) => [table.name, table]));
    const messages = byName.get('messages')!;
    expect(messages.rowCount).toBe(2);
    expect(messages.primaryKey).toEqual(['id']);
    expect(messages.columns.find((col) => col.name === 'id')).toMatchObject({
      primaryKey: true,
      notNull: false,
      type: 'INTEGER',
    });
    expect(messages.columns.find((col) => col.name === 'session_id')).toMatchObject({
      notNull: true,
    });
    expect(messages.foreignKeys).toEqual([
      {
        table: 'messages',
        columns: ['session_id'],
        referencedTable: 'sessions',
        referencedColumns: ['id'],
        onUpdate: 'NO ACTION',
        onDelete: 'NO ACTION',
      },
    ]);
    expect(messages.indexes.map((index) => index.name).sort()).toEqual([
      'idx_messages_partial',
      'idx_messages_role',
      'idx_messages_session',
    ]);
    expect(messages.indexes.find((index) => index.name === 'idx_messages_role')).toMatchObject({
      unique: true,
      columns: ['session_id', 'role'],
      partial: false,
    });
    expect(messages.indexes.find((index) => index.name === 'idx_messages_partial')?.partial).toBe(true);

    const edges = byName.get('graph_edges')!;
    expect(edges.primaryKey).toEqual(['src', 'dst', 'rel']);
    expect(edges.foreignKeys).toHaveLength(2);
    expect(edges.foreignKeys).toContainEqual({
      table: 'graph_edges',
      columns: ['src'],
      referencedTable: 'graph_nodes',
      referencedColumns: ['id'],
      onUpdate: 'NO ACTION',
      onDelete: 'CASCADE',
    });

    const nodes = byName.get('graph_nodes')!;
    expect(nodes.columns.find((col) => col.name === 'ts')?.defaultValue).toBe('0');
    expect(byName.get('sessions')!.rowCount).toBe(1);
  });

  it('keeps composite primary-key order, inline UNIQUE constraints and exact rowid aliases', () => {
    const db = openMemory();
    db.exec(`
      CREATE TABLE pairs (
        a INTEGER NOT NULL,
        b TEXT NOT NULL,
        PRIMARY KEY (b, a)
      );
      CREATE TABLE users (
        id INTEGER PRIMARY KEY,
        email TEXT UNIQUE,
        org TEXT,
        UNIQUE (org, email)
      );
      CREATE TABLE ints (
        id INT PRIMARY KEY,
        name TEXT
      );
    `);
    const tables = readSqliteTables(db);
    db.close();
    const byName = new Map(tables.map((table) => [table.name, table]));

    const pairs = byName.get('pairs')!;
    expect(pairs.primaryKey).toEqual(['b', 'a']);
    expect(tableDdl(pairs)).toContain('PRIMARY KEY ("b", "a")');

    const users = byName.get('users')!;
    const unique = users.indexes.filter((index) => index.unique).map((index) => `${index.name}:${index.columns.join(',')}`);
    expect(unique).toContain('uq_users_email:email');
    expect(unique).toContain('uq_users_org_email:org,email');

    const intPk = { name: 'id', type: 'INT', notNull: false, primaryKey: true, defaultValue: null };
    expect(isRowidAlias(intPk)).toBe(false);
    expect(isRowidAlias({ ...intPk, type: 'INTEGER' })).toBe(true);
    expect(identityColumns([users])).toEqual([{ table: 'users', column: 'id' }]);
    expect(identityColumns([byName.get('ints')!])).toEqual([]);
    expect(tableDdl(byName.get('ints')!)).not.toContain('IDENTITY');
  });
});

describe('postgres DDL planner', () => {
  it('maps SQLite affinities to Postgres types', () => {
    expect(postgresType('INTEGER')).toBe('BIGINT');
    expect(postgresType('TEXT')).toBe('TEXT');
    expect(postgresType('VARCHAR(64)')).toBe('TEXT');
    expect(postgresType('')).toBe('TEXT');
    expect(postgresType('REAL')).toBe('DOUBLE PRECISION');
    expect(postgresType('BLOB')).toBe('BYTEA');
    expect(postgresType('NUMERIC')).toBe('NUMERIC');
  });

  it('renders identity primary keys, defaults, foreign keys and indexes', () => {
    const db = seedSqlite();
    const tables = readSqliteTables(db);
    db.close();
    const byName = new Map(tables.map((table) => [table.name, table]));

    const messages = tableDdl(byName.get('messages')!);
    expect(messages).toContain('"id" BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY');
    expect(messages).toContain('"session_id" TEXT NOT NULL');
    expect(messages).not.toContain('FOREIGN KEY');

    const fk = foreignKeyDdl(byName.get('messages')!);
    expect(fk).toEqual([
      'ALTER TABLE "messages" ADD CONSTRAINT "fk_messages_0_session_id" FOREIGN KEY ("session_id") REFERENCES "sessions" ("id") DEFERRABLE INITIALLY IMMEDIATE;',
    ]);

    const edges = tableDdl(byName.get('graph_edges')!);
    expect(edges).toContain('PRIMARY KEY ("src", "dst", "rel")');
    const edgeFks = foreignKeyDdl(byName.get('graph_edges')!);
    expect(edgeFks).toHaveLength(2);
    expect(edgeFks[0]).toContain('ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE');
    expect(new Set(edgeFks).size).toBe(2);

    const sessions = tableDdl(byName.get('sessions')!);
    expect(sessions).toContain('PRIMARY KEY ("id")');
    expect(sessions).not.toContain('IDENTITY');

    const nodes = tableDdl(byName.get('graph_nodes')!);
    expect(nodes).toContain('"ts" BIGINT NOT NULL DEFAULT 0');

    const indexes = indexDdl(byName.get('messages')!);
    expect(indexes.some((sql) => sql.startsWith('CREATE UNIQUE INDEX IF NOT EXISTS "idx_messages_role"'))).toBe(true);
    expect(indexes.some((sql) => sql.includes('idx_messages_session'))).toBe(true);
    expect(indexes.some((sql) => sql.includes('idx_messages_partial'))).toBe(false);
  });

  it('orders tables so referenced tables come first and emits the full statement list', () => {
    const db = seedSqlite();
    const tables = readSqliteTables(db);
    db.close();
    const order = orderTables(tables).map((table) => table.name);
    expect(order.indexOf('sessions')).toBeLessThan(order.indexOf('messages'));
    expect(order.indexOf('graph_nodes')).toBeLessThan(order.indexOf('graph_edges'));

    const statements = schemaStatements(tables);
    const lastCreate = statements.map((sql) => sql.startsWith('CREATE TABLE')).lastIndexOf(true);
    const firstAlter = statements.findIndex((sql) => sql.startsWith('ALTER TABLE'));
    expect(firstAlter).toBeGreaterThan(lastCreate);
    expect(statements.some((sql) => sql.includes('CREATE TABLE IF NOT EXISTS "messages"'))).toBe(true);
    expect(statements.some((sql) => sql.includes('messages_fts'))).toBe(false);
    expect(statements.filter((sql) => sql.startsWith('ALTER TABLE'))).toHaveLength(3);
  });

  it('emits both tables before the foreign keys for a reference cycle', () => {
    const db = openMemory();
    db.exec(`
      CREATE TABLE a (id TEXT PRIMARY KEY, b_id TEXT REFERENCES b(id));
      CREATE TABLE b (id TEXT PRIMARY KEY, a_id TEXT REFERENCES a(id));
      CREATE TABLE self_ref (id TEXT PRIMARY KEY, parent_id TEXT REFERENCES self_ref(id));
    `);
    const tables = readSqliteTables(db);
    db.close();
    const statements = schemaStatements(tables);
    const creates = statements.filter((sql) => sql.startsWith('CREATE TABLE'));
    const alters = statements.filter((sql) => sql.startsWith('ALTER TABLE'));
    expect(creates).toHaveLength(3);
    expect(alters).toHaveLength(3);
    expect(statements.lastIndexOf(creates[creates.length - 1]!)).toBeLessThan(statements.indexOf(alters[0]!));
    expect(alters.some((sql) => sql.includes('"self_ref" ("id") DEFERRABLE INITIALLY IMMEDIATE'))).toBe(true);
  });

  it('finds the identity columns that need setval after a copy', () => {
    const db = seedSqlite();
    const tables = readSqliteTables(db);
    db.close();
    const identity = identityColumns(tables);
    expect(identity).toContainEqual({ table: 'messages', column: 'id' });
    expect(identity).toContainEqual({ table: 'blobs', column: 'id' });
    expect(identity.some((entry) => entry.table === 'sessions')).toBe(false);
    expect(identity.some((entry) => entry.table === 'graph_edges')).toBe(false);
  });

  it('normalises cells and digests rows order-independently', () => {
    expect(normalizeCell(42, 'integer')).toBe('42');
    expect(normalizeCell('42', 'integer')).toBe('42');
    expect(normalizeCell(1.5, 'real')).toBe(1.5);
    expect(normalizeCell(Buffer.from('abc'), 'blob')).toBe('YWJj');
    expect(normalizeCell('\\x616263', 'blob')).toBe('YWJj');
    expect(normalizeCell('abc', 'blob')).toBe('YWJj');
    expect(normalizeCell(42, 'blob')).toBe(Buffer.from('42', 'utf8').toString('base64'));
    expect(normalizeCell(7, 'text')).toBe('7');
    expect(normalizeCell(null, 'text')).toBeNull();

    const columns = [
      { name: 'id', type: 'INTEGER', notNull: true, primaryKey: true, defaultValue: null },
      { name: 'body', type: 'TEXT', notNull: true, primaryKey: false, defaultValue: null },
    ];
    expect(digestRows([{ id: 1, body: 'a' }, { id: 2, body: 'b' }], columns)).toBe(
      digestRows([{ id: '2', body: 'b' }, { id: 1, body: 'a' }], columns),
    );
    expect(digestRows([{ id: 1, body: 'a' }], columns)).not.toBe(
      digestRows([{ id: 1, body: 'b' }], columns),
    );
  });
});
