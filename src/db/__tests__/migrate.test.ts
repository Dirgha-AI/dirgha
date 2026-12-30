/**
 * SQLite → PostgreSQL migration core: plan, apply and verify.
 *
 * A real SQLite database (better-sqlite3, in memory) is driven against the
 * in-memory `PostgresTarget` in ./support/memory-target.ts.
 */

import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { migrateSqliteToPostgres, type SqliteQueryable } from '../index.js';
import { MemoryPostgres } from './support/memory-target.js';

const _require = createRequire(import.meta.url);
type MemoryDb = SqliteQueryable & {
  close(): void;
  exec(sql: string): void;
  prepare(sql: string): { run(...params: unknown[]): unknown };
};
const openMemory = (): MemoryDb => new (_require('better-sqlite3') as new (file: string) => MemoryDb)(':memory:');

function seedSqlite(): { db: SqliteQueryable; close: () => void } {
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
    expect(target.sequences).toContainEqual({ table: 'messages', column: 'id' });
    expect(target.sequences).toContainEqual({ table: 'blobs', column: 'id' });
  });

  it('migrates a reference cycle and a self-reference (foreign keys deferred)', async () => {
    const db = openMemory();
    db.exec(`
      CREATE TABLE a (id TEXT PRIMARY KEY, b_id TEXT REFERENCES b(id));
      CREATE TABLE b (id TEXT PRIMARY KEY, a_id TEXT REFERENCES a(id));
      CREATE TABLE tree (id TEXT PRIMARY KEY, parent_id TEXT REFERENCES tree(id));
    `);
    db.exec('PRAGMA foreign_keys = OFF');
    db.prepare('INSERT INTO a (id, b_id) VALUES (?, ?)').run('a1', 'b1');
    db.prepare('INSERT INTO b (id, a_id) VALUES (?, ?)').run('b1', 'a1');
    db.prepare('INSERT INTO tree (id, parent_id) VALUES (?, ?)').run('child', 'root');
    db.prepare('INSERT INTO tree (id, parent_id) VALUES (?, ?)').run('root', null);
    const target = new MemoryPostgres();
    const result = await migrateSqliteToPostgres({ db, target });
    db.close();
    expect(result.verification?.ok).toBe(true);
    expect(result.verification?.foreignKeys.source).toBe(3);
    expect(result.verification?.foreignKeys.target).toBe(3);
    expect(result.plan.statements.filter((s) => s.startsWith('ALTER TABLE'))).toHaveLength(3);
    expect(target.tables.get('a')?.rows).toEqual([{ id: 'a1', b_id: 'b1' }]);
    expect(target.tables.get('b')?.rows).toEqual([{ id: 'b1', a_id: 'a1' }]);
    expect(target.tables.get('tree')?.rows).toHaveLength(2);
  });

  it('rejects a dangling foreign key at commit and leaves the target unchanged', async () => {
    const target = new MemoryPostgres();
    const statements = [
      'CREATE TABLE IF NOT EXISTS "parent" (\n  "id" TEXT NOT NULL,\n  PRIMARY KEY ("id")\n);',
      'CREATE TABLE IF NOT EXISTS "child" (\n  "id" TEXT NOT NULL,\n  "parent_id" TEXT,\n  PRIMARY KEY ("id")\n);',
      'ALTER TABLE "child" ADD CONSTRAINT "fk_child_0_parent_id" FOREIGN KEY ("parent_id") REFERENCES "parent" ("id") DEFERRABLE INITIALLY IMMEDIATE;',
    ];
    await expect(
      target.apply(
        statements,
        [
          { table: 'parent', columns: ['id'], affinities: ['text'], rows: [] },
          { table: 'child', columns: ['id', 'parent_id'], affinities: ['text', 'text'], rows: [['c1', 'missing']] },
        ],
        [],
      ),
    ).rejects.toThrow(/foreign key violation: child\(parent_id\) -> parent\(id\)/);
    expect(target.tables.get('child')?.rows).toEqual([]);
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

  it('reports a missing foreign key by name', async () => {
    const seeded = seedSqlite();
    const target = new MemoryPostgres();
    const originalInspect = target.inspect.bind(target);
    let first = true;
    target.inspect = async () => {
      const info = await originalInspect();
      if (first) {
        first = false;
        return info;
      }
      return { ...info, foreignKeys: info.foreignKeys.filter((fk) => fk.table !== 'messages') };
    };
    const result = await migrateSqliteToPostgres({ db: seeded.db, target });
    seeded.close();

    expect(result.verification?.ok).toBe(false);
    expect(result.verification?.foreignKeys.missing).toEqual(['messages(session_id)->sessions(id)']);
    expect(result.verification?.issues.join('\n')).toContain('messages(session_id)->sessions(id)');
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
