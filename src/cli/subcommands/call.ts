/**
 * `dirgha call` — call the control-plane HTTP API from the terminal.
 *
 *   dirgha call <METHOD> <path> [--body <json>] [--json]
 *   dirgha call <METHOD> <path> --fresh | --copy [--db <path>]
 *
 * Without isolation flags the call goes to the deployment configured by
 * `dirgha login` (`~/.dirgha/control-plane.json`) or `--url`/`--token`.
 * `--fresh` boots a throwaway control plane on a brand-new database and calls
 * that, so a write can be tried without touching real state. `--copy` copies
 * the configured database first and runs the throwaway server on the copy;
 * every mutation is discarded when the call ends.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { stdout } from "node:process";
import { emitJson, fail, isJsonFlag, ok } from "../json.js";
import type { Subcommand } from "./index.js";

const USAGE =
  "usage: dirgha call <METHOD> <path> [--body <json>] [--url <base>] [--token <drg_...>]\n" +
  "                  [--fresh | --copy [--db <sqlite-path>]] [--json]\n" +
  "  --fresh  boot a throwaway control plane on an empty database\n" +
  "  --copy   boot it on a copy of the configured database (mutations discarded)\n" +
  "  --json   emit one JSON envelope: {\"ok\":true,\"data\":{\"status\":...,\"body\":...}}\n";

interface StoredControlPlane {
  url?: string;
  token?: string;
}

export interface CallArgs {
  method: string;
  path: string;
  body?: string;
  url?: string;
  token?: string;
  fresh: boolean;
  copy: boolean;
  db?: string;
  json: boolean;
}

/** Parse argv; returns an error string for usage problems. */
export function parseCallArgs(argv: string[]): CallArgs | string {
  const positionals: string[] = [];
  const parsed: CallArgs = { method: "", path: "", fresh: false, copy: false, json: isJsonFlag(argv) };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === "--json") continue;
    if (arg === "--fresh") {
      parsed.fresh = true;
      continue;
    }
    if (arg === "--copy") {
      parsed.copy = true;
      continue;
    }
    let matched = false;
    for (const name of ["body", "url", "token", "db"] as const) {
      if (arg !== `--${name}` && !arg.startsWith(`--${name}=`)) continue;
      const value = arg === `--${name}` ? argv[i + 1] : arg.slice(name.length + 3);
      if (value === undefined || value.length === 0) return `--${name} needs a value`;
      parsed[name] = value;
      if (arg === `--${name}`) i += 1;
      matched = true;
      break;
    }
    if (matched) continue;
    if (arg.startsWith("--")) return `unknown option ${arg}`;
    positionals.push(arg);
  }
  if (parsed.fresh && parsed.copy) return "--fresh and --copy are mutually exclusive";
  if (positionals.length !== 2) return "call needs <METHOD> <path>";
  parsed.method = (positionals[0] as string).toUpperCase();
  parsed.path = (positionals[1] as string).startsWith("/") ? (positionals[1] as string) : `/${positionals[1]}`;
  if (!/^[A-Z]+$/.test(parsed.method)) return `invalid HTTP method ${positionals[0]}`;
  return parsed;
}

async function readStoredConfig(): Promise<StoredControlPlane> {
  try {
    return JSON.parse(await readFile(join(homedir(), ".dirgha", "control-plane.json"), "utf8")) as StoredControlPlane;
  } catch {
    return {};
  }
}

async function freePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function repoRoot(): string {
  return fileURLToPath(new URL("../../..", import.meta.url));
}

/** Consistent SQLite snapshot (includes WAL content), never touches the source. */
function snapshotSqlite(source: string, target: string): void {
  if (!existsSync(source)) throw new Error(`cannot copy database ${source}: no such file`);
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  } catch (error) {
    throw new Error(`cannot copy database ${source}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    db.close();
  }
}

/** Start the control plane as a child process against `dbPath` and wait for health. */
async function startScratchServer(dbPath: string): Promise<{ url: string; stop(): Promise<void> }> {
  const port = await freePort();
  const entry = process.env.DIRGHA_CP_ENTRY ?? join(repoRoot(), "packages", "control-plane", "src", "server.ts");
  if (!existsSync(entry)) {
    throw new Error(
      `scratch control plane entry not found at ${entry}; --fresh/--copy need a repo checkout (or set DIRGHA_CP_ENTRY)`,
    );
  }
  const nodeMajor = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
  const nodeArgs = entry.endsWith(".ts") && nodeMajor < 23 ? ["--experimental-strip-types", entry] : [entry];
  const child = spawn(process.execPath, nodeArgs, {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      DIRGHA_DB_PATH: dbPath,
      DIRGHA_MASTER_KEY: process.env.DIRGHA_MASTER_KEY ?? "dirgha-call-scratch-master-key-not-a-secret",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  let exited = false;
  child.once("exit", () => {
    exited = true;
  });
  child.on("error", (error: Error) => {
    stderr += error.message;
    exited = true;
  });
  const url = `http://127.0.0.1:${port}`;
  const stop = async (): Promise<void> => {
    if (!exited) {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 3000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  };
  for (let attempt = 0; attempt < 150; attempt += 1) {
    if (exited) break;
    try {
      const response = await fetch(`${url}/api/health`);
      if (response.status === 200) return { url, stop };
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await stop();
  throw new Error(`scratch control plane did not become healthy: ${stderr.trim().slice(0, 400)}`);
}

function statusErrorCode(status: number): "INVALID_ARGUMENT" | "AUTH_REQUIRED" | "FORBIDDEN" | "NOT_FOUND" | "CONFLICT" | "INTERNAL" | "ENGINE_UNAVAILABLE" {
  if (status === 400 || status === 422) return "INVALID_ARGUMENT";
  if (status === 401) return "AUTH_REQUIRED";
  if (status === 403) return "FORBIDDEN";
  if (status === 404) return "NOT_FOUND";
  if (status === 409) return "CONFLICT";
  return status >= 500 ? "ENGINE_UNAVAILABLE" : "INTERNAL";
}

async function sendCall(args: CallArgs, url: string, token?: string): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  if (args.body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${url.replace(/\/+$/, "")}${args.path}`, {
    method: args.method,
    headers,
    body: args.body,
  });
  const text = await response.text();
  let body: unknown = null;
  if (text.length > 0) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return { status: response.status, body };
}

export async function runCall(argv: string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h") || argv[0] === "help") {
    stdout.write(USAGE);
    return 0;
  }
  const json = isJsonFlag(argv);
  const parsed = parseCallArgs(argv);
  if (typeof parsed === "string") {
    if (json) emitJson(fail("INVALID_ARGUMENT", parsed));
    else stdout.write(`${parsed}\n${USAGE}`);
    return 2;
  }
  if (parsed.body !== undefined) {
    try {
      JSON.parse(parsed.body);
    } catch {
      const message = "--body is not valid JSON";
      if (json) emitJson(fail("INVALID_ARGUMENT", message));
      else stdout.write(`${message}\n`);
      return 2;
    }
  }

  let scratchDir: string | undefined;
  let stop: (() => Promise<void>) | undefined;
  const onSignal = (): void => {
    void (async () => {
      await stop?.();
      if (scratchDir) await rm(scratchDir, { recursive: true, force: true });
      process.exit(130);
    })();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    let target = parsed.url;
    let token = parsed.token;
    if (parsed.fresh || parsed.copy) {
      scratchDir = await mkdtemp(join(tmpdir(), "dirgha-call-"));
      const dbPath = join(scratchDir, "control-plane.sqlite");
      if (parsed.copy) {
        const source = parsed.db ?? process.env.DIRGHA_DB_PATH ?? "data/control-plane.sqlite";
        snapshotSqlite(source, dbPath);
      }
      const scratch = await startScratchServer(dbPath);
      target = scratch.url;
      stop = scratch.stop;
      if (token === undefined && parsed.copy) token = (await readStoredConfig()).token;
    } else if (!target || (token === undefined && !parsed.token)) {
      const stored = await readStoredConfig();
      target = target ?? stored.url;
      token = token ?? stored.token;
    }
    if (!target) {
      const message = "no control-plane URL configured";
      if (json) emitJson(fail("AUTH_REQUIRED", message, "Run: dirgha login --server <url> --token drg_..., or pass --url"));
      else stdout.write(`${message}. Pass --url <base> or run: dirgha login --server <url> --token drg_...\n`);
      return 1;
    }

    const result = await sendCall(parsed, target, token);
    if (result.status < 400) {
      if (json) emitJson(ok({ status: result.status, method: parsed.method, path: parsed.path, body: result.body }));
      else stdout.write(`${parsed.method} ${parsed.path} -> ${result.status}\n${JSON.stringify(result.body, null, 2)}\n`);
      return 0;
    }
    const errorCode = (result.body as { error?: { code?: string } } | null)?.error?.code;
    const message = `${parsed.method} ${parsed.path} -> ${result.status}`;
    if (json) {
      emitJson({
        ok: false,
        error: { code: statusErrorCode(result.status), message, ...(errorCode ? { hint: errorCode } : {}) },
        data: { status: result.status, body: result.body },
      });
    } else {
      stdout.write(`${message}${errorCode ? ` (${errorCode})` : ""}\n${JSON.stringify(result.body, null, 2)}\n`);
    }
    return 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (json) emitJson(fail("ENGINE_UNAVAILABLE", message));
    else stdout.write(`call failed: ${message}\n`);
    return 1;
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    await stop?.();
    if (scratchDir) await rm(scratchDir, { recursive: true, force: true });
  }
}

export const callSubcommand: Subcommand = {
  name: "call",
  description: "Call the control-plane HTTP API, optionally against a fresh or copied database (--fresh, --copy)",
  async run(argv) {
    return runCall(argv);
  },
};
