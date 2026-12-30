/**
 * Postgres store tests.
 *
 * - The unreachable-database check always runs: a configured Postgres that
 *   cannot be reached must fail closed with a clear error (never fall back).
 * - The smoke suite runs only when DIRGHA_TEST_POSTGRES_URL points at a
 *   disposable Postgres database (e.g. a local postgres:16 container). It
 *   creates an isolated schema, drives core repository flows, checks schema
 *   parity against SQLite, and drops its schema.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { PostgresStoreDatabase, PostgresStoreError } from "../src/db/postgres/database.ts";
import { Repository } from "../src/db/repository.ts";

const TEST_URL = process.env.DIRGHA_TEST_POSTGRES_URL?.trim() || "";

test("unreachable Postgres fails closed with a clear, credential-free error", () => {
  assert.throws(
    () =>
      new PostgresStoreDatabase("postgres://dirgha:topsecret@127.0.0.1:1/dirgha", {
        DIRGHA_POSTGRES_CONNECT_TIMEOUT_MS: "500",
        DIRGHA_POSTGRES_CONNECT_ATTEMPTS: "1",
      } as NodeJS.ProcessEnv),
    (error: unknown) => {
      assert.ok(error instanceof PostgresStoreError);
      assert.match(error.message, /127\.0\.0\.1:1\/dirgha/);
      assert.match(error.message, /Refusing to start/);
      assert.ok(!error.message.includes("topsecret"), "the DSN password must not be logged");
      return true;
    },
  );
});

async function createScopedSchema(baseUrl: string): Promise<{ url: string; schema: string }> {
  const schema = `dirgha_smoke_${process.pid}_${Date.now().toString(36)}`;
  const admin = new pg.Client({ connectionString: baseUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA "${schema}"`);
  await admin.end();
  const scoped = new URL(baseUrl);
  scoped.searchParams.set("options", `-c search_path=${schema}`);
  return { url: scoped.toString(), schema };
}

async function dropSchema(baseUrl: string, schema: string): Promise<void> {
  const admin = new pg.Client({ connectionString: baseUrl });
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await admin.end();
}

if (TEST_URL) {
  test("Postgres smoke: migrations, schema parity with SQLite and core repository flows", async () => {
    const { url, schema } = await createScopedSchema(TEST_URL);
    try {
      const repo = new Repository(url);
      try {
        const sqlite = new Repository(":memory:");
        try {
          const sqliteTables = (
            sqlite.db
              .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
              .all() as { name: string }[]
          ).map((row) => row.name);
          const pgTables = (
            repo.db
              .prepare(
                "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()",
              )
              .all() as { name: string }[]
          )
            .map((row) => row.name)
            .filter((name) => name !== "dirgha_schema_migrations");
          assert.deepEqual(
            [...pgTables].sort(),
            [...sqliteTables].sort(),
            "Postgres and SQLite must have the same tables",
          );
          for (const table of sqliteTables) {
            const sqliteColumns = (
              sqlite.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
            ).map((row) => row.name);
            const pgColumns = (
              repo.db
                .prepare(
                  "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ?",
                )
                .all(table) as { name: string }[]
            )
              .map((row) => row.name)
              .filter((name) => name !== "rowid");
            assert.deepEqual(
              [...pgColumns].sort(),
              [...sqliteColumns].sort(),
              `column parity for table ${table}`,
            );
          }
        } finally {
          sqlite.close();
        }

        const now = new Date().toISOString();
        const user = repo.createUser({
          id: "u1",
          email: "smoke@example.com",
          name: "Smoke",
          passwordHash: "hash",
          createdAt: now,
        });
        assert.equal(user.email, "smoke@example.com");
        repo.createWorkspace({ id: "w1", name: "W", slug: "w1", createdBy: "u1", createdAt: now });

        assert.throws(
          () =>
            repo.createUser({
              id: "u2",
              email: "smoke@example.com",
              name: "Dup",
              passwordHash: "hash",
              createdAt: now,
            }),
          /UNIQUE constraint failed/,
        );

        const first = repo.appendEvent({
          id: "e1",
          workspaceId: "w1",
          type: "smoke",
          payloadJson: "{}",
          createdAt: now,
        });
        const second = repo.appendEvent({
          id: "e2",
          workspaceId: "w1",
          type: "smoke",
          payloadJson: "{}",
          createdAt: now,
        });
        assert.deepEqual([first.seq, second.seq], [1, 2]);

        assert.throws(
          () =>
            repo.transaction(() => {
              repo.createUser({
                id: "u3",
                email: "rolled-back@example.com",
                name: "Rollback",
                passwordHash: "hash",
                createdAt: now,
              });
              throw new Error("force rollback");
            }),
          /force rollback/,
        );
        assert.equal(repo.userById("u3"), undefined);

        const rowid = repo.db.prepare("SELECT rowid FROM users WHERE id = ?").get("u1") as {
          rowid?: number;
        };
        assert.equal(typeof rowid?.rowid, "number");
      } finally {
        repo.close();
      }
    } finally {
      await dropSchema(TEST_URL, schema);
    }
  });
}
