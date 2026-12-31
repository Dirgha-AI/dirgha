# ADR 0007: SQLite stays the default store; PostgreSQL is a verified, one-way migration

- Status: accepted
- Date: 31 December 2026
- Scope: the local store (`src/state/db.ts`) and `dirgha db migrate` (`src/db/`)
- Related: [ADR 0001: single-writer SQLite](0001-single-writer-sqlite.md), [DB-MIGRATION.md](../DB-MIGRATION.md)

## Context

The CLI keeps its store in SQLite (`~/.dirgha/dirgha.db`: sessions, messages,
graph, embeddings metadata, snapshots, mailbox, agent tasks, index state).
The control plane accepts an opt-in PostgreSQL store through
`DIRGHA_DATABASE_URL`. Teams that outgrow a single local file need to move the
SQLite database to PostgreSQL without hand-written guessing — and without
losing rows, foreign keys or the evidence that the move happened.

## Decision

1. **SQLite remains the default.** PostgreSQL is opt-in; nothing in the CLI
   silently switches stores.
2. **The migration is a command, not a script.**
   `dirgha db migrate sqlite→postgres` is dry-run by default: it reads the
   SQLite schema and rows, translates them to PostgreSQL DDL (type affinity
   mapping, identity primary keys, foreign keys, indexes), and diffs against
   the target `information_schema` without writing.
3. **Apply is one transaction.** `--apply` runs the DDL, `SET CONSTRAINTS ALL
   DEFERRED`, batched inserts encoded per column affinity and identity
   sequence resets through the `psql` CLI in a single transaction, so a
   failure rolls back and a re-run never duplicates rows. Foreign keys are
   added as `DEFERRABLE INITIALLY IMMEDIATE` `ALTER TABLE` constraints after
   every table exists, so reference cycles and self-references are valid.
4. **Verification is part of the command.** After the copy the tool checks
   every table (column set, row count, row-content digest) and every foreign
   key at the target (composite keys in column order) and exits non-zero when
   anything differs. SQLite-only artefacts (FTS5 virtual tables and their
   shadow tables, `sqlite_*` tables) are skipped rather than copied as plain
   tables.
5. **Every completed run emits a receipt.** A signed `dirgha.receipt/v1` of
   kind `db.migration` binds the source fingerprint, the safe target label
   (`host:port/database`, never credentials), the diff summary and the
   verification verdict. Dry runs are recorded as dry runs; an applied
   migration cannot verify unless tables, digests and foreign keys all match.

## Consequences

- Migration is reviewable before it writes: the dry run prints the same SQL
  that `--apply` runs.
- The tool needs only `psql` on `PATH` (no new client dependency); the same
  `PostgresTarget` contract is exercised offline by an in-memory target in the
  test suite.
- The migration is one-way: SQLite stays the source of truth until the
  operator switches, and no automatic sync back to SQLite is provided.
