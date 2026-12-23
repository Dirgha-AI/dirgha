/**
 * External-process solver adapters (CFD/FEA/SPICE class tools).
 *
 * A solver is an installed binary, never linked library code: the adapter
 * materializes a case template directory with numeric parameter substitution,
 * builds an argv, runs the binary inside the case directory under a timeout,
 * and parses only the declared output files. A missing binary fails closed with
 * `SOLVER_NOT_INSTALLED`; a timeout, non-zero exit or absent output fails with
 * its own code. A failed run never carries metrics, so a caller cannot mistake
 * a crash for a result.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  LAB_CAPABILITY_SCHEMA,
  type CalibrationRecord,
  type CompiledAction,
  type DriverExecuteContext,
  type DriverExecuteResult,
  type DriverHealth,
  type DriverIdentity,
  type DriverReadResult,
  type LabCapability,
} from "../../lab-contracts/src/index.js";
import {
  cloneDescriptors,
  unavailableExecute,
  type DriverCapabilityDescriptor,
  type DriverConnectionState,
  type DriverConnectionStatus,
  type DriverStatus,
  type LabDriverAdapter,
} from "./adapter.js";

export const SOLVER_CASE_CAPABILITY = "solve_case";
export const SOLVER_AGGREGATES = ["last", "max", "min", "mean"] as const;
export type SolverAggregate = (typeof SOLVER_AGGREGATES)[number];

export const SOLVER_ERROR_CODES = [
  "INVALID_CASE_PARAMETERS",
  "CASE_TEMPLATE_INVALID",
  "CASE_DIR_NOT_EMPTY",
  "SOLVER_NOT_INSTALLED",
  "SOLVER_TIMEOUT",
  "SOLVER_FAILED",
  "SOLVER_OUTPUT_MISSING",
  "SOLVER_OUTPUT_INVALID",
] as const;
export type SolverErrorCode = (typeof SOLVER_ERROR_CODES)[number];

/** One declared output file the adapter is allowed to read back. */
export interface SolverOutputDeclaration {
  /** Path relative to the materialized case directory. */
  readonly file: string;
  /** Metric name; defaults to the file name without its extension. */
  readonly metric?: string;
  /** Reduction over the value column; defaults to `last`. */
  readonly aggregate?: SolverAggregate;
  readonly media_type?: string;
  /** Zero-based numeric column holding the metric value; defaults to 1. */
  readonly value_column?: number;
}

export interface SolverProcessRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly timeout_ms: number;
  readonly max_output_bytes: number;
}

export interface SolverProcessResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timed_out: boolean;
  readonly error?: { readonly code?: string; readonly message: string };
}

/** Injectable execution seam: tests supply a fake, production spawns a child. */
export type SolverRunner = (request: SolverProcessRequest) => Promise<SolverProcessResult>;

export interface SolverArgvContext {
  readonly work_dir: string;
  readonly entry_file: string;
  readonly log_file: string;
}

export type SolverArgvBuilder = (context: SolverArgvContext) => readonly string[];

export interface SolverRunRequest {
  readonly case_id: string;
  /** Directory the case is materialized into; must be absent or empty. */
  readonly work_dir: string;
  readonly parameters?: Readonly<Record<string, number>>;
  readonly timeout_ms?: number;
}

export interface SolverArtifact {
  readonly file: string;
  readonly sha256: string;
  readonly media_type: string;
  readonly points?: number;
  readonly metric?: string;
  readonly value?: number;
}

export interface SolverRunResult {
  readonly ok: boolean;
  readonly solver: string;
  readonly kind: string;
  readonly command: string;
  readonly case_id: string;
  readonly work_dir: string;
  readonly parameters: Readonly<Record<string, number>>;
  readonly metrics: Readonly<Record<string, number>>;
  readonly inputs: readonly SolverArtifact[];
  readonly outputs: readonly SolverArtifact[];
  readonly solver_version: string | null;
  readonly duration_ms: number;
  readonly exit_status: number | null;
  readonly log_tail: string | null;
  readonly error: { readonly code: SolverErrorCode; readonly message: string } | null;
}

export interface SolverProbeOptions {
  readonly command: string;
  readonly args?: readonly string[];
  readonly runner?: SolverRunner;
  readonly timeout_ms?: number;
  readonly version_pattern?: RegExp;
}

export interface SolverProbeResult {
  readonly available: boolean;
  readonly command: string;
  readonly version: string | null;
  readonly error: string | null;
}

export interface ExternalSolverOptions {
  /** Stable solver id written into results and metadata, e.g. `ngspice`. */
  readonly solver_id: string;
  readonly kind?: string;
  readonly instrument_id?: string;
  readonly mode?: "shadow" | "supervised";
  readonly command: string;
  readonly base_args?: readonly string[];
  readonly template_dir: string;
  /** Case input file inside the template directory, e.g. `divider.cir`. */
  readonly entry_file: string;
  readonly outputs: readonly SolverOutputDeclaration[];
  readonly timeout_ms?: number;
  readonly max_output_bytes?: number;
  /** Solver log file the adapter truncates to a tail in results. */
  readonly log_file?: string;
  readonly probe_args?: readonly string[];
  readonly probe_version_pattern?: RegExp;
  readonly runner?: SolverRunner;
  readonly clock?: () => Date;
  readonly argv_builder?: SolverArgvBuilder;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_LOG_FILE = "solver.log";
const MAX_TIMEOUT_MS = 3_600_000;
const TOKEN_PATTERN = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function requirePathSafeId(value: unknown, field: string): string {
  if (typeof value !== "string" || !SAFE_ID.test(value) || value === "." || value === "..") {
    throw new TypeError(`${field} must be a non-empty path-safe identifier`);
  }
  return value;
}

function requireRelativeOutputPath(value: unknown, field: string): string {
  if (!isNonEmptyString(value)) throw new TypeError(`${field} must be a non-empty string`);
  if (path.isAbsolute(value) || value.split(/[\\/]/).includes("..")) {
    throw new TypeError(`${field} must stay inside the case directory`);
  }
  return value;
}

function requireTimeout(value: number, field: string): number {
  if (!Number.isInteger(value) || value < 1 || value > MAX_TIMEOUT_MS) {
    throw new TypeError(`${field} must be an integer between 1 and ${MAX_TIMEOUT_MS}`);
  }
  return value;
}

function sha256Bytes(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Deterministic decimal rendering of a parameter value for a case template. */
export function formatSolverParameter(value: number): string {
  if (!Number.isFinite(value)) throw new TypeError("solver parameter values must be finite numbers");
  return Object.is(value, -0) ? "0" : String(value);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const defaultRunner: SolverRunner = (request) =>
  new Promise<SolverProcessResult>((resolve) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const finish = (result: SolverProcessResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const collect = (chunk: string, target: "stdout" | "stderr"): void => {
      if (target === "stdout") stdout = (stdout + chunk).slice(0, request.max_output_bytes);
      else stderr = (stderr + chunk).slice(0, request.max_output_bytes);
    };
    const child = spawn(request.command, [...request.args], {
      cwd: request.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, request.timeout_ms);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => collect(chunk, "stdout"));
    child.stderr?.on("data", (chunk: string) => collect(chunk, "stderr"));
    child.on("error", (error: NodeJS.ErrnoException) => {
      finish({
        status: null,
        stdout,
        stderr,
        timed_out: false,
        error: { message: error.message, ...(error.code === undefined ? {} : { code: error.code }) },
      });
    });
    child.on("close", (code) => {
      finish({ status: code, stdout, stderr, timed_out: timedOut });
    });
  });

/** Probe an installed solver binary without running a case. */
export async function probeExternalSolver(options: SolverProbeOptions): Promise<SolverProbeResult> {
  const runner = options.runner ?? defaultRunner;
  const args = options.args ?? ["--version"];
  let result: SolverProcessResult;
  try {
    result = await runner({
      command: options.command,
      args,
      cwd: process.cwd(),
      timeout_ms: requireTimeout(options.timeout_ms ?? 10_000, "probe timeout_ms"),
      max_output_bytes: 8 * 1024,
    });
  } catch (error) {
    return {
      available: false,
      command: options.command,
      version: null,
      error: error instanceof Error ? error.message : "solver probe failed",
    };
  }
  if (result.error !== undefined) {
    return {
      available: false,
      command: options.command,
      version: null,
      error: `solver not installed: ${result.error.message}`,
    };
  }
  if (result.timed_out) {
    return { available: false, command: options.command, version: null, error: "solver probe timed out" };
  }
  if (result.status !== 0) {
    return {
      available: false,
      command: options.command,
      version: null,
      error: `solver probe exited with status ${String(result.status)}`,
    };
  }
  const banner = `${result.stdout}\n${result.stderr}`.trim();
  const match = options.version_pattern === undefined ? null : options.version_pattern.exec(banner);
  const version = match === null ? banner.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0) ?? null : match[1] ?? null;
  return { available: true, command: options.command, version, error: null };
}

function substituteTemplate(
  template: string,
  parameters: Readonly<Record<string, number>>,
  file: string,
): string {
  const missing: string[] = [];
  const rendered = template.replace(TOKEN_PATTERN, (_full, name: string) => {
    const value = parameters[name];
    if (value === undefined) {
      missing.push(name);
      return "";
    }
    return formatSolverParameter(value);
  });
  if (missing.length > 0) {
    throw new TypeError(
      `CASE_TEMPLATE_INVALID: ${file} requires undeclared parameter(s) ${[...new Set(missing)].sort().join(", ")}`,
    );
  }
  const leftover = /\{\{[^}]*\}\}/.exec(rendered);
  if (leftover !== null) throw new TypeError(`CASE_TEMPLATE_INVALID: ${file} has an unrendered token ${leftover[0]}`);
  return rendered;
}

function parseNumericPoints(text: string, file: string): Array<readonly [number, number]> {
  const points: Array<readonly [number, number]> = [];
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#") || trimmed.startsWith("*")) continue;
    const columns = trimmed.split(/[\s,]+/).filter((column) => column.length > 0);
    const numbers = columns.map((column) => Number(column));
    if (numbers.some((value) => !Number.isFinite(value))) {
      throw new TypeError(`SOLVER_OUTPUT_INVALID: ${file} has a non-numeric row: ${trimmed.slice(0, 120)}`);
    }
    if (numbers.length === 1) points.push([points.length, numbers[0]!]);
    else points.push([numbers[0]!, numbers[1]!]);
  }
  if (points.length === 0) throw new TypeError(`SOLVER_OUTPUT_INVALID: ${file} has no numeric rows`);
  return points;
}

function aggregatePoints(points: ReadonlyArray<readonly [number, number]>, aggregate: SolverAggregate): number {
  const values = points.map((point) => point[1]);
  switch (aggregate) {
    case "last":
      return values[values.length - 1]!;
    case "max":
      return Math.max(...values);
    case "min":
      return Math.min(...values);
    case "mean":
      return values.reduce((total, value) => total + value, 0) / values.length;
    default:
      throw new TypeError(`unsupported solver aggregate: ${String(aggregate)}`);
  }
}

/**
 * Adapter for any installed solver binary driven through a case template and
 * declared output files.
 */
export class ExternalSolverDriver implements LabDriverAdapter {
  readonly name: string;
  readonly adapter: string;
  readonly mode: "shadow" | "supervised";
  readonly instrumentId: string;
  readonly kind: string;
  readonly solverId: string;
  readonly model: string;
  private readonly command: string;
  private readonly baseArgs: readonly string[];
  private readonly templateDir: string;
  private readonly entryFile: string;
  private readonly outputs: readonly SolverOutputDeclaration[];
  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly logFile: string;
  private readonly probeArgs: readonly string[];
  private readonly probeVersionPattern?: RegExp;
  private readonly runner: SolverRunner;
  private readonly clock: () => Date;
  private readonly argvBuilder: SolverArgvBuilder;
  private readonly descriptorList: DriverCapabilityDescriptor[];
  private disconnectedByCaller = false;
  private connectionMessage = "not connected";
  private probeState: "unknown" | "available" | "unavailable" = "unknown";
  private probeMessage = "solver not probed";
  private solverVersion: string | null = null;
  private stoppedLocally = false;

  constructor(options: ExternalSolverOptions) {
    this.solverId = requirePathSafeId(options.solver_id, "solver_id");
    this.name = this.solverId;
    this.adapter = this.solverId;
    this.instrumentId = requirePathSafeId(options.instrument_id ?? `${this.solverId}-solver`, "instrument_id");
    this.kind = requirePathSafeId(options.kind ?? "external-solver", "kind");
    this.mode = options.mode ?? "shadow";
    if (this.mode !== "shadow" && this.mode !== "supervised") throw new TypeError("mode must be shadow or supervised");
    if (!isNonEmptyString(options.command)) throw new TypeError("command must be a non-empty string");
    this.command = options.command;
    this.baseArgs = [...(options.base_args ?? [])];
    if (!isNonEmptyString(options.template_dir)) throw new TypeError("template_dir must be a non-empty string");
    this.templateDir = path.resolve(options.template_dir);
    this.entryFile = requireRelativeOutputPath(options.entry_file, "entry_file");
    if (!Array.isArray(options.outputs) || options.outputs.length === 0) {
      throw new TypeError("outputs must declare at least one output file");
    }
    this.outputs = (options.outputs as readonly unknown[]).map((raw, index) => {
      if (!isRecord(raw)) throw new TypeError(`outputs[${index}] must be an object`);
      const aggregate: SolverAggregate = isNonEmptyString(raw.aggregate) && (SOLVER_AGGREGATES as readonly string[]).includes(raw.aggregate)
        ? (raw.aggregate as SolverAggregate)
        : "last";
      if (raw.aggregate !== undefined && !(SOLVER_AGGREGATES as readonly unknown[]).includes(raw.aggregate)) {
        throw new TypeError(`unsupported aggregate: ${String(raw.aggregate)}`);
      }
      if (raw.media_type !== undefined && !isNonEmptyString(raw.media_type)) {
        throw new TypeError("outputs[].media_type must be a non-empty string");
      }
      const valueColumn = typeof raw.value_column === "number" ? raw.value_column : 1;
      if (!Number.isInteger(valueColumn) || valueColumn < 0 || valueColumn > 1) {
        throw new TypeError("value_column must be 0 or 1");
      }
      return {
        file: requireRelativeOutputPath(raw.file, "outputs[].file"),
        aggregate,
        value_column: valueColumn,
        ...(raw.metric === undefined ? {} : { metric: requirePathSafeId(raw.metric, "outputs[].metric") }),
        ...(raw.media_type === undefined ? {} : { media_type: raw.media_type }),
      };
    });
    this.timeoutMs = requireTimeout(options.timeout_ms ?? DEFAULT_TIMEOUT_MS, "timeout_ms");
    const maxOutputBytes = options.max_output_bytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    if (!Number.isInteger(maxOutputBytes) || maxOutputBytes < 1024) {
      throw new TypeError("max_output_bytes must be an integer of at least 1024");
    }
    this.maxOutputBytes = maxOutputBytes;
    this.logFile = requireRelativeOutputPath(options.log_file ?? DEFAULT_LOG_FILE, "log_file");
    this.probeArgs = [...(options.probe_args ?? ["--version"])];
    if (options.probe_version_pattern !== undefined) this.probeVersionPattern = options.probe_version_pattern;
    this.runner = options.runner ?? defaultRunner;
    this.clock = options.clock ?? (() => new Date());
    this.argvBuilder = options.argv_builder ?? ((context) => [...this.baseArgs, context.entry_file]);
    this.model = `${this.kind} external solver`;
    const descriptor: DriverCapabilityDescriptor = {
      name: SOLVER_CASE_CAPABILITY,
      effect: "simulate",
      risk: "low",
      reversible: true,
      parameters: { work_dir: "string", parameters: "object" },
    };
    this.descriptorList = [descriptor];
  }

  private nowIso(): string {
    const now = this.clock();
    if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new TypeError("clock must return a valid Date");
    return now.toISOString();
  }

  private capabilityHealth(): LabCapability["health"] {
    if (this.probeState === "available") return "healthy";
    if (this.probeState === "unavailable") return "unavailable";
    return "unknown";
  }

  private connectionStatus(): DriverConnectionStatus {
    const state: DriverConnectionState = this.disconnectedByCaller
      ? "disconnected"
      : this.probeState === "available"
        ? "connected"
        : this.probeState === "unavailable"
          ? "unavailable"
          : "disconnected";
    return {
      state,
      adapter: this.adapter,
      mode: this.mode,
      instrument_id: this.instrumentId,
      kind: this.kind,
      message: this.connectionMessage,
      shadow: this.mode === "shadow",
      checked_at: this.nowIso(),
      ...(this.solverVersion === null ? {} : { metadata: { solver: this.solverId, version: this.solverVersion } }),
    };
  }

  /** Probe the binary once; repeated calls reuse the first answer. */
  async probe(): Promise<SolverProbeResult> {
    if (this.probeState !== "unknown") {
      return {
        available: this.probeState === "available",
        command: this.command,
        version: this.solverVersion,
        error: this.probeState === "available" ? null : this.probeMessage,
      };
    }
    const result = await probeExternalSolver({
      command: this.command,
      args: this.probeArgs,
      runner: this.runner,
      ...(this.probeVersionPattern === undefined ? {} : { version_pattern: this.probeVersionPattern }),
    });
    if (result.available) {
      this.probeState = "available";
      this.solverVersion = result.version;
      this.probeMessage = `solver binary detected${result.version === null ? "" : ` (${result.version})`}`;
    } else {
      this.probeState = "unavailable";
      this.solverVersion = null;
      this.probeMessage = result.error ?? "solver not installed";
    }
    return result;
  }

  descriptors(): readonly DriverCapabilityDescriptor[] {
    return cloneDescriptors(this.descriptorList);
  }

  async connect(): Promise<DriverConnectionStatus> {
    this.disconnectedByCaller = false;
    const probe = await this.probe();
    this.connectionMessage = probe.available ? this.probeMessage : (probe.error ?? "solver not installed");
    return this.connectionStatus();
  }

  async status(): Promise<DriverStatus> {
    if (this.probeState === "unknown") await this.connect();
    return {
      ...this.connectionStatus(),
      capability_health: this.capabilityHealth(),
      action_count: this.descriptorList.length,
    };
  }

  async disconnect(): Promise<void> {
    this.disconnectedByCaller = true;
    this.connectionMessage = "disconnected";
  }

  async identify(): Promise<DriverIdentity> {
    return {
      instrument_id: this.instrumentId,
      kind: this.kind,
      model: this.model,
      serial: this.solverId,
      ...(this.solverVersion === null ? {} : { firmware: this.solverVersion }),
    };
  }

  async health(): Promise<DriverHealth> {
    const probe = await this.probe();
    return {
      state: probe.available ? "healthy" : "unavailable",
      checked_at: this.nowIso(),
      message: probe.available ? this.probeMessage : (probe.error ?? "solver not installed"),
    };
  }

  capabilities(): LabCapability {
    return {
      schema: LAB_CAPABILITY_SCHEMA,
      instrument_id: this.instrumentId,
      kind: this.kind,
      actions: this.descriptors(),
      limits: { timeout_ms: this.timeoutMs },
      health: this.capabilityHealth(),
      provenance: "simulated",
    };
  }

  async calibration(): Promise<CalibrationRecord> {
    return {
      instrument_id: this.instrumentId,
      status: "missing",
      notes: "No calibration record applies to an external solver binary; solver version is recorded instead.",
    };
  }

  async read(): Promise<DriverReadResult> {
    const probe = await this.probe();
    return {
      observations: [],
      artifacts: [],
      metadata: {
        operation: "solver_probe",
        solver: this.solverId,
        command: this.command,
        available: probe.available,
        version: probe.version,
      },
    };
  }

  async execute(action: CompiledAction, _context: DriverExecuteContext = {}): Promise<DriverExecuteResult> {
    if (!isRecord(action) || !isNonEmptyString(action.id) || action.instrument_id !== this.instrumentId) {
      return unavailableExecute("INVALID_ACTION", "Action must carry an id and the configured instrument_id.");
    }
    if (action.capability !== SOLVER_CASE_CAPABILITY) {
      return unavailableExecute("UNSUPPORTED_CAPABILITY", `Solver adapters only support ${SOLVER_CASE_CAPABILITY}.`);
    }
    const parameters = action.parameters;
    if (!isRecord(parameters) || !isNonEmptyString(parameters.work_dir)) {
      return unavailableExecute("INVALID_PARAMETERS", "solve_case requires a work_dir string.");
    }
    const declared = parameters.parameters;
    const result = await this.run({
      case_id: action.id,
      work_dir: parameters.work_dir,
      ...(declared === undefined ? {} : { parameters: declared as Record<string, number> }),
    });
    return {
      status: result.ok ? "succeeded" : "failed",
      observations: [],
      artifacts: result.outputs.map((output) => ({
        sha256: output.sha256,
        uri: path.posix.join(result.work_dir.replace(/\\/g, "/"), output.file),
        media_type: output.media_type,
      })),
      ...(result.error === null ? {} : { error: { code: result.error.code, message: result.error.message } }),
    };
  }

  /** Run one materialized case. Runtime failures are returned, never thrown. */
  async run(request: SolverRunRequest): Promise<SolverRunResult> {
    const startedMs = Date.now();
    const parameters = (request.parameters ?? {}) as Readonly<Record<string, number>>;
    let solverVersion = this.solverVersion;
    const base = {
      solver: this.solverId,
      kind: this.kind,
      command: this.command,
      case_id: request.case_id,
      work_dir: request.work_dir,
      parameters,
      solver_version: solverVersion,
      duration_ms: 0,
      exit_status: null,
      log_tail: null,
    } as SolverRunResult;
    const fail = (code: SolverErrorCode, message: string, extras: Partial<SolverRunResult> = {}): SolverRunResult => ({
      ...base,
      ...extras,
      ok: false,
      metrics: {},
      inputs: extras.inputs ?? [],
      outputs: [],
      duration_ms: Math.max(0, Date.now() - startedMs),
      error: { code, message },
    });

    for (const [name, value] of Object.entries(parameters)) {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        return fail("INVALID_CASE_PARAMETERS", `parameter ${name} must be a finite number`);
      }
    }
    if (!isNonEmptyString(request.case_id) || !SAFE_ID.test(request.case_id)) {
      return fail("INVALID_CASE_PARAMETERS", "case_id must be a path-safe identifier");
    }
    if (!isNonEmptyString(request.work_dir)) return fail("INVALID_CASE_PARAMETERS", "work_dir must be a non-empty string");

    const probe = await this.probe();
    if (!probe.available) {
      return fail(
        "SOLVER_NOT_INSTALLED",
        `solver not installed: \`${this.command}\` was not found or did not answer \`${this.probeArgs.join(" ")}\` (${probe.error ?? "unknown error"}). No case ran.`,
      );
    }
    solverVersion = this.solverVersion;

    const workDir = path.resolve(request.work_dir);
    const inputs: SolverArtifact[] = [];
    try {
      await this.materialize(workDir, parameters, inputs);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code: SolverErrorCode = message.startsWith("CASE_TEMPLATE_INVALID")
        ? "CASE_TEMPLATE_INVALID"
        : message.startsWith("CASE_DIR_NOT_EMPTY")
          ? "CASE_DIR_NOT_EMPTY"
          : "CASE_TEMPLATE_INVALID";
      return fail(code, message, { inputs });
    }

    let timeoutMs: number;
    try {
      timeoutMs = requireTimeout(request.timeout_ms ?? this.timeoutMs, "timeout_ms");
    } catch (error) {
      return fail("INVALID_CASE_PARAMETERS", error instanceof Error ? error.message : String(error), { inputs });
    }
    const argv = this.argvBuilder({ work_dir: workDir, entry_file: this.entryFile, log_file: this.logFile });
    for (const argument of argv) {
      if (typeof argument !== "string" || argument.includes("\u0000")) {
        return fail("INVALID_CASE_PARAMETERS", "argv entries must be strings without NUL bytes", { inputs });
      }
    }

    let processResult: SolverProcessResult;
    try {
      processResult = await this.runner({
        command: this.command,
        args: argv,
        cwd: workDir,
        timeout_ms: timeoutMs,
        max_output_bytes: this.maxOutputBytes,
      });
    } catch (error) {
      return fail("SOLVER_FAILED", error instanceof Error ? error.message : String(error), { inputs });
    }
    const logTail = await this.readLogTail(workDir);

    if (processResult.error !== undefined) {
      const notInstalled = processResult.error.code === "ENOENT";
      return fail(
        notInstalled ? "SOLVER_NOT_INSTALLED" : "SOLVER_FAILED",
        notInstalled
          ? `solver not installed: \`${this.command}\` was not found. No case ran.`
          : `solver process failed: ${processResult.error.message}`,
        { inputs, log_tail: logTail },
      );
    }
    if (processResult.timed_out) {
      return fail(
        "SOLVER_TIMEOUT",
        `solver exceeded its ${timeoutMs} ms timeout and was killed; no result was parsed.`,
        { inputs, exit_status: processResult.status, log_tail: logTail },
      );
    }
    if (processResult.status !== 0) {
      return fail(
        "SOLVER_FAILED",
        `solver exited with status ${String(processResult.status)}; no result was parsed.`,
        { inputs, exit_status: processResult.status, log_tail: logTail },
      );
    }

    const outputs: SolverArtifact[] = [];
    const metrics: Record<string, number> = {};
    try {
      for (const declaration of this.outputs) {
        const filePath = path.resolve(workDir, declaration.file);
        const relative = path.relative(workDir, filePath);
        if (relative.startsWith("..") || path.isAbsolute(relative)) {
          return fail("SOLVER_OUTPUT_INVALID", `declared output ${declaration.file} escapes the case directory`, { inputs, exit_status: 0, log_tail: logTail });
        }
        let text: string;
        try {
          text = await readFile(filePath, "utf8");
        } catch {
          return fail(
            "SOLVER_OUTPUT_MISSING",
            `solver exited 0 but did not write declared output ${declaration.file}; no metric is reported.`,
            { inputs, exit_status: 0, log_tail: logTail },
          );
        }
        const points = parseNumericPoints(text, declaration.file);
        const aggregate = declaration.aggregate ?? "last";
        const column = declaration.value_column ?? 1;
        const value = aggregatePoints(points.map((point) => [point[0], point[column] ?? point[1]] as const), aggregate);
        const metric = declaration.metric ?? path.basename(declaration.file, path.extname(declaration.file));
        if (Object.prototype.hasOwnProperty.call(metrics, metric)) {
          return fail("SOLVER_OUTPUT_INVALID", `duplicate metric name ${metric}`, { inputs, exit_status: 0, log_tail: logTail });
        }
        metrics[metric] = value;
        outputs.push({
          file: declaration.file,
          sha256: sha256Bytes(Buffer.from(text, "utf8")),
          media_type: declaration.media_type ?? "text/csv",
          points: points.length,
          metric,
          value,
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return fail("SOLVER_OUTPUT_INVALID", message, { inputs, exit_status: 0, log_tail: logTail });
    }

    return {
      ...base,
      ok: true,
      solver_version: solverVersion,
      metrics,
      inputs,
      outputs,
      exit_status: processResult.status,
      log_tail: logTail,
      duration_ms: Math.max(0, Date.now() - startedMs),
      error: null,
    };
  }

  private async materialize(
    workDir: string,
    parameters: Readonly<Record<string, number>>,
    inputs: SolverArtifact[],
  ): Promise<void> {
    const entries = await readdir(this.templateDir, { withFileTypes: true });
    const files = entries.filter((entry) => entry.isFile()).map((entry) => entry.name).sort();
    if (files.length === 0) throw new Error(`CASE_TEMPLATE_INVALID: template directory ${this.templateDir} has no files`);
    if (entries.some((entry) => entry.isDirectory())) {
      throw new Error("CASE_TEMPLATE_INVALID: nested template directories are not supported");
    }
    try {
      const existing = await readdir(workDir);
      if (existing.length > 0) throw new Error(`CASE_DIR_NOT_EMPTY: ${workDir} already has files`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.startsWith("CASE_DIR_NOT_EMPTY")) throw new Error(message);
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(message);
    }
    await mkdir(workDir, { recursive: true });
    for (const file of files) {
      const template = await readFile(path.join(this.templateDir, file), "utf8");
      const rendered = substituteTemplate(template, parameters, file);
      await writeFile(path.join(workDir, file), rendered, "utf8");
      inputs.push({ file, sha256: sha256Bytes(Buffer.from(rendered, "utf8")), media_type: "text/plain" });
    }
    if (!files.includes(this.entryFile)) {
      throw new Error(`CASE_TEMPLATE_INVALID: entry file ${this.entryFile} is absent from ${this.templateDir}`);
    }
  }

  private async readLogTail(workDir: string): Promise<string | null> {
    try {
      const text = await readFile(path.join(workDir, this.logFile), "utf8");
      return text.length === 0 ? null : text.slice(-2_000);
    } catch {
      return null;
    }
  }

  isStoppedLocally(): boolean {
    return this.stoppedLocally;
  }

  async stop(): Promise<void> {
    this.stoppedLocally = true;
  }
}

/**
 * Version banner pattern that matches only the solver's own name, so a
 * differently named binary (for example a test stub) never reports a borrowed
 * version number.
 */
export function solverVersionPattern(solverName: string): RegExp {
  return new RegExp(`(?<![\\w-])${escapeRegExp(solverName)}[-/ ]?([0-9][0-9A-Za-z.+\\-]*)`);
}
