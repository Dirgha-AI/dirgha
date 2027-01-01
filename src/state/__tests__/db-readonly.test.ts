/**
 * Real native SQLite read-only replay boundary; no indexed session opening.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

vi.unmock("../../state/db.js");
import { dbReadSnapshotForReplay } from "../db.js";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3") as typeof import("better-sqlite3").default;
const SESSION = "ses_readonly_replay";
let home: string;
let database: string;
let saved: Record<string, string | undefined>;

function seed(messages: unknown[] = [{ role: "user", content: "safe question" }]): string {
  mkdirSync(join(home, "state"), { recursive: true });
  const db = new Database(database);
  db.exec(`
    CREATE TABLE session_snapshots (session_id TEXT PRIMARY KEY, ts TEXT, message_count INTEGER, payload TEXT);
    CREATE TABLE messages (sessionId TEXT, ts INTEGER, message TEXT);
  `);
  db.prepare("INSERT INTO session_snapshots VALUES (?, ?, ?, ?)")
    .run(SESSION, "2026-01-02T00:00:00.000Z", messages.length, JSON.stringify(messages));
  db.prepare("INSERT INTO messages VALUES (?, ?, ?)")
    .run(SESSION, Date.parse("2026-01-03T00:00:00.000Z"), JSON.stringify({ role: "assistant", content: "safe answer" }));
  db.close();
  const sessions = join(home, "sessions");
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(sessions, `${SESSION}.jsonl`), "");
  return sessions;
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "dirgha-readonly-db-"));
  database = join(home, "state", "dirgha.db");
  saved = Object.fromEntries(["HOME", "USERPROFILE", "DIRGHA_DB_PATH", "DIRGHA_STATE_DIR", "DB_PATH"]
    .map((key) => [key, process.env[key]]));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.DIRGHA_DB_PATH = database;
  process.env.DIRGHA_STATE_DIR = join(home, "state");
});
afterEach(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(home, { recursive: true, force: true });
});

describe("dbReadSnapshotForReplay native read-only path", () => {
  it("does not create or bootstrap a missing database", async () => {
    expect(dbReadSnapshotForReplay(SESSION)).toBeNull();
    expect(existsSync(home)).toBe(true);
    expect(await readdir(home)).toEqual([]);
    expect(existsSync(join(home, ".dirgha"))).toBe(false);
  });

  it("reads existing snapshots without changing database bytes or adding sidecar files", async () => {
    seed();
    const before = await readFile(database);
    const filesBefore = await readdir(join(home, "state"));
    const result = dbReadSnapshotForReplay(SESSION, { maxBytes: 4096, maxMessages: 1 });
    expect(result?.snapshot?.messages).toEqual([{ role: "user", content: "safe question" }]);
    expect(result?.truncated).toBe(false);
    expect(await readFile(database)).toEqual(before);
    expect(await readdir(join(home, "state"))).toEqual(filesBefore);
  });

  it("withholds an oversized payload before returning its body", async () => {
    seed([{ role: "assistant", content: "s".repeat(4096) }]);
    const before = await readFile(database);
    const result = dbReadSnapshotForReplay(SESSION, { maxBytes: 64, maxMessages: 100 });
    expect(result).toEqual({ snapshot: null, truncated: true });
    expect(await readFile(database)).toEqual(before);
  });

  it("first-read session replay in a fresh Node process adds no state or index files", async () => {
    seed();
    // A lock from an older indexed store must not switch inspection back to
    // getDb(), whose migrations and bootstrap indexing mutate ~/.dirgha.
    mkdirSync(join(home, ".dirgha", "state"), { recursive: true });
    writeFileSync(join(home, ".dirgha", "state", "db.sqlite.lock"), "");
    const before = await readdir(home, { recursive: true });
    const databaseBefore = await readFile(database);
    const script = `
      import { SessionStore } from "./src/context/session.ts";
      const store = new SessionStore(process.env.HOME + "/sessions");
      const replay = await store.replaySession(${JSON.stringify(SESSION)}, { tail: 10, maxBytes: 65536 });
      console.log(JSON.stringify(replay));
    `;
    // The source tree intentionally uses TS modules behind .js specifiers.
    // Supply the normal build resolver in this independent native process.
    const loader = `
      import { registerHooks } from "node:module";
      import { existsSync } from "node:fs";
      import { fileURLToPath } from "node:url";
      registerHooks({ resolve(specifier, context, nextResolve) {
        if (specifier.startsWith(".") && specifier.endsWith(".js")) {
          const candidate = specifier.slice(0, -3) + ".ts";
          if (existsSync(fileURLToPath(new URL(candidate, context.parentURL)))) {
            return nextResolve(candidate, context);
          }
        }
        return nextResolve(specifier, context);
      } });
    `;
    const child = spawnSync(process.execPath, [
      "--experimental-transform-types", "--no-warnings",
      "--import", `data:text/javascript,${encodeURIComponent(loader)}`,
      "--input-type=module", "-e", script,
    ], {
      cwd: process.cwd(),
      env: { ...process.env, HOME: home, USERPROFILE: home, DIRGHA_DB_PATH: database, DIRGHA_STATE_DIR: join(home, "state") },
      encoding: "utf8",
    });
    expect(child.status, child.stderr).toBe(0);
    const replay = JSON.parse(child.stdout) as { messages: Array<{ content: string }> };
    expect(replay.messages.map((message) => message.content)).toEqual(["safe question"]);
    expect(await readdir(home, { recursive: true })).toEqual(before);
    expect(await readdir(join(home, ".dirgha"), { recursive: true }))
      .toEqual(["state", "state/db.sqlite.lock"]);
    expect((await stat(database)).size).toBeGreaterThan(0);
    expect(await readFile(database)).toEqual(databaseBefore);
  });

  it("reads WAL-backed snapshots without mutating the live DB or its sidecars", async () => {
    seed();
    const live = new Database(database);
    try {
      live.pragma("journal_mode = WAL");
      live.prepare("UPDATE session_snapshots SET payload = ? WHERE session_id = ?")
        .run(JSON.stringify([{ role: "user", content: "committed through WAL" }]), SESSION);
      const filesBefore = await readdir(join(home, "state"));
      expect(filesBefore).toContain("dirgha.db-wal");
      expect(filesBefore).toContain("dirgha.db-shm");
      const bytesBefore = new Map(await Promise.all(filesBefore.map(async (name) => [
        name, await readFile(join(home, "state", name)),
      ] as const)));

      const result = dbReadSnapshotForReplay(SESSION);
      expect(result?.snapshot?.messages).toEqual([{ role: "user", content: "committed through WAL" }]);
      expect(await readdir(join(home, "state"))).toEqual(filesBefore);
      for (const [name, bytes] of bytesBefore) {
        expect(await readFile(join(home, "state", name)), name).toEqual(bytes);
      }
    } finally {
      live.close();
    }
  });

  it("reports an existing corrupt database as unavailable, not an absent snapshot", () => {
    mkdirSync(join(home, "state"), { recursive: true });
    writeFileSync(database, "not a SQLite database");
    expect(dbReadSnapshotForReplay(SESSION)).toEqual({
      snapshot: null, truncated: true, unavailable: true,
    });
    expect(writeFileSync).toBeDefined();
  });
});
