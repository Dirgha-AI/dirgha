/**
 * An in-memory `PostgresTarget` for tests: honours the same contract as the
 * psql target (schema statements + row copies in one apply, foreign keys
 * checked at commit as if deferred, catalog inspection, readRows) without a
 * database server.
 */

import type {
  PostgresCopy,
  PostgresForeignKey,
  PostgresSequence,
  PostgresTarget,
  PostgresTargetInfo,
} from '../../index.js';

interface MemoryTable {
  columns: string[];
  rows: Array<Record<string, unknown>>;
  foreignKeys: PostgresForeignKey[];
}

export class MemoryPostgres implements PostgresTarget {
  readonly tables = new Map<string, MemoryTable>();
  readonly sequences: PostgresSequence[] = [];
  applyCalls = 0;
  dropOneRowOf: string | null = null;

  describe(): string {
    return 'memory://postgres';
  }

  parseStatement(statement: string): void {
    const text = statement.trim();
    const create = /^CREATE TABLE IF NOT EXISTS "((?:[^"]|"")+)" \(([\s\S]*)\);$/.exec(text);
    if (create) {
      const name = create[1].replace(/""/g, '"');
      const columns: string[] = [];
      for (const rawLine of create[2].split(/,\n/)) {
        const line = rawLine.trim().replace(/,$/, '');
        if (/^(PRIMARY KEY|CONSTRAINT|FOREIGN KEY)\b/i.test(line)) continue;
        const column = /^"((?:[^"]|"")+)"\s/.exec(line);
        if (column) columns.push(column[1].replace(/""/g, '"'));
      }
      this.tables.set(name, { columns, rows: [], foreignKeys: [] });
      return;
    }
    const alter =
      /^ALTER TABLE "((?:[^"]|"")+)" ADD CONSTRAINT "((?:[^"]|"")+)" FOREIGN KEY \(([^)]+)\) REFERENCES "((?:[^"]|"")+)" \(([^)]+)\)/i.exec(
        text,
      );
    if (alter) {
      const clean = (value: string): string[] =>
        value.split(',').map((part) => part.trim().replace(/^"|"$/g, ''));
      const table = this.tables.get(alter[1].replace(/""/g, '"'));
      if (!table) throw new Error(`ALTER TABLE for unknown table ${alter[1]}`);
      table.foreignKeys.push({
        table: alter[1].replace(/""/g, '"'),
        columns: clean(alter[3]),
        referencedTable: alter[4].replace(/""/g, '"'),
        referencedColumns: clean(alter[5]),
      });
      return;
    }
    if (/^CREATE (UNIQUE )?INDEX /i.test(text)) return;
    throw new Error(`memory target cannot apply statement: ${text.slice(0, 80)}`);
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

  async apply(statements: string[], copies: PostgresCopy[], sequences: PostgresSequence[]): Promise<void> {
    this.applyCalls += 1;
    for (const statement of statements) this.parseStatement(statement);
    const staged = new Map<string, Array<Record<string, unknown>>>();
    for (const [name, table] of this.tables) staged.set(name, [...table.rows]);
    for (const copy of copies) {
      const rows = staged.get(copy.table);
      if (!rows) throw new Error(`no table ${copy.table}`);
      for (const row of copy.rows) {
        const record: Record<string, unknown> = {};
        copy.columns.forEach((column, index) => {
          record[column] = row[index];
        });
        rows.push(record);
      }
    }
    this.checkForeignKeys(staged);
    for (const [name, rows] of staged) this.tables.get(name)!.rows = rows;
    this.sequences.push(...sequences);
  }

  /** Foreign keys are validated at commit, like a DEFERRED constraint in Postgres. */
  private checkForeignKeys(rowsByTable: Map<string, Array<Record<string, unknown>>>): void {
    for (const [name, table] of this.tables) {
      for (const fk of table.foreignKeys) {
        const referenced = rowsByTable.get(fk.referencedTable) ?? [];
        for (const row of rowsByTable.get(name) ?? []) {
          if (fk.columns.some((column) => row[column] === null || row[column] === undefined)) continue;
          const match = referenced.some((other) =>
            fk.referencedColumns.every((column, index) => other[column] === row[fk.columns[index]!]),
          );
          if (!match) {
            throw new Error(
              `foreign key violation: ${name}(${fk.columns.join(',')}) -> ${fk.referencedTable}(${fk.referencedColumns.join(',')})`,
            );
          }
        }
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
