/**
 * dirgha db — store migration (SQLite → PostgreSQL).
 *
 * Licensed under the Apache License, Version 2.0.
 */

export {
  digestRows,
  normalizeCell,
  openSqliteDatabase,
  quoteIdent,
  readSqliteRows,
  readSqliteTables,
  sqliteAffinity,
  type PgAffinity,
  type SqliteColumn,
  type SqliteForeignKey,
  type SqliteHandle,
  type SqliteIndex,
  type SqliteQueryable,
  type SqliteTable,
} from './sqlite-schema.js';
export {
  foreignKeyDdl,
  identityColumns,
  indexDdl,
  isRowidAlias,
  orderTables,
  postgresType,
  schemaStatements,
  tableDdl,
} from './postgres-plan.js';
