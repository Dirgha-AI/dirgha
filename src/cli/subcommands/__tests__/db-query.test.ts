/**
 * X-09: `dirgha db path` and `dirgha db [query]` — ad-hoc read-only queries
 * against the local session SQLite database, with text / json / tsv output.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dbSubcommand, formatQueryResult, resolveSessionDbPath } from "../db.js";

const _require = createRequire(import.meta.url);

let dir: string;
let dbPath: string;
let out: string[];
let err: string[];
let savedDbPath: string | undefined;
let originalOut: typeof process.stdout.write;
let originalErr: typeof process.stderr.write;

function capture(): void {
  out = [];
  err = [];
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    out.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    err.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dirgha-db-query-"));
  dbPath = join(dir, "dirgha.db");
  const Database = _require("better-sqlite3") as new (path: string) => {
    exec: (sql: string) => void;
    close: () => void;
  };
  const db = new Database(dbPath);
  db.exec("CREATE TABLE sessions (id TEXT, title TEXT, turns INTEGER)");
  db.exec("INSERT INTO sessions VALUES ('s1', 'first', 3), ('s2', NULL, 10)");
  db.close();
  savedDbPath = process.env.DIRGHA_DB_PATH;
  process.env.DIRGHA_DB_PATH = dbPath;
  originalOut = process.stdout.write;
  originalErr = process.stderr.write;
  capture();
});

afterEach(() => {
  process.stdout.write = originalOut;
  process.stderr.write = originalErr;
  if (savedDbPath === undefined) delete process.env.DIRGHA_DB_PATH;
  else process.env.DIRGHA_DB_PATH = savedDbPath;
  rmSync(dir, { recursive: true, force: true });
});

describe("dirgha db (X-09)", () => {
  it("resolves and prints the session database path", async () => {
    expect(resolveSessionDbPath({ DIRGHA_DB_PATH: "/x/y.db" })).toBe("/x/y.db");
    expect(resolveSessionDbPath({ DIRGHA_STATE_DIR: "/state" })).toBe("/state/dirgha.db");
    expect(await dbSubcommand.run(["path"], { cwd: dir })).toBe(0);
    expect(out.join("").trim()).toBe(dbPath);
  });

  it("runs a query and prints an aligned text table", async () => {
    const code = await dbSubcommand.run(["select", "id,", "title,", "turns", "from", "sessions", "order", "by", "id"], { cwd: dir });
    expect(code).toBe(0);
    const text = out.join("");
    expect(text).toContain("id  title  turns");
    expect(text).toContain("s1  first  3");
    expect(text).toContain("s2         10");
    expect(text).toContain("(2 rows)");
  });

  it("emits json and tsv with --format", async () => {
    expect(await dbSubcommand.run(["select", "id,", "title", "from", "sessions", "order", "by", "id", "--format", "json"], { cwd: dir })).toBe(0);
    expect(JSON.parse(out.join(""))).toEqual([
      { id: "s1", title: "first" },
      { id: "s2", title: null },
    ]);

    out.length = 0;
    expect(await dbSubcommand.run(["select", "id,", "title", "from", "sessions", "order", "by", "id", "--format=tsv"], { cwd: dir })).toBe(0);
    expect(out.join("").replace(/\n$/, "").split("\n")).toEqual(["id\ttitle", "s1\tfirst", "s2\t"]);
  });

  it("refuses writes and reports a bad statement", async () => {
    const code = await dbSubcommand.run(["delete", "from", "sessions"], { cwd: dir });
    expect(code).toBe(1);
    expect(err.join("")).toContain("dirgha db:");
    const stillThere = await dbSubcommand.run(["select", "count(*)", "as", "n", "from", "sessions", "--json"], { cwd: dir });
    expect(stillThere).toBe(0);
    expect(JSON.parse(out.join(""))).toEqual([{ n: 2 }]);
  });

  it("reports a missing database and a bad format", async () => {
    process.env.DIRGHA_DB_PATH = join(dir, "nope.db");
    expect(await dbSubcommand.run(["select", "1"], { cwd: dir })).toBe(1);
    expect(err.join("")).toContain("no session database at");

    err.length = 0;
    process.env.DIRGHA_DB_PATH = dbPath;
    expect(await dbSubcommand.run(["select", "1", "--format", "xml"], { cwd: dir })).toBe(2);
    expect(err.join("")).toContain("invalid --format");
  });

  it("prints help that names both new forms", async () => {
    expect(await dbSubcommand.run([], { cwd: dir })).toBe(0);
    const help = out.join("");
    expect(help).toContain("dirgha db [query]");
    expect(help).toContain("dirgha db path");
    expect(help).toContain("dirgha db migrate");
  });

  it("formats an empty result set cleanly", () => {
    expect(formatQueryResult({ columns: ["id"], rows: [] }, "json")).toBe("[]");
    expect(formatQueryResult({ columns: ["id"], rows: [] }, "tsv")).toBe("id");
    expect(formatQueryResult({ columns: ["id"], rows: [] }, "text")).toContain("(0 rows)");
  });
});
