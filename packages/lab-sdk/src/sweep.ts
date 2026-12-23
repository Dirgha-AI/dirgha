/**
 * Parameter-sweep orchestrator for external solvers.
 *
 * A sweep spec declares a case template, a numeric parameter grid, a target
 * metric and a hard budget (maximum runs plus optional wall clock). The
 * orchestrator compiles the grid, runs it through a bounded worker pool of
 * external solver processes, writes one signed evidence bundle per run, and
 * emits a deterministic summary JSON plus a plain SVG plot. It never links
 * solver code and never reports a metric for a run that did not produce one.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  CAMPAIGN_MANIFEST_SCHEMA,
  type CampaignEvidenceBundle,
  type CampaignManifest,
} from "../../lab-contracts/src/index.js";
import {
  CampaignEvidence,
  verificationKeyForSeal,
  verifyCampaignBundle,
  type CampaignSealOptions,
} from "../../lab-evidence/src/index.js";
import {
  createNgspiceSolver,
  ExternalSolverDriver,
  type SolverOutputDeclaration,
  type SolverRunResult,
  type SolverRunner,
} from "../../lab-drivers/src/index.js";
import { LabSdkError } from "./io.js";

export const SWEEP_SPEC_SCHEMA = "dirgha.lab.sweep-spec/1" as const;
export const SWEEP_SUMMARY_SCHEMA = "dirgha.lab.sweep-summary/1" as const;
export const SWEEP_SOLVER_KINDS = ["ngspice", "external"] as const;
export type SweepSolverKind = (typeof SWEEP_SOLVER_KINDS)[number];
export const SWEEP_STOP_REASONS = ["completed", "budget_wallclock"] as const;
export type SweepStopReason = (typeof SWEEP_STOP_REASONS)[number];
export const SWEEP_MAX_GRID_RUNS = 1_000;
export const SWEEP_MAX_CONCURRENCY = 8;
export const SWEEP_DEFAULT_CONCURRENCY = 2;

export interface SweepSolverSpec {
  readonly kind: SweepSolverKind;
  readonly id?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  /** argv for the availability/version probe; defaults to `--version`. */
  readonly probe_args?: readonly string[];
  readonly case_template: string;
  readonly entry_file: string;
  readonly outputs: readonly SolverOutputDeclaration[];
  readonly timeout_ms?: number;
}

export interface SweepBudget {
  readonly max_runs: number;
  readonly max_wall_clock_s?: number;
  readonly concurrency?: number;
}

export interface SweepObjective {
  readonly metric: string;
  readonly direction: "maximize" | "minimize";
}

export interface SweepSpec {
  readonly schema: typeof SWEEP_SPEC_SCHEMA;
  readonly sweep_id: string;
  readonly solver: SweepSolverSpec;
  readonly grid: Readonly<Record<string, readonly number[]>>;
  readonly objective: SweepObjective;
  readonly budget: SweepBudget;
  readonly output_dir?: string;
}

export interface SweepRunEntry {
  readonly run_id: string;
  readonly status: "succeeded" | "failed" | "skipped";
  readonly parameters: Readonly<Record<string, number>>;
  readonly metrics: Readonly<Record<string, number>>;
  readonly value: number | null;
  readonly duration_ms: number;
  readonly evidence_file: string | null;
  readonly evidence_sha256: string | null;
  readonly evidence_verified: boolean;
  readonly error: { readonly code: string; readonly message: string } | null;
}

export interface SweepSummary {
  readonly schema: typeof SWEEP_SUMMARY_SCHEMA;
  readonly sweep_id: string;
  readonly objective: SweepObjective;
  readonly solver: {
    readonly kind: SweepSolverKind;
    readonly id: string;
    readonly command: string;
    readonly version: string | null;
    readonly provenance: "simulated";
  };
  readonly budget: {
    readonly max_runs: number;
    readonly max_wall_clock_s: number | null;
    readonly concurrency: number;
    readonly planned_runs: number;
    readonly executed_runs: number;
    readonly failed_runs: number;
    readonly skipped_runs: number;
    readonly stopped_reason: SweepStopReason;
  };
  readonly best: { readonly run_id: string; readonly value: number; readonly parameters: Readonly<Record<string, number>> } | null;
  readonly runs: readonly SweepRunEntry[];
  readonly artifacts: { readonly plot: string };
  readonly created_at: string;
}

export interface SweepRunOptions {
  readonly seal?: CampaignSealOptions;
  /** Overrides `spec.output_dir`; resolved against `base_dir`. */
  readonly output_dir?: string;
  /** Directory that relative spec paths resolve against (the spec's folder). */
  readonly base_dir?: string;
  readonly runner?: SolverRunner;
  readonly clock?: () => Date;
  readonly now_ms?: () => number;
}

export interface SweepOutcome {
  readonly ok: boolean;
  readonly summary: SweepSummary;
  readonly verification: { readonly ok: boolean; readonly errors: readonly string[] };
  readonly paths: {
    readonly summary: string;
    readonly plot: string;
    readonly evidence: readonly string[];
  };
  readonly errors: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Validate a sweep spec, returning every problem with its JSON path. */
export function validateSweepSpec(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) return ["sweep spec must be an object"];
  if (raw.schema !== SWEEP_SPEC_SCHEMA) errors.push(`schema must be ${SWEEP_SPEC_SCHEMA}`);
  if (!isNonEmptyString(raw.sweep_id) || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(raw.sweep_id)) {
    errors.push("sweep_id must be a path-safe identifier");
  }

  if (!isRecord(raw.solver)) {
    errors.push("solver must be an object");
  } else {
    const solver = raw.solver;
    if (typeof solver.kind !== "string" || !SWEEP_SOLVER_KINDS.includes(solver.kind as SweepSolverKind)) {
      errors.push(`solver.kind must be one of ${SWEEP_SOLVER_KINDS.join(", ")}`);
    }
    if (solver.id !== undefined && (!isNonEmptyString(solver.id) || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(solver.id))) {
      errors.push("solver.id must be a path-safe identifier");
    }
    if (solver.command !== undefined && !isNonEmptyString(solver.command)) errors.push("solver.command must be a non-empty string");
    if (solver.kind === "external" && !isNonEmptyString(solver.command)) errors.push("solver.command is required for kind external");
    if (solver.args !== undefined && (!Array.isArray(solver.args) || solver.args.some((arg) => typeof arg !== "string"))) {
      errors.push("solver.args must be an array of strings");
    }
    if (solver.probe_args !== undefined && (!Array.isArray(solver.probe_args) || solver.probe_args.some((arg) => typeof arg !== "string"))) {
      errors.push("solver.probe_args must be an array of strings");
    }
    if (!isNonEmptyString(solver.case_template)) errors.push("solver.case_template must be a non-empty string");
    if (!isNonEmptyString(solver.entry_file) || path.isAbsolute(solver.entry_file) || solver.entry_file.split(/[\\/]/).includes("..")) {
      errors.push("solver.entry_file must be a relative file name");
    }
    if (!Array.isArray(solver.outputs) || solver.outputs.length === 0) {
      errors.push("solver.outputs must declare at least one output file");
    } else {
      solver.outputs.forEach((output, index) => {
        const label = `solver.outputs[${index}]`;
        if (!isRecord(output)) {
          errors.push(`${label} must be an object`);
          return;
        }
        if (!isNonEmptyString(output.file) || path.isAbsolute(output.file) || output.file.split(/[\\/]/).includes("..")) {
          errors.push(`${label}.file must be a relative file name`);
        }
        if (output.metric !== undefined && !isNonEmptyString(output.metric)) errors.push(`${label}.metric must be a non-empty string`);
        if (output.aggregate !== undefined && !["last", "max", "min", "mean"].includes(String(output.aggregate))) {
          errors.push(`${label}.aggregate must be last, max, min or mean`);
        }
      });
    }
    if (solver.timeout_ms !== undefined && (!Number.isInteger(solver.timeout_ms) || Number(solver.timeout_ms) < 1)) {
      errors.push("solver.timeout_ms must be a positive integer");
    }
  }

  if (!isRecord(raw.grid) || Object.keys(raw.grid).length === 0) {
    errors.push("grid must be a non-empty object of parameter value lists");
  } else {
    for (const [name, values] of Object.entries(raw.grid)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) errors.push(`grid.${name} must be a valid parameter name`);
      if (!Array.isArray(values) || values.length === 0) {
        errors.push(`grid.${name} must be a non-empty array of numbers`);
        continue;
      }
      if (!values.every(isFiniteNumber)) errors.push(`grid.${name} must contain only finite numbers`);
      if (new Set(values).size !== values.length) errors.push(`grid.${name} must not repeat a value`);
    }
  }

  if (!isRecord(raw.objective)) {
    errors.push("objective must be an object");
  } else {
    if (!isNonEmptyString(raw.objective.metric)) errors.push("objective.metric must be a non-empty string");
    if (raw.objective.direction !== "maximize" && raw.objective.direction !== "minimize") {
      errors.push("objective.direction must be maximize or minimize");
    }
  }

  if (!isRecord(raw.budget)) {
    errors.push("budget must be an object");
  } else {
    if (!Number.isInteger(raw.budget.max_runs) || Number(raw.budget.max_runs) < 1) {
      errors.push("budget.max_runs must be a positive integer");
    }
    if (raw.budget.max_wall_clock_s !== undefined && (!isFiniteNumber(raw.budget.max_wall_clock_s) || Number(raw.budget.max_wall_clock_s) <= 0)) {
      errors.push("budget.max_wall_clock_s must be a positive number");
    }
    if (raw.budget.concurrency !== undefined) {
      const concurrency = raw.budget.concurrency;
      if (!Number.isInteger(concurrency) || Number(concurrency) < 1 || Number(concurrency) > SWEEP_MAX_CONCURRENCY) {
        errors.push(`budget.concurrency must be an integer between 1 and ${SWEEP_MAX_CONCURRENCY}`);
      }
    }
  }
  if (raw.output_dir !== undefined && !isNonEmptyString(raw.output_dir)) errors.push("output_dir must be a non-empty string");
  return errors;
}

function metricNames(solver: SweepSolverSpec): string[] {
  return solver.outputs.map((output) => output.metric ?? path.basename(output.file, path.extname(output.file)));
}

export interface SweepGridPoint {
  readonly run_id: string;
  readonly parameters: Readonly<Record<string, number>>;
}

/** Compile the grid into ordered runs, sorted by parameter name then value order. */
export function expandSweepGrid(spec: SweepSpec): SweepGridPoint[] {
  const names = Object.keys(spec.grid).sort();
  let points: Array<Record<string, number>> = [{}];
  for (const name of names) {
    const values = spec.grid[name] ?? [];
    const next: Array<Record<string, number>> = [];
    for (const point of points) {
      for (const value of values) next.push({ ...point, [name]: value });
    }
    points = next;
  }
  return points.map((parameters, index) => ({
    run_id: `${spec.sweep_id}-${String(index + 1).padStart(3, "0")}`,
    parameters,
  }));
}

function normalizeSpec(raw: unknown): SweepSpec {
  const errors = validateSweepSpec(raw);
  if (errors.length > 0) throw new LabSdkError("INVALID_INPUT", `Invalid sweep spec: ${errors.join("; ")}`);
  const spec = raw as SweepSpec;
  const metrics = metricNames(spec.solver);
  if (!metrics.includes(spec.objective.metric)) {
    throw new LabSdkError(
      "INVALID_INPUT",
      `Invalid sweep spec: objective.metric ${spec.objective.metric} is not one of the declared metrics (${metrics.join(", ")})`,
    );
  }
  return spec;
}

function resolveAgainst(baseDir: string, target: string): string {
  return path.isAbsolute(target) ? target : path.resolve(baseDir, target);
}

/**
 * Relative, non-flag argv entries (a stub script, an include file) resolve
 * against the spec directory so a spec runs from any working directory.
 */
function looksLikePath(value: string): boolean {
  return value.includes("/") || value.includes("\\") || value.startsWith(".");
}

function resolveArgs(args: readonly string[] | undefined, baseDir: string): string[] | undefined {
  if (args === undefined) return undefined;
  return args.map((argument) => (argument.startsWith("-") || !looksLikePath(argument) ? argument : resolveAgainst(baseDir, argument)));
}

function buildSolver(spec: SweepSpec, baseDir: string, options: SweepRunOptions): ExternalSolverDriver {
  const templateDir = resolveAgainst(baseDir, spec.solver.case_template);
  const args = resolveArgs(spec.solver.args, baseDir);
  const probeArgs = resolveArgs(spec.solver.probe_args, baseDir);
  const shared = {
    template_dir: templateDir,
    entry_file: spec.solver.entry_file,
    outputs: spec.solver.outputs,
    ...(spec.solver.timeout_ms === undefined ? {} : { timeout_ms: spec.solver.timeout_ms }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  };
  if (spec.solver.kind === "ngspice") {
    return createNgspiceSolver({
      ...shared,
      ...(spec.solver.command === undefined ? {} : { command: spec.solver.command }),
      ...(args === undefined ? {} : { base_args: args }),
      ...(probeArgs === undefined ? {} : { probe_args: probeArgs }),
    });
  }
  return new ExternalSolverDriver({
    solver_id: spec.solver.id ?? "external-solver",
    kind: "external-solver",
    command: spec.solver.command === undefined ? "" : looksLikePath(spec.solver.command) ? resolveAgainst(baseDir, spec.solver.command) : spec.solver.command,
    base_args: args ?? [],
    ...(probeArgs === undefined ? {} : { probe_args: probeArgs }),
    ...shared,
  });
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function formatTick(value: number): string {
  if (value === 0) return "0";
  const magnitude = Math.abs(value);
  if (magnitude >= 10_000 || magnitude < 0.01) return value.toExponential(2).replace("e+", "e");
  return String(Number(value.toPrecision(4)));
}

const SERIES_COLORS = ["#2563eb", "#dc2626", "#16a34a", "#9333ea", "#ea580c", "#0891b2", "#a16207", "#4b5563"];

/** Render a deterministic plain-SVG plot of the sweep (no chart dependency). */
export function renderSweepSvg(summary: SweepSummary): string {
  const width = 760;
  const height = 420;
  const left = 78;
  const right = 24;
  const top = 32;
  const bottom = 64;
  const plotWidth = width - left - right;
  const plotHeight = height - top - bottom;
  const metric = summary.objective.metric;
  const succeeded = summary.runs.filter((run) => run.status === "succeeded" && run.value !== null);
  const parameterNames = Object.keys(summary.runs[0]?.parameters ?? {}).sort();
  const varying = parameterNames.filter((name) => {
    const values = new Set(summary.runs.map((run) => run.parameters[name]));
    return values.size > 1;
  });
  const xName = varying.length === 0 ? null : varying[varying.length - 1]!;
  const groupNames = parameterNames.filter((name) => name !== xName);
  const points = succeeded.map((run, index) => ({
    run,
    x: xName === null ? index + 1 : (run.parameters[xName] ?? index + 1),
    y: run.value as number,
    group: groupNames.map((name) => `${name}=${String(run.parameters[name])}`).join(" "),
  }));
  const xLabel = xName ?? "run";
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  const xMin = xs.length === 0 ? 0 : Math.min(...xs);
  const xMax = xs.length === 0 ? 1 : Math.max(...xs);
  const yMin = ys.length === 0 ? 0 : Math.min(...ys);
  const yMax = ys.length === 0 ? 1 : Math.max(...ys);
  const xSpan = xMax - xMin === 0 ? 1 : xMax - xMin;
  const ySpan = yMax - yMin === 0 ? Math.abs(yMax) || 1 : yMax - yMin;
  const scaleX = (value: number): number => left + (xMax === xMin ? plotWidth / 2 : ((value - xMin) / xSpan) * plotWidth);
  const scaleY = (value: number): number => top + plotHeight - ((value - yMin) / ySpan) * plotHeight;

  const lines: string[] = [];
  lines.push(`<?xml version="1.0" encoding="UTF-8"?>`);
  lines.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(`${summary.sweep_id}: ${metric} across ${xLabel}`)}">`,
  );
  lines.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="#ffffff"/>`);
  lines.push(`<text x="${left}" y="20" font-family="monospace" font-size="13" fill="#111827">${escapeXml(`${summary.sweep_id} — ${metric} vs ${xLabel}`)}</text>`);
  for (let step = 0; step <= 4; step += 1) {
    const value = yMin + (ySpan * step) / 4;
    const y = scaleY(value);
    lines.push(`<line x1="${left}" y1="${y.toFixed(2)}" x2="${left + plotWidth}" y2="${y.toFixed(2)}" stroke="#e5e7eb" stroke-width="1"/>`);
    lines.push(`<text x="${left - 8}" y="${(y + 4).toFixed(2)}" text-anchor="end" font-family="monospace" font-size="10" fill="#4b5563">${escapeXml(formatTick(value))}</text>`);
  }
  lines.push(`<line x1="${left}" y1="${top}" x2="${left}" y2="${top + plotHeight}" stroke="#111827" stroke-width="1"/>`);
  lines.push(`<line x1="${left}" y1="${top + plotHeight}" x2="${left + plotWidth}" y2="${top + plotHeight}" stroke="#111827" stroke-width="1"/>`);
  lines.push(`<text x="${left + plotWidth / 2}" y="${height - 34}" text-anchor="middle" font-family="monospace" font-size="11" fill="#111827">${escapeXml(xLabel)}</text>`);
  lines.push(`<text x="16" y="${top + plotHeight / 2}" text-anchor="middle" transform="rotate(-90 16 ${top + plotHeight / 2})" font-family="monospace" font-size="11" fill="#111827">${escapeXml(metric)}</text>`);

  const groups = new Map<string, typeof points>();
  for (const point of points) {
    const list = groups.get(point.group) ?? [];
    list.push(point);
    groups.set(point.group, list);
  }
  const groupKeys = [...groups.keys()].sort();
  groupKeys.forEach((key, index) => {
    const pointsForGroup = [...(groups.get(key) ?? [])].sort((a, b) => a.x - b.x || a.run.run_id.localeCompare(b.run.run_id));
    const color = SERIES_COLORS[index % SERIES_COLORS.length]!;
    if (pointsForGroup.length > 1) {
      const pathData = pointsForGroup.map((point) => `${scaleX(point.x).toFixed(2)},${scaleY(point.y).toFixed(2)}`).join(" ");
      lines.push(`<polyline fill="none" stroke="${color}" stroke-width="1.5" points="${pathData}"/>`);
    }
    for (const point of pointsForGroup) {
      lines.push(`<circle cx="${scaleX(point.x).toFixed(2)}" cy="${scaleY(point.y).toFixed(2)}" r="3.5" fill="${color}"><title>${escapeXml(`${point.run.run_id} ${xLabel}=${formatTick(point.x)} ${metric}=${formatTick(point.y)}`)}</title></circle>`);
    }
  });

  const legendItems = groupKeys.length > 0 ? groupKeys : ["all runs"];
  legendItems.slice(0, 8).forEach((key, index) => {
    const color = SERIES_COLORS[index % SERIES_COLORS.length]!;
    const x = left + 4 + index * 92;
    const y = height - 14;
    lines.push(`<rect x="${x}" y="${y - 8}" width="10" height="10" fill="${color}"/>`);
    lines.push(`<text x="${x + 14}" y="${y}" font-family="monospace" font-size="10" fill="#111827">${escapeXml(key.slice(0, 18))}</text>`);
  });
  lines.push(`</svg>`);
  return `${lines.join("\n")}\n`;
}

function buildSummary(spec: SweepSpec, solver: { id: string; command: string; version: string | null }, budget: SweepSummary["budget"], runs: readonly SweepRunEntry[], createdAt: string): SweepSummary {
  let best: SweepSummary["best"] = null;
  for (const run of runs) {
    if (run.status !== "succeeded" || run.value === null) continue;
    if (best === null) {
      best = { run_id: run.run_id, value: run.value, parameters: run.parameters };
      continue;
    }
    const better = spec.objective.direction === "maximize" ? run.value > best.value : run.value < best.value;
    if (better) best = { run_id: run.run_id, value: run.value, parameters: run.parameters };
  }
  return {
    schema: SWEEP_SUMMARY_SCHEMA,
    sweep_id: spec.sweep_id,
    objective: { metric: spec.objective.metric, direction: spec.objective.direction },
    solver: {
      kind: spec.solver.kind,
      id: solver.id,
      command: solver.command,
      version: solver.version,
      provenance: "simulated",
    },
    budget,
    best,
    runs,
    artifacts: { plot: "sweep.svg" },
    created_at: createdAt,
  };
}

/**
 * Run a validated sweep spec end to end.
 *
 * Throws `LabSdkError("INVALID_INPUT")` for a malformed spec and
 * `LabSdkError("SWEEP_BUDGET_EXCEEDED")` when the grid is larger than
 * `budget.max_runs`, in both cases before any solver process starts.
 */
export async function runSweep(rawSpec: unknown, options: SweepRunOptions = {}): Promise<SweepOutcome> {
  const spec = normalizeSpec(rawSpec);
  const baseDir = path.resolve(options.base_dir ?? process.cwd());
  const outputDir = resolveAgainst(baseDir, options.output_dir ?? spec.output_dir ?? path.join("sweeps", spec.sweep_id));
  const points = expandSweepGrid(spec);
  if (points.length > SWEEP_MAX_GRID_RUNS) {
    throw new LabSdkError("INVALID_INPUT", `Sweep grid expands to ${points.length} runs, above the ${SWEEP_MAX_GRID_RUNS} run ceiling`);
  }
  if (points.length > spec.budget.max_runs) {
    throw new LabSdkError(
      "SWEEP_BUDGET_EXCEEDED",
      `Sweep grid expands to ${points.length} runs but budget.max_runs is ${spec.budget.max_runs}; refusing to start.`,
    );
  }

  const templateDir = resolveAgainst(baseDir, spec.solver.case_template);
  const outputInsideTemplate = path.relative(templateDir, outputDir);
  if (!outputInsideTemplate.startsWith("..") && !path.isAbsolute(outputInsideTemplate)) {
    throw new LabSdkError(
      "INVALID_INPUT",
      `output_dir ${outputDir} is inside the case template ${templateDir}; the solver adapter refuses a template with nested directories, so write sweep output beside it.`,
    );
  }

  const clock = options.clock ?? (() => new Date());
  const nowMs = options.now_ms ?? (() => Date.now());
  const seal: CampaignSealOptions = options.seal ?? { scheme: "ed25519-v1" };
  const solver = buildSolver(spec, baseDir, options);
  const probe = await solver.probe();
  const solverInfo = {
    id: spec.solver.id ?? spec.solver.kind,
    command: spec.solver.command ?? (spec.solver.kind === "ngspice" ? "ngspice" : "unknown"),
    version: probe.version,
  };

  const entryPath = path.join(resolveAgainst(baseDir, spec.solver.case_template), spec.solver.entry_file);
  let caseDigest: string;
  try {
    caseDigest = sha256(await readFile(entryPath, "utf8"));
  } catch (error) {
    throw new LabSdkError(
      "FILE_READ_FAILED",
      `Cannot read case template entry ${entryPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  await mkdir(outputDir, { recursive: true });
  const runsDir = path.join(outputDir, "runs");
  await mkdir(runsDir, { recursive: true });

  const concurrency = spec.budget.concurrency ?? SWEEP_DEFAULT_CONCURRENCY;
  const maxWallClock = spec.budget.max_wall_clock_s ?? null;
  const startedAt = nowMs();
  const entries: SweepRunEntry[] = new Array<SweepRunEntry>(points.length);
  const evidenceFiles: string[] = [];
  const errors: string[] = [];
  let cursor = 0;
  let stoppedReason: SweepStopReason = "completed";

  const executePoint = async (point: SweepGridPoint): Promise<SweepRunEntry> => {
    const runDir = path.join(runsDir, point.run_id);
    const workDir = path.join(runDir, "case");
    await mkdir(runDir, { recursive: true });
    let result: SolverRunResult;
    try {
      result = await solver.run({ case_id: point.run_id, work_dir: workDir, parameters: point.parameters });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        run_id: point.run_id,
        status: "failed",
        parameters: point.parameters,
        metrics: {},
        value: null,
        duration_ms: 0,
        evidence_file: null,
        evidence_sha256: null,
        evidence_verified: false,
        error: { code: "SOLVER_FAILED", message },
      };
    }

    const manifest: CampaignManifest = {
      schema: CAMPAIGN_MANIFEST_SCHEMA,
      campaign_id: spec.sweep_id,
      protocol: {
        protocol_id: `${spec.sweep_id}:${point.run_id}`,
        version: "1.0.0",
        sha256: result.inputs.find((input) => input.file === spec.solver.entry_file)?.sha256 ?? caseDigest,
      },
      workcell_id: `solver:${solverInfo.id}`,
      created_at: clock().toISOString(),
      agent: "dirgha-lab-sweep",
      provenance: "simulated",
      metadata: {
        solver_kind: spec.solver.kind,
        solver_command: solverInfo.command,
        solver_version: solverInfo.version,
        run_id: point.run_id,
        parameters: point.parameters,
        objective: spec.objective,
      },
    };
    const evidence = new CampaignEvidence(manifest);
    evidence.append("sweep_run_started", {
      run_id: point.run_id,
      parameters: point.parameters,
      budget: { max_runs: spec.budget.max_runs, max_wall_clock_s: maxWallClock, concurrency },
    });
    for (const input of result.inputs) evidence.attachArtifact({ sha256: input.sha256, uri: `case/${input.file}`, media_type: input.media_type });
    if (result.ok) {
      evidence.append("sweep_run_completed", {
        run_id: point.run_id,
        metrics: result.metrics,
        duration_ms: result.duration_ms,
        exit_status: result.exit_status,
        solver_version: result.solver_version,
      });
      for (const output of result.outputs) {
        evidence.attachArtifact({ sha256: output.sha256, uri: `case/${output.file}`, media_type: output.media_type });
      }
    } else {
      evidence.append("sweep_run_failed", {
        run_id: point.run_id,
        error_code: result.error?.code ?? "SOLVER_FAILED",
        error: result.error?.message ?? "solver run failed",
      });
    }
    evidence.attachArtifact({ sha256: sha256(JSON.stringify({ metrics: result.metrics, error: result.error })), media_type: "application/json" });
    evidence.seal(seal);
    const bundle: CampaignEvidenceBundle = evidence.toBundle();
    const verificationKey = verificationKeyForSeal(seal);
    const verification = verifyCampaignBundle(bundle, {
      allowUnsigned: seal.scheme === "unsigned-dev" || seal.scheme === undefined,
      ...(seal.scheme === "hmac-sha256-dev" ? { hmacKey: seal.key as string | Uint8Array } : {}),
      ...(verificationKey === undefined ? {} : { publicKey: verificationKey }),
    });
    if (!verification.ok) errors.push(`${point.run_id}: evidence verification failed: ${verification.errors.join("; ")}`);
    const bundleText = `${JSON.stringify(bundle, null, 2)}\n`;
    const evidencePath = path.join(runDir, "evidence.json");
    await writeFile(evidencePath, bundleText, "utf8");
    evidenceFiles.push(evidencePath);

    const metricValue = result.ok && isFiniteNumber(result.metrics[spec.objective.metric])
      ? result.metrics[spec.objective.metric]!
      : null;
    if (result.ok && metricValue === null) {
      errors.push(`${point.run_id}: solver succeeded without the objective metric ${spec.objective.metric}`);
    }
    return {
      run_id: point.run_id,
      status: result.ok ? "succeeded" : "failed",
      parameters: point.parameters,
      metrics: result.metrics,
      value: metricValue,
      duration_ms: result.duration_ms,
      evidence_file: path.relative(outputDir, evidencePath).replace(/\\/g, "/"),
      evidence_sha256: sha256(bundleText),
      evidence_verified: verification.ok,
      error: result.error === null ? null : { code: result.error.code, message: result.error.message },
    };
  };

  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= points.length) return;
      if (maxWallClock !== null && (nowMs() - startedAt) / 1000 >= maxWallClock) {
        stoppedReason = "budget_wallclock";
        return;
      }
      entries[index] = await executePoint(points[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, points.length) }, worker));

  for (let index = 0; index < points.length; index += 1) {
    if (entries[index] === undefined) {
      entries[index] = {
        run_id: points[index]!.run_id,
        status: "skipped",
        parameters: points[index]!.parameters,
        metrics: {},
        value: null,
        duration_ms: 0,
        evidence_file: null,
        evidence_sha256: null,
        evidence_verified: false,
        error: { code: "SWEEP_WALL_CLOCK_EXHAUSTED", message: "Not started: the sweep wall-clock budget was exhausted." },
      };
    }
  }

  const budget = {
    max_runs: spec.budget.max_runs,
    max_wall_clock_s: maxWallClock,
    concurrency,
    planned_runs: points.length,
    executed_runs: entries.filter((entry) => entry.status !== "skipped").length,
    failed_runs: entries.filter((entry) => entry.status === "failed").length,
    skipped_runs: entries.filter((entry) => entry.status === "skipped").length,
    stopped_reason: stoppedReason,
  };
  const summary = buildSummary(spec, solverInfo, budget, entries, clock().toISOString());
  const summaryPath = path.join(outputDir, "summary.json");
  await writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  const plotPath = path.join(outputDir, "sweep.svg");
  await writeFile(plotPath, renderSweepSvg(summary), "utf8");

  const failed = entries.filter((entry) => entry.status === "failed");
  if (failed.length > 0) {
    for (const entry of failed) errors.push(`${entry.run_id}: ${entry.error?.code ?? "SOLVER_FAILED"}: ${entry.error?.message ?? "solver run failed"}`);
  }
  const verification = { ok: errors.length === 0, errors };
  return {
    ok: failed.length === 0 && stoppedReason === "completed" && verification.ok,
    summary,
    verification,
    paths: { summary: summaryPath, plot: plotPath, evidence: evidenceFiles },
    errors,
  };
}
