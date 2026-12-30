/**
 * `contract-cli` — typed contract extraction for the control-plane API.
 *
 *   contract-cli routes  [--json]
 *   contract-cli explain <METHOD /path | /path> [--json]
 *   contract-cli openapi [--json]
 *   contract-cli diff <base.json> <head.json> [--json]
 *
 * Every command prints one JSON envelope (`schema_version`, `ok`, `code`,
 * `message`, `data`) and exits 0 on success, 1 on refusal (including a
 * breaking `diff`), 2 on usage.
 */

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createApp } from "../app.ts";
import { loadConfig } from "../config.ts";
import type { Repository } from "../db/repository.ts";
import type { Router } from "./router.ts";
import {
  contractToOpenApi,
  diffContracts,
  explainRoute,
  extractContract,
  type ApiContract,
} from "./contract.ts";

export const CONTRACT_SCHEMA_VERSION = 1;

type Envelope = { schema_version: number; ok: boolean; code: string; message: string; data: unknown };

function envelope(ok: boolean, code: string, message: string, data: unknown): Envelope {
  return { schema_version: CONTRACT_SCHEMA_VERSION, ok, code, message, data };
}

/** The live route table as a plain description, built from the real app router. */
export function liveRouteTable(): ReturnType<Router["describe"]> {
  const repo = { db: { prepare() { throw new Error("contract extraction must not touch the database"); } } } as unknown as Repository;
  const app = createApp({ config: { ...loadConfig({} as NodeJS.ProcessEnv), staticDir: null }, repo });
  return app.ctx.router.describe();
}

export function liveContract(): ApiContract {
  return extractContract(liveRouteTable());
}

function readContractFile(path: string): ApiContract {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { data?: ApiContract } & ApiContract;
  const contract = parsed.data?.routes ? parsed.data : parsed;
  if (!contract || !Array.isArray(contract.routes)) throw new Error(`${path} is not a contract snapshot`);
  return contract;
}

/** Parse arguments and return the exit code plus the JSON envelope (pure apart from file reads). */
export function executeContractCommand(args: string[]): { exitCode: number; envelope: Envelope } {
  const verb = args[0] ?? "routes";
  const positional = args.slice(1).filter((arg) => arg !== "--json");
  const usage = (message: string) => ({ exitCode: 2, envelope: envelope(false, "usage", message, {}) });
  if (args.includes("--help") || verb === "help") {
    return {
      exitCode: 0,
      envelope: envelope(true, "ok", "contract-cli usage", {
        verbs: ["routes", "explain <route>", "openapi", "diff <base.json> <head.json>"],
      }),
    };
  }
  try {
    if (verb === "routes") {
      const contract = liveContract();
      return {
        exitCode: 0,
        envelope: envelope(true, "ok", `${contract.routeCount} routes (${contract.declaredCount} declared)`, contract),
      };
    }
    if (verb === "explain") {
      if (positional.length === 0) return usage("explain needs a route, e.g. `explain GET /api/v1/health`");
      const result = explainRoute(liveContract(), positional.join(" "));
      if (!result.found) {
        return { exitCode: 1, envelope: envelope(false, result.code, `no route matched '${positional.join(" ")}'`, result) };
      }
      return { exitCode: 0, envelope: envelope(true, "ok", `${result.route?.method} ${result.route?.path}`, result) };
    }
    if (verb === "openapi") {
      const document = contractToOpenApi(liveContract());
      return { exitCode: 0, envelope: envelope(true, "ok", "openapi document", document) };
    }
    if (verb === "diff") {
      if (positional.length !== 2) return usage("diff needs <base.json> and <head.json>");
      const base = readContractFile(positional[0] as string);
      const head = readContractFile(positional[1] as string);
      const diff = diffContracts(base, head);
      return {
        exitCode: diff.breaking ? 1 : 0,
        envelope: envelope(
          !diff.breaking,
          diff.breaking ? "breaking" : "ok",
          `${diff.changes.length} change(s), ${diff.breaking ? "breaking" : "compatible"}`,
          diff,
        ),
      };
    }
    return usage(`unknown contract command '${verb}'`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { exitCode: 1, envelope: envelope(false, "io", message, {}) };
  }
}

export function runContractCli(args: string[]): number {
  const { exitCode, envelope: result } = executeContractCommand(args);
  console.log(JSON.stringify(result, null, 2));
  return exitCode;
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) process.exit(runContractCli(process.argv.slice(2)));
