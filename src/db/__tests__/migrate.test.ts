/**
 * SQLite → PostgreSQL migration core: plan, apply, verify and the psql SQL
 * builders.
 *
 * A real SQLite database (better-sqlite3, in memory) is driven against an
 * in-memory target that honours the same `PostgresTarget` contract as
 * `createPsqlTarget`: schema statements + row copies in one transaction, and
 * catalog inspection for verification.
 */

import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import {
  createPsqlTarget,
  describePostgresUrl,
  insertStatements,
  migrateSqliteToPostgres,
  sequenceStatement,
  type PostgresCopy,
  type PostgresForeignKey,
  type PostgresSequence,
  type PostgresTarget,
  type PostgresTargetInfo,
  type SqliteQueryable,
} from '../index.js';

const _require = createRequire(import.meta.url);

function seedSqlite(): { db: SqliteQueryable; close: () => void } {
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
  return { db, close: () => db.close() };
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
    expect(result.plan.diff.upToDate).toBe(false);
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

  it('reports a second dry run against an up-to-date target as equal', async () => {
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

describe('psql target SQL builders', () => {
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

  it('never prints credentials in the target label', () => {
    expect(describePostgresUrl('postgres://user:secret@db.example.test:5433/dirgha')).toBe(
      'db.example.test:5433/dirgha',
    );
    expect(describePostgresUrl('postgresql://u:p@localhost/dirgha')).toBe('localhost:5432/dirgha');
    expect(describePostgresUrl('not a url')).toBe('postgres (unparseable connection string)');
    const target = createPsqlTarget('postgres://user:secret@localhost:5432/dirgha');
    expect(target.describe()).toBe('localhost:5432/dirgha');
  });
});
