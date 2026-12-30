/**
 * SQLite → PostgreSQL migration: plan, apply, verify and the signed receipt.
 *
 * The tests seed a real SQLite database with better-sqlite3 and drive the
 * migration against an in-memory target that honours the same `PostgresTarget`
 * contract as `createPsqlTarget` (schema statements + row copies in one
 * transaction, catalog inspection for verification).
 */

import { createRequire } from 'node:module';
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  buildDbMigrationReceiptPayload,
  digestRows,
  insertStatements,
  migrateSqliteToPostgres,
  normalizeCell,
  orderTables,
  postgresType,
  readSqliteTables,
  sequenceStatement,
  signDbMigrationReceipt,
  tableDdl,
  verifyDbMigrationReceipt,
  type PostgresCopy,
  type PostgresForeignKey,
  type PostgresSequence,
  type PostgresTarget,
  type PostgresTargetInfo,
  type SqliteQueryable,
} from '../index.js';

const _require = createRequire(import.meta.url);

function seedSqlite(): {
  db: SqliteQueryable;
  close: () => void;
  path: string;
} {
  const Database = _require('better-sqlite3') as new (
    file: string,
    options?: { readonly?: boolean },
  ) => SqliteQueryable & {
    close(): void;
    exec(sql: string): void;
    prepare(sql: string): { run(...params: unknown[]): unknown; all(...params: unknown[]): unknown[] };
  };
  const db = new Database(':memory:');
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
  const insertSession = db.prepare('INSERT INTO sessions (id, model, cwd, started_at) VALUES (?, ?, ?, ?)');
  insertSession.run('s1', 'model-a', '/work', 1700000000000);
  insertSession.run('s2', null, null, 1700000001000);
  const insertMessage = db.prepare(
    'INSERT INTO messages (session_id, role, content, ts) VALUES (?, ?, ?, ?)',
  );
  insertMessage.run('s1', 'user', 'hello world', 1700000000100);
  insertMessage.run('s1', 'assistant', 'hi there', 1700000000200);
  insertMessage.run('s2', 'user', "O'Brien line", 1700000000300);
  const insertNode = db.prepare('INSERT INTO graph_nodes (id, type, props) VALUES (?, ?, ?)');
  insertNode.run('n1', 'file', '{"path":"a.ts"}');
  insertNode.run('n2', 'file', null);
  const insertEdge = db.prepare('INSERT INTO graph_edges (src, dst, rel) VALUES (?, ?, ?)');
  insertEdge.run('n1', 'n2', 'imports');
  const insertBlob = db.prepare('INSERT INTO blobs (id, payload, weight, amount) VALUES (?, ?, ?, ?)');
  insertBlob.run(1, Buffer.from('exact bytes'), 1.5, 42);
  return {
    db,
    close: () => db.close(),
    path: ':memory:',
  };
}

interface MemoryTable {
  columns: string[];
  rows: Array<Record<string, unknown>>;
  foreignKeys: PostgresForeignKey[];
}

class MemoryPostgres implements PostgresTarget {
  readonly tables = new Map<string, MemoryTable>();
  applyCalls = 0;
  dropOneRowOf: string | null = null;

  describe(): string {
    return 'memory://postgres';
  }

  parseStatement(statement: string): void {
    const create = /^CREATE TABLE IF NOT EXISTS "((?:[^"]|"")+)" \(([\s\S]*)\);$/.exec(statement.trim());
    if (create) {
      const name = create[1].replace(/""/g, '"');
      const columns: string[] = [];
      const foreignKeys: PostgresForeignKey[] = [];
      for (const rawLine of create[2].split(/,\n/)) {
        const line = rawLine.trim().replace(/,$/, '');
        const fk = /^CONSTRAINT\s+"((?:[^"]|"")+)"\s+FOREIGN KEY\s*\(([^)]+)\)\s+REFERENCES\s+"((?:[^"]|"")+)"\s*\(([^)]+)\)/i.exec(
          line,
        );
        if (fk) {
          const cols = fk[2].split(',').map((value) => value.trim().replace(/^"|"$/g, ''));
          const refCols = fk[4].split(',').map((value) => value.trim().replace(/^"|"$/g, ''));
          foreignKeys.push({
            table: name,
            columns: cols,
            referencedTable: fk[3].replace(/""/g, '"'),
            referencedColumns: refCols,
          });
          continue;
        }
        const column = /^"((?:[^"]|"")+)"\s/.exec(line);
        if (column) columns.push(column[1].replace(/""/g, '"'));
      }
      this.tables.set(name, { columns, rows: [], foreignKeys });
      return;
    }
    if (/^CREATE (UNIQUE )?INDEX /i.test(statement.trim())) return;
    throw new Error(`memory target cannot apply statement: ${statement.slice(0, 80)}`);
  }

  async inspect(): Promise<PostgresTargetInfo> {
    const tables: PostgresTargetInfo['tables'] = {};
    const foreignKeys: PostgresForeignKey[] = [];
    for (const [name, table] of this.tables) {
      tables[name] = { columns: [...table.columns], rowCount: table.rows.length };
      foreignKeys.push(...table.foreignKeys);
    }
    return { tables, foreignKeys };
  }

  async apply(
    statements: string[],
    copies: PostgresCopy[],
    _sequences: PostgresSequence[],
  ): Promise<void> {
    this.applyCalls += 1;
    for (const statement of statements) this.parseStatement(statement);
    for (const copy of copies) {
      const table = this.tables.get(copy.table);
      if (!table) throw new Error(`no table ${copy.table}`);
      for (const row of copy.rows) {
        const record: Record<string, unknown> = {};
        copy.columns.forEach((column, index) => {
          record[column] = row[index];
        });
        table.rows.push(record);
      }
    }
  }

  async readRows(table: string, columns: string[]): Promise<Array<Record<string, unknown>>> {
    const target = this.tables.get(table);
    if (!target) return [];
    let rows = target.rows;
    if (this.dropOneRowOf === table && rows.length > 0) rows = rows.slice(0, -1);
    return rows.map((row) => {
      const out: Record<string, unknown> = {};
      for (const column of columns) out[column] = row[column];
      return out;
    });
  }

  async close(): Promise<void> {}
}

describe('sqlite→postgres type and DDL translation', () => {
  it('maps SQLite affinities to Postgres types', () => {
    expect(postgresType('INTEGER')).toBe('BIGINT');
    expect(postgresType('TEXT')).toBe('TEXT');
    expect(postgresType('VARCHAR(64)')).toBe('TEXT');
    expect(postgresType('REAL')).toBe('DOUBLE PRECISION');
    expect(postgresType('BLOB')).toBe('BYTEA');
    expect(postgresType('NUMERIC')).toBe('NUMERIC');
    expect(postgresType('')).toBe('BYTEA');
  });

  it('renders identity primary keys, defaults, foreign keys and indexes', () => {
    const seeded = seedSqlite();
    const tables = readSqliteTables(seeded.db);
    seeded.close();
    const byName = new Map(tables.map((table) => [table.name, table]));
    expect([...byName.keys()]).not.toContain('messages_fts');
    expect([...byName.keys()]).not.toContain('messages_fts_data');

    const messages = tableDdl(byName.get('messages')!);
    expect(messages).toContain('"id" BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY');
    expect(messages).toContain('"session_id" TEXT NOT NULL');
    expect(messages).toContain('FOREIGN KEY ("session_id") REFERENCES "sessions" ("id")');

    const edges = tableDdl(byName.get('graph_edges')!);
    expect(edges).toContain('PRIMARY KEY ("src", "dst", "rel")');
    expect(edges).toContain('ON DELETE CASCADE');

    const sessions = tableDdl(byName.get('sessions')!);
    expect(sessions).toContain('PRIMARY KEY ("id")');

    const order = orderTables(tables).map((table) => table.name);
    expect(order.indexOf('sessions')).toBeLessThan(order.indexOf('messages'));
    expect(order.indexOf('graph_nodes')).toBeLessThan(order.indexOf('graph_edges'));
  });

  it('quotes literals and batches inserts for psql', () => {
    const statements = insertStatements(
      {
        table: 'messages',
        columns: ['id', 'content', 'payload'],
        rows: [
          [1, "it's fine", Buffer.from('abc')],
          [2, null, null],
        ],
      },
      1,
    );
    expect(statements).toHaveLength(2);
    expect(statements[0]).toContain("'it''s fine'");
    expect(statements[0]).toContain("'\\x616263'::bytea");
    expect(statements[1]).toContain('NULL, NULL');
    expect(sequenceStatement({ table: 'messages', column: 'id' })).toContain(
      'pg_get_serial_sequence(\'"messages"\', \'id\')',
    );
  });

  it('normalises cells so both sides of the migration compare equal', () => {
    expect(normalizeCell(42, 'integer')).toBe('42');
    expect(normalizeCell('42', 'integer')).toBe('42');
    expect(normalizeCell(1.5, 'real')).toBe(1.5);
    expect(normalizeCell(Buffer.from('abc'), 'blob')).toBe('YWJj');
    expect(normalizeCell('\\x616263', 'blob')).toBe('YWJj');
    expect(normalizeCell(7, 'text')).toBe('7');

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

describe('migrateSqliteToPostgres', () => {
  it('dry run reports the diff and writes nothing to the target', async () => {
    const seeded = seedSqlite();
    const target = new MemoryPostgres();
    const result = await migrateSqliteToPostgres({ db: seeded.db, target, dryRun: true });
    seeded.close();

    expect(result.applied).toBe(false);
    expect(result.verification).toBeUndefined();
    expect(target.applyCalls).toBe(0);
    expect([...target.tables.keys()]).toHaveLength(0);
    expect(result.plan.diff.tables.every((diff) => !diff.targetExists)).toBe(true);
    expect(result.plan.rowCounts).toMatchObject({
      sessions: 2,
      messages: 3,
      graph_nodes: 2,
      graph_edges: 1,
      blobs: 1,
    });
    expect(result.plan.source.rows).toBe(9);
    expect(result.plan.source.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(result.plan.statements.some((s) => s.includes('CREATE TABLE IF NOT EXISTS "messages"'))).toBe(true);
  });

  it('round-trips a seeded database: every table, foreign key and count equal', async () => {
    const seeded = seedSqlite();
    const target = new MemoryPostgres();
    const result = await migrateSqliteToPostgres({ db: seeded.db, target });
    seeded.close();

    expect(result.applied).toBe(true);
    expect(result.verification?.ok).toBe(true);
    expect(result.verification?.issues).toEqual([]);
    expect(result.verification?.tables.every((table) => table.equal)).toBe(true);
    expect(result.verification?.tables.every((t) => t.sourceRows === t.targetRows)).toBe(true);
    expect(result.verification?.foreignKeys).toMatchObject({ ok: true, missing: [] });
    expect(result.verification?.foreignKeys.source).toBe(3);
    expect(target.tables.get('messages')?.rows).toHaveLength(3);
    expect(String(target.tables.get('messages')?.rows[2].content)).toBe("O'Brien line");
  });

  it('reports a failure when a target row is missing and names the table', async () => {
    const seeded = seedSqlite();
    const target = new MemoryPostgres();
    target.dropOneRowOf = 'messages';
    const result = await migrateSqliteToPostgres({ db: seeded.db, target });
    seeded.close();

    expect(result.verification?.ok).toBe(false);
    expect(result.verification?.issues.join('\n')).toContain('messages: row count 3 (source) != 2 (target)');
    const messages = result.verification?.tables.find((table) => table.table === 'messages');
    expect(messages?.equal).toBe(false);
  });

  it('reports a second run against an up-to-date target in the plan diff', async () => {
    const seeded = seedSqlite();
    const target = new MemoryPostgres();
    const first = await migrateSqliteToPostgres({ db: seeded.db, target });
    expect(first.verification?.ok).toBe(true);
    const second = await migrateSqliteToPostgres({ db: seeded.db, target, dryRun: true });
    seeded.close();
    expect(second.plan.diff.upToDate).toBe(true);
    expect(second.plan.diff.tables.every((diff) => diff.targetRows === diff.sourceRows)).toBe(true);
  });
});

describe('db.migration receipt', () => {
  it('signs and verifies offline; a dry run never claims verification', async () => {
    const seeded = seedSqlite();
    const target = new MemoryPostgres();
    const result = await migrateSqliteToPostgres({ db: seeded.db, target });
    seeded.close();

    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const keyId = 'test-key:db-migration';
    const payload = buildDbMigrationReceiptPayload({
      plan: result.plan,
      verification: result.verification,
      dryRun: false,
      issuedAt: '2026-12-31T00:00:00.000Z',
    });
    expect(payload.verification.ok).toBe(true);
    const receipt = signDbMigrationReceipt(payload, privateKey, {
      keyId,
      issuedAt: '2026-12-31T00:00:00.000Z',
    });
    const verified = verifyDbMigrationReceipt(receipt, {
      publicKey,
      keyId,
      now: new Date('2026-12-31T00:00:30.000Z'),
    });
    expect(verified.ok).toBe(true);
    expect(verified.kind).toBe('db.migration');

    const dryPayload = buildDbMigrationReceiptPayload({
      plan: result.plan,
      dryRun: true,
    });
    const dryReceipt = signDbMigrationReceipt(dryPayload, privateKey, { keyId });
    const dryVerified = verifyDbMigrationReceipt(dryReceipt, { publicKey, keyId });
    expect(dryVerified.ok).toBe(true);
    expect(dryPayload.verification.ok).toBe(false);
  });
});
