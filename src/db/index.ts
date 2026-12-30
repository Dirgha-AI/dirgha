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
export {
  buildMigrationPlan,
  foreignKeyKey,
  migrateSqliteToPostgres,
  type ForeignKeyVerification,
  type MigrationPlan,
  type MigrationResult,
  type MigrationVerification,
  type PostgresCopy,
  type PostgresForeignKey,
  type PostgresSequence,
  type PostgresTableInfo,
  type PostgresTarget,
  type PostgresTargetInfo,
  type TableDiff,
  type TableVerification,
} from './migrate.js';
export {
  DB_MIGRATION_KIND,
  DB_MIGRATION_SCHEMA,
  buildDbMigrationReceiptPayload,
  signDbMigrationReceipt,
  verifyDbMigrationReceipt,
  type DbMigrationReceiptInput,
  type DbMigrationReceiptPayload,
} from './receipt.js';
export {
  applyScript,
  createPsqlTarget,
  describePostgresUrl,
  insertStatements,
  sequenceStatement,
  type PsqlTargetOptions,
} from './postgres-psql.js';
