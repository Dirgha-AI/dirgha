/**
 * Worker thread that owns one pg client connection for the synchronous
 * Postgres store facade. Queries arrive over the parent port and results are
 * written into a shared buffer, then the worker wakes the blocked main thread
 * with Atomics.notify.
 */

import { parentPort, workerData } from "node:worker_threads";
import pg from "pg";

interface WorkerInit {
  connectionString: string;
  dataSab: SharedArrayBuffer;
  controlSab: SharedArrayBuffer;
  connectTimeoutMs: number;
  statementTimeoutMs: number;
  connectAttempts: number;
}

interface WorkerRequest {
  op: "query" | "close";
  sql?: string;
  params?: unknown[];
}

const init = workerData as WorkerInit;
const { Client } = pg;
// COUNT(*) and other int8 aggregates come back as strings by default.
pg.types.setTypeParser(20, (value: string) => Number(value));

const control = new Int32Array(init.controlSab);
const data = new Uint8Array(init.dataSab);
const encoder = new TextEncoder();

function finish(payload: Record<string, unknown>): void {
  let encoded = encoder.encode(JSON.stringify(payload));
  if (encoded.length > data.length) {
    encoded = encoder.encode(
      JSON.stringify({
        ok: false,
        code: "ERESULT",
        message: `Postgres result of ${encoded.length} bytes exceeds the ${data.length}-byte sync buffer`,
      }),
    );
  }
  data.set(encoded, 0);
  Atomics.store(control, 1, encoded.length);
  Atomics.store(control, 0, 1);
  Atomics.notify(control, 0, 1);
}

let client: pg.Client | null = null;
let connecting: Promise<pg.Client> | null = null;
let txActive = false;
let txBroken = false;

async function connect(): Promise<pg.Client> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= Math.max(1, init.connectAttempts); attempt += 1) {
    const candidate = new Client({
      connectionString: init.connectionString,
      connectionTimeoutMillis: init.connectTimeoutMs,
    });
    candidate.on("error", () => {
      if (client === candidate) client = null;
    });
    try {
      await candidate.connect();
      await candidate.query(`SET statement_timeout = ${Math.max(1, Math.trunc(init.statementTimeoutMs))}`);
      await candidate.query("SET TIME ZONE 'UTC'");
      client = candidate;
      return candidate;
    } catch (error) {
      lastError = error;
      try {
        await candidate.end();
      } catch {
        // connection never opened
      }
      if (attempt < init.connectAttempts) {
        await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function activeClient(): Promise<pg.Client> {
  if (client) return client;
  if (!connecting) {
    connecting = connect().finally(() => {
      connecting = null;
    });
  }
  return connecting;
}

parentPort?.on("message", async (message: WorkerRequest) => {
  try {
    if (message.op === "close") {
      if (client) await client.end().catch(() => undefined);
      client = null;
      finish({ ok: true });
      return;
    }
    const sql = message.sql as string;
    const isBareBegin = /^\s*BEGIN\b/i.test(sql);
    const isBareCommitOrRollback = /^\s*(COMMIT|ROLLBACK)\s*;?\s*$/i.test(sql);
    const isBareRollback = /^\s*ROLLBACK\s*;?\s*$/i.test(sql);
    if (txBroken) {
      if (isBareRollback || isBareBegin) {
        txBroken = false;
        txActive = false;
        if (isBareRollback) {
          finish({ ok: true, rows: [], rowCount: 0 });
          return;
        }
      } else {
        finish({
          ok: false,
          code: "08006",
          message:
            "Postgres connection was lost inside a transaction; the transaction was rolled back. " +
            "Refusing the statement until the transaction is rolled back or restarted.",
        });
        return;
      }
    }
    const active = await activeClient();
    const params = (message.params ?? []).map((value) =>
      typeof value === "boolean" ? (value ? 1 : 0) : value === undefined ? null : value,
    );
    const result = params.length > 0 ? await active.query(sql, params) : await active.query(sql);
    // `ROLLBACK TO <savepoint>` keeps the outer transaction open; only a bare
    // COMMIT/ROLLBACK closes it.
    if (isBareBegin) txActive = true;
    else if (isBareCommitOrRollback) txActive = false;
    if (Array.isArray(result)) {
      finish({ ok: true, rows: [], rowCount: 0 });
    } else {
      finish({ ok: true, rows: result.rows ?? [], rowCount: result.rowCount ?? 0 });
    }
  } catch (error) {
    const err = error as { message?: string; code?: string; constraint?: string; detail?: string };
    const code = err.code ?? "";
    let message = err.message ?? String(error);
    if (code === "23505") {
      message = `UNIQUE constraint failed: ${err.constraint ?? err.detail ?? message}`;
    } else if (code) {
      message = `${code}: ${message}`;
    }
    if (code === "ECONNRESET" || code === "57P01" || code === "EPIPE" || code === "ECONNREFUSED") {
      client = null;
      if (txActive) {
        txActive = false;
        txBroken = true;
        message = "Postgres connection lost inside an open transaction; refusing to continue";
      }
    }
    finish({ ok: false, code, message });
  }
});
