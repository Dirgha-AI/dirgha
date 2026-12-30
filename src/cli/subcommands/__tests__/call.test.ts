import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { callSubcommand, parseCallArgs } from "../call.js";
import { assertHermeticHome, capture } from "./capture-stdio.js";

assertHermeticHome();

const dirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  delete process.env.DIRGHA_CP_ENTRY;
  while (servers.length > 0) await new Promise<void>((resolve) => servers.pop()!.close(() => resolve()));
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dirgha-call-test-"));
  dirs.push(dir);
  return dir;
}

async function echoServer(): Promise<{ url: string; seen: string[] }> {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      if (req.url === "/api/v1/denied") {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "forbidden", message: "no" } }));
        return;
      }
      seen.push(req.headers.authorization ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ method: req.method, url: req.url, body }));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

/** A stand-in control-plane entry for --fresh/--copy isolation tests. */
async function fixtureEntry(): Promise<string> {
  const dir = await tempDir();
  const entry = join(dir, "echo-entry.mjs");
  await writeFile(
    entry,
    `import { createServer } from "node:http";
const port = Number(process.env.PORT);
createServer((req, res) => {
  if (req.url === "/api/health") { res.writeHead(200, {"content-type":"application/json"}); res.end('{"status":"ok"}'); return; }
  res.writeHead(200, {"content-type":"application/json"});
  res.end(JSON.stringify({ method: req.method, url: req.url, dbPath: process.env.DIRGHA_DB_PATH, auth: req.headers.authorization ?? null }));
}).listen(port, "127.0.0.1");
`,
    "utf8",
  );
  return entry;
}

describe("dirgha call", () => {
  it("parses arguments and rejects bad usage", () => {
    const parsed = parseCallArgs(["get", "api/v1/health", "--fresh", "--json"]);
    expect(parsed).toMatchObject({ method: "GET", path: "/api/v1/health", fresh: true, json: true });
    expect(parseCallArgs(["GET", "/x", "--fresh", "--copy"])).toBe("--fresh and --copy are mutually exclusive");
    expect(parseCallArgs(["GET"])).toBe("call needs <METHOD> <path>");
    expect(parseCallArgs(["GET", "/x", "--bogus"])).toBe("unknown option --bogus");
    expect(parseCallArgs(["GET", "/x", "--body"])).toBe("--body needs a value");
  });

  it("calls a configured URL with a bearer token and reports non-2xx responses", async () => {
    const { url } = await echoServer();
    const health = await capture(() =>
      callSubcommand.run(["GET", "/api/v1/health", "--url", url, "--token", "drg_test_token", "--json"], { cwd: process.cwd() }),
    );
    expect(health.code).toBe(0);
    const envelope = JSON.parse(health.out) as { ok: boolean; data: { status: number; body: { method: string; url: string } } };
    expect(envelope.ok).toBe(true);
    expect(envelope.data.status).toBe(200);
    expect(envelope.data.body.url).toBe("/api/v1/health");
    expect(health.out).not.toContain("drg_test_token");
    expect(health.err).not.toContain("drg_test_token");

    const denied = await capture(() =>
      callSubcommand.run(["GET", "/api/v1/denied", "--url", url, "--json"], { cwd: process.cwd() }),
    );
    expect(denied.code).toBe(1);
    const failure = JSON.parse(denied.out) as { ok: boolean; error: { code: string; hint: string } };
    expect(failure.ok).toBe(false);
    expect(failure.error.code).toBe("FORBIDDEN");
    expect(failure.error.hint).toBe("forbidden");
  });

  it("refuses when no control-plane URL is configured", async () => {
    const res = await capture(() => callSubcommand.run(["GET", "/api/v1/health", "--json"], { cwd: process.cwd() }));
    expect(res.code).toBe(1);
    expect(JSON.parse(res.out)).toMatchObject({ ok: false, error: { code: "AUTH_REQUIRED" } });
  });

  it("--fresh boots a throwaway server on a brand-new database", async () => {
    process.env.DIRGHA_CP_ENTRY = await fixtureEntry();
    const res = await capture(() => callSubcommand.run(["GET", "/api/v1/health", "--fresh", "--json"], { cwd: process.cwd() }));
    expect(res.code).toBe(0);
    const data = (JSON.parse(res.out) as { data: { status: number; body: { dbPath: string } } }).data;
    expect(data.status).toBe(200);
    expect(data.body.dbPath).toContain("dirgha-call-");
  });

  it("--copy snapshots the source database and leaves it untouched", async () => {
    process.env.DIRGHA_CP_ENTRY = await fixtureEntry();
    const dir = await tempDir();
    const source = join(dir, "source.sqlite");
    const db = new DatabaseSync(source);
    db.exec("CREATE TABLE t (id INTEGER); INSERT INTO t VALUES (1);");
    db.close();
    const before = await readFile(source);
    const res = await capture(() =>
      callSubcommand.run(["POST", "/api/v1/things", "--body", '{"name":"x"}', "--copy", "--db", source, "--json"], {
        cwd: process.cwd(),
      }),
    );
    expect(res.code).toBe(0);
    const body = (JSON.parse(res.out) as { data: { body: { dbPath: string; method: string } } }).data.body;
    expect(body.method).toBe("POST");
    expect(body.dbPath).not.toBe(source);
    expect(body.dbPath).toContain("dirgha-call-");
    expect((await readFile(source)).equals(before)).toBe(true);
  });

  it("--copy fails cleanly when the source database is missing", async () => {
    process.env.DIRGHA_CP_ENTRY = await fixtureEntry();
    const dir = await tempDir();
    const res = await capture(() =>
      callSubcommand.run(["GET", "/api/v1/health", "--copy", "--db", join(dir, "missing.sqlite"), "--json"], {
        cwd: process.cwd(),
      }),
    );
    expect(res.code).toBe(1);
    const envelope = JSON.parse(res.out) as { ok: boolean; error: { message: string } };
    expect(envelope.ok).toBe(false);
    expect(envelope.error.message).toContain("cannot copy database");
  });
});
