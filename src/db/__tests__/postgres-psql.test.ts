/**
 * The psql-backed PostgreSQL target: SQL builders, the single-transaction
 * apply script, catalog inspection and credential-free labels — driven by an
 * injected runner so no database server is needed.
 */

import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  applyScript,
  createPsqlTarget,
  describePostgresUrl,
  insertStatements,
  sequenceStatement,
} from '../index.js';
import type { CommandRunner } from '../../git/runner.js';

describe('psql SQL builders', () => {
  it('quotes literals by affinity and batches inserts', () => {
    const statements = insertStatements(
      {
        table: 'messages',
        columns: ['id', 'content', 'payload', 'weight'],
        affinities: ['integer', 'text', 'blob', 'real'],
        rows: [
          [1, "it's fine", Buffer.from('abc'), 1.5],
          [2, 42, 'plain text', null],
        ],
      },
      1,
    );
    expect(statements).toHaveLength(2);
    expect(statements[0]).toContain("1, 'it''s fine', '\\x616263'::bytea, 1.5");
    expect(statements[1]).toContain("2, '42', '\\x706c61696e2074657874'::bytea, NULL");
  });

  it('restarts an identity sequence at 1 for an empty table', () => {
    const sql = sequenceStatement({ table: 'messages', column: 'id' });
    expect(sql).toContain("pg_get_serial_sequence('\"messages\"', 'id')");
    expect(sql).toContain('COALESCE((SELECT MAX("id") FROM "messages"), 1)');
    expect(sql).toContain('EXISTS (SELECT 1 FROM "messages")');
  });

  it('defers foreign-key checks inside the apply script', () => {
    const script = applyScript(
      ['CREATE TABLE IF NOT EXISTS "a" (\n  "id" TEXT NOT NULL\n);'],
      [{ table: 'a', columns: ['id'], affinities: ['text'], rows: [['x']] }],
      [{ table: 'a', column: 'id' }],
    );
    const lines = script.trim().split('\n');
    const ddl = lines.findIndex((line) => line.startsWith('CREATE TABLE'));
    const deferred = lines.indexOf('SET CONSTRAINTS ALL DEFERRED;');
    const insert = lines.findIndex((line) => line.startsWith('INSERT INTO'));
    const setval = lines.findIndex((line) => line.startsWith('SELECT setval'));
    expect(ddl).toBeGreaterThanOrEqual(0);
    expect(deferred).toBeGreaterThan(ddl);
    expect(insert).toBeGreaterThan(deferred);
    expect(setval).toBeGreaterThan(insert);
  });

  it('never prints credentials in the target label', () => {
    expect(describePostgresUrl('postgres://user:secret@db.example.test:5433/dirgha')).toBe(
      'db.example.test:5433/dirgha',
    );
    expect(describePostgresUrl('postgresql://u:p@localhost/dirgha')).toBe('localhost:5432/dirgha');
    expect(describePostgresUrl('not a url')).toBe('postgres (unparseable connection string)');
    expect(createPsqlTarget('postgres://user:secret@localhost:5432/dirgha').describe()).toBe(
      'localhost:5432/dirgha',
    );
  });
});

describe('createPsqlTarget with an injected runner', () => {
  it('applies schema, rows and sequences through one --single-transaction file', async () => {
    const calls: string[][] = [];
    let script = '';
    const runner: CommandRunner = async (_command, args) => {
      calls.push(args);
      const fileIndex = args.indexOf('-f');
      if (fileIndex >= 0) script = await readFile(args[fileIndex + 1]!, 'utf8');
      return { stdout: '', stderr: '', exitCode: 0 };
    };
    const target = createPsqlTarget('postgres://localhost:5432/dirgha', { runner });
    await target.apply(
      ['ALTER TABLE "messages" ADD CONSTRAINT "fk" FOREIGN KEY ("session_id") REFERENCES "sessions" ("id") DEFERRABLE INITIALLY IMMEDIATE;'],
      [{ table: 'messages', columns: ['id', 'content'], affinities: ['integer', 'text'], rows: [[1, 'hi']] }],
      [{ table: 'messages', column: 'id' }],
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('--single-transaction');
    expect(calls[0]).toContain('-f');
    expect(script).toContain('ALTER TABLE "messages" ADD CONSTRAINT "fk"');
    expect(script).toContain('SET CONSTRAINTS ALL DEFERRED;');
    expect(script).toContain('INSERT INTO "messages" ("id", "content") VALUES\n  (1, \'hi\');');
    expect(script).toContain('setval');
  });

  it('surfaces a psql failure with the exit code', async () => {
    const runner: CommandRunner = async () => ({
      stdout: '',
      stderr: 'ERROR: relation "messages" does not exist',
      exitCode: 3,
    });
    const target = createPsqlTarget('postgres://localhost:5432/dirgha', { runner });
    await expect(target.apply(['CREATE TABLE x (id INT);'], [], [])).rejects.toThrow(
      /psql failed \(exit 3\): ERROR: relation "messages" does not exist/,
    );
  });

  it('inspects tables, row counts and ordered composite foreign keys', async () => {
    const runner: CommandRunner = async (_command, args) => {
      const sql = args[args.length - 1]!;
      if (sql.includes('information_schema.columns')) {
        return {
          stdout: JSON.stringify([
            { table_name: 'parents', column_name: 'a' },
            { table_name: 'parents', column_name: 'b' },
            { table_name: 'children', column_name: 'pa' },
            { table_name: 'children', column_name: 'pb' },
          ]),
          stderr: '',
          exitCode: 0,
        };
      }
      if (sql.includes('COUNT(*)')) {
        return { stdout: JSON.stringify([{ n: '4' }]), stderr: '', exitCode: 0 };
      }
      if (sql.includes('pg_constraint')) {
        return {
          stdout: JSON.stringify([
            { cname: 'fk_children_0', table_name: 'children', column_name: 'pa', ref_table: 'parents', ref_column: 'a', pos: 1 },
            { cname: 'fk_children_0', table_name: 'children', column_name: 'pb', ref_table: 'parents', ref_column: 'b', pos: 2 },
          ]),
          stderr: '',
          exitCode: 0,
        };
      }
      if (sql.includes('SELECT "pa", "pb" FROM "children"')) {
        return { stdout: JSON.stringify([{ pa: 'x', pb: 'y' }]), stderr: '', exitCode: 0 };
      }
      return { stdout: '[]', stderr: '', exitCode: 0 };
    };
    const target = createPsqlTarget('postgres://localhost:5432/dirgha', { runner });
    const info = await target.inspect();
    expect(info.tables.parents).toEqual({ columns: ['a', 'b'], rowCount: 4 });
    expect(info.foreignKeys).toEqual([
      {
        table: 'children',
        columns: ['pa', 'pb'],
        referencedTable: 'parents',
        referencedColumns: ['a', 'b'],
      },
    ]);
    expect(await target.readRows('children', ['pa', 'pb'])).toEqual([{ pa: 'x', pb: 'y' }]);
  });
});
