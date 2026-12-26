/**
 * Shared helpers for the `dirgha jobs`, `dirgha wallet`, `dirgha market`
 * and `dirgha receipts` subcommands: strict flag parsing, service resolution
 * (Abundance HTTP client or the local simulated adapter), local signing key
 * handling, artifact hashing and JSON/human output.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes, type KeyObject } from "node:crypto";
import { stdout, stderr } from "node:process";
import { emitJson, fail, ok, type JsonErrorCode } from "../json.js";
import {
  AbundanceHttpClient,
  AbundanceServiceError,
  FailingRail,
  InMemoryJobsService,
  PendingRail,
  ServiceRefusal,
  SimulatedRail,
  createFileBackedMockService,
  type ActorRef,
  type JobsService,
  type MutationContext,
  type MockRail,
} from "../../jobs/index.js";
import { canonicalizeJcs, sha256Hex } from "../../evidence/canonical.js";
import {
  deriveKeyId,
  toPrivateKeyObject,
  toPublicKeyObject,
} from "../../receipts/index.js";

export interface CliFlagSpec {
  booleans?: readonly string[];
  values?: readonly string[];
  multi?: readonly string[];
}

export interface ParsedCliArgs {
  flags: Record<string, string | boolean | string[]>;
  positionals: string[];
  errors: string[];
}

const COMMON_BOOLEANS = ["json", "help", "h"] as const;

export function parseCliArgs(argv: string[], spec: CliFlagSpec = {}): ParsedCliArgs {
  const booleans = new Set<string>([...COMMON_BOOLEANS, ...(spec.booleans ?? [])]);
  const values = new Set<string>(spec.values ?? []);
  const multi = new Set<string>(spec.multi ?? []);
  const flags: Record<string, string | boolean | string[]> = {};
  const positionals: string[] = [];
  const errors: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--") {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (arg === "-h") {
      flags.help = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      const inline = eq >= 0 ? arg.slice(eq + 1) : undefined;
      if (booleans.has(name)) {
        if (inline !== undefined) {
          errors.push(`flag_takes_no_value:--${name}`);
        } else {
          flags[name] = true;
        }
        continue;
      }
      if (values.has(name) || multi.has(name)) {
        let value = inline;
        if (value === undefined) {
          const next = argv[index + 1];
          if (next === undefined || (next.startsWith("--") && next.length > 2)) {
            errors.push(`flag_requires_value:--${name}`);
            continue;
          }
          value = next;
          index += 1;
        }
        if (multi.has(name)) {
          const existing = Array.isArray(flags[name]) ? (flags[name] as string[]) : [];
          existing.push(value);
          flags[name] = existing;
        } else {
          flags[name] = value;
        }
        continue;
      }
      errors.push(`unknown_option:--${name}`);
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      errors.push(`unknown_option:${arg}`);
      continue;
    }
    positionals.push(arg);
  }
  return { flags, positionals, errors };
}

export function flagString(parsed: ParsedCliArgs, name: string): string | undefined {
  const value = parsed.flags[name];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function flagBool(parsed: ParsedCliArgs, name: string): boolean {
  return parsed.flags[name] === true;
}

export function flagList(parsed: ParsedCliArgs, name: string): string[] {
  const value = parsed.flags[name];
  return Array.isArray(value) ? value : [];
}

export interface ResolvedService {
  service: JobsService;
  backend: "mock" | "http";
  simulated: boolean;
  actor: ActorRef;
  explicitActor: boolean;
  idempotencyKey: string;
  statePath?: string;
}

export function resolveService(
  parsed: ParsedCliArgs,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedService {
  const serviceUrl = flagString(parsed, "service-url") ?? env.DIRGHA_ABUNDANCE_URL;
  const explicitActor = Boolean(flagString(parsed, "actor") ?? env.DIRGHA_ACTOR);
  const actorPrincipal =
    flagString(parsed, "actor") ?? env.DIRGHA_ACTOR ?? "principal_local_cli";
  const actor: ActorRef = { principal_id: actorPrincipal };
  const idempotencyKey =
    flagString(parsed, "idempotency-key") ?? `cli-${randomBytes(12).toString("hex")}`;
  if (serviceUrl) {
    const service = new AbundanceHttpClient({
      baseUrl: serviceUrl,
      ...(env.DIRGHA_ABUNDANCE_TOKEN ? { token: env.DIRGHA_ABUNDANCE_TOKEN } : {}),
      actor,
    });
    return {
      service,
      backend: "http",
      simulated: false,
      actor,
      explicitActor,
      idempotencyKey,
    };
  }
  const statePath =
    flagString(parsed, "mock-state") ??
    env.DIRGHA_JOBS_STATE ??
    join(homedir(), ".dirgha", "jobs-mock.json");
  const railMode = env.DIRGHA_JOBS_MOCK_RAIL;
  const rail: MockRail =
    railMode === "pending"
      ? new PendingRail()
      : railMode === "failed"
        ? new FailingRail()
        : new SimulatedRail();
  const service = createFileBackedMockService(statePath, { rail });
  return {
    service,
    backend: "mock",
    simulated: true,
    actor,
    explicitActor,
    idempotencyKey,
    statePath,
  };
}

export function mutationContext(
  resolved: ResolvedService,
  actor?: ActorRef,
  expectedRevision?: number,
  suffix?: string,
): MutationContext {
  return {
    idempotencyKey: suffix
      ? `${resolved.idempotencyKey}-${suffix}`
      : resolved.idempotencyKey,
    actor: actor ?? resolved.actor,
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
  };
}

export interface JobsSigningKey {
  keyId: string;
  privateKey: KeyObject;
  publicKey: KeyObject;
  publicKeyPem: string;
}

function loadKeyFromText(text: string): JobsSigningKey {
  let material = text.trim();
  if (material.startsWith("{")) {
    const parsed = JSON.parse(material) as Record<string, unknown>;
    const candidate = parsed.private_key ?? parsed.privateKey ?? parsed.seed;
    if (typeof candidate !== "string") {
      throw new Error("signing_key_invalid: JSON key file has no private_key");
    }
    material = candidate;
  }
  const privateKey = toPrivateKeyObject(material);
  const publicKey = toPublicKeyObject(privateKey);
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  return { keyId: deriveKeyId(publicKey), privateKey, publicKey, publicKeyPem };
}

/**
 * Load the local jobs signing key. An explicit `--signing-key` /
 * `DIRGHA_JOBS_SIGNING_KEY` path must exist; otherwise a key is created once
 * under `$DIRGHA_JOBS_KEY_DIR` or `~/.dirgha/jobs/` with mode 0600.
 */
export function loadOrCreateJobsSigningKey(
  parsed: ParsedCliArgs,
  env: NodeJS.ProcessEnv = process.env,
): JobsSigningKey {
  const explicitPath = flagString(parsed, "signing-key") ?? env.DIRGHA_JOBS_SIGNING_KEY;
  if (explicitPath) {
    const path = resolve(process.cwd(), explicitPath);
    if (!existsSync(path)) throw new Error(`signing_key_not_found:${path}`);
    return loadKeyFromText(readFileSync(path, "utf8"));
  }
  const dir = env.DIRGHA_JOBS_KEY_DIR ?? join(homedir(), ".dirgha", "jobs");
  const path = join(dir, "signing-key.json");
  if (existsSync(path)) {
    const parsedKey = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (typeof parsedKey.private_key !== "string") {
      throw new Error("signing_key_invalid: missing private_key");
    }
    const privateKey = toPrivateKeyObject(Buffer.from(parsedKey.private_key, "base64"));
    const publicKey = toPublicKeyObject(privateKey);
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const keyId =
      typeof parsedKey.key_id === "string" ? parsedKey.key_id : deriveKeyId(publicKey);
    return { keyId, privateKey, publicKey, publicKeyPem };
  }
  const seed = randomBytes(32);
  const privateKey = toPrivateKeyObject(seed);
  const publicKey = toPublicKeyObject(privateKey);
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const keyId = deriveKeyId(publicKey);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path,
    `${JSON.stringify(
      {
        schema: "dirgha.jobs.signing-key/v1",
        key_id: keyId,
        private_key: seed.toString("base64"),
        public_key: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
        created_at: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  return { keyId, privateKey, publicKey, publicKeyPem };
}

export interface ArtifactDigest {
  digest: string;
  bytes: number;
  files: number;
}

/** Hash a file or directory deterministically (sorted relative paths). */
export function hashArtifact(inputPath: string): ArtifactDigest {
  const absolute = resolve(process.cwd(), inputPath);
  if (!existsSync(absolute)) throw new Error(`artifact_not_found:${inputPath}`);
  const rootStat = lstatSync(absolute);
  if (rootStat.isSymbolicLink()) throw new Error("artifact_symlink_not_allowed");
  if (rootStat.isFile()) {
    const data = readFileSync(absolute);
    return {
      digest: `sha256:${sha256Hex(data)}`,
      bytes: data.length,
      files: 1,
    };
  }
  if (!rootStat.isDirectory()) throw new Error("artifact_not_file_or_directory");
  const entries: Array<{ path: string; sha256: string; bytes: number }> = [];
  const walk = (dir: string, prefix: string): void => {
    const names = readdirSync(dir).sort();
    for (const name of names) {
      const full = join(dir, name);
      const relative = prefix ? `${prefix}/${name}` : name;
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) throw new Error(`artifact_symlink_not_allowed:${relative}`);
      if (stat.isDirectory()) {
        walk(full, relative);
      } else if (stat.isFile()) {
        const data = readFileSync(full);
        entries.push({ path: relative, sha256: sha256Hex(data), bytes: data.length });
      }
    }
  };
  walk(absolute, "");
  if (entries.length === 0) throw new Error("artifact_empty");
  const bytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  return {
    digest: `sha256:${sha256Hex(canonicalizeJcs({ files: entries }))}`,
    bytes,
    files: entries.length,
  };
}

export function readJsonInput(path: string, cwd: string): unknown {
  const text =
    path === "-" ? readFileSync(0, "utf8") : readFileSync(resolve(cwd, path), "utf8");
  return JSON.parse(text) as unknown;
}

export function readTextOrFile(value: string, cwd: string): string {
  const candidate = resolve(cwd, value);
  if (existsSync(candidate) && statSync(candidate).isFile()) {
    return readFileSync(candidate, "utf8");
  }
  return value;
}

export function writeHuman(text: string): void {
  stdout.write(text.endsWith("\n") ? text : `${text}\n`);
}

export function emitSuccess(json: boolean, data: unknown, human: string): void {
  if (json) emitJson(ok(data));
  else writeHuman(human);
}

export function emitFailure(
  json: boolean,
  code: JsonErrorCode,
  message: string,
  exitCode: number,
  hint?: string,
): number {
  if (json) {
    emitJson(fail(code, message, hint));
  } else {
    stderr.write(`${code}: ${message}${hint ? `\n${hint}` : ""}\n`);
  }
  return exitCode;
}

export function exitCodeForResponse(response: {
  operation_status?: string;
  job_state?: string;
}): number {
  if (response.operation_status === "pending" || response.job_state === "funding_pending") {
    return 3;
  }
  if (response.operation_status === "failed" || response.operation_status === "refused") {
    return 1;
  }
  return 0;
}

function refusalCode(code: string, httpStatus: number): JsonErrorCode {
  if (httpStatus === 403) return "FORBIDDEN";
  if (httpStatus === 404) return "NOT_FOUND";
  if (httpStatus === 409) return "CONFLICT";
  if (httpStatus === 422) return "INVALID_ARGUMENT";
  if (code.includes("approval")) return "APPROVAL_REQUIRED";
  return "INTERNAL";
}

export function handleServiceError(error: unknown, json: boolean): number {
  if (error instanceof ServiceRefusal) {
    return emitFailure(json, refusalCode(error.code, error.httpStatus), error.message, 1);
  }
  if (error instanceof AbundanceServiceError) {
    const code: JsonErrorCode =
      error.httpStatus === 401
        ? "AUTH_REQUIRED"
        : error.httpStatus === 403
          ? "FORBIDDEN"
          : error.httpStatus === 404
            ? "NOT_FOUND"
            : error.httpStatus === 409
              ? "CONFLICT"
              : error.httpStatus === 422
                ? "INVALID_ARGUMENT"
                : error.httpStatus === 202
                  ? "APPROVAL_REQUIRED"
                  : "INTERNAL";
    return emitFailure(json, code, error.message, error.httpStatus === 202 ? 3 : 1);
  }
  const message = error instanceof Error ? error.message : String(error);
  return emitFailure(json, "INTERNAL", message, 1);
}

export function requireYes(
  parsed: ParsedCliArgs,
  json: boolean,
  action: string,
): number | null {
  if (flagBool(parsed, "yes")) return null;
  return emitFailure(
    json,
    "APPROVAL_REQUIRED",
    `${action} requires explicit --yes`,
    3,
    "Re-run with --yes after confirming the exact terms.",
  );
}

export function backendNote(resolved: ResolvedService): string {
  return resolved.backend === "mock"
    ? "Backend: local simulated service (no Abundance service configured; simulated=true)"
    : "Backend: Abundance HTTP service";
}

export function isMockService(service: JobsService): service is InMemoryJobsService {
  return service instanceof InMemoryJobsService;
}
