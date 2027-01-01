/**
 * tinker/eval-run.ts — paired evaluation over a sealed Kiln split.
 *
 * The eval split is a JSONL file of decision items:
 *   { "id": "e1", "input": "…", "expected": "allow" }
 *
 * A model's predictions are a JSONL file of `{ "id": "...", "label": "..." }`
 * rows. Both the baseline and the candidate are scored on the same items; a
 * missing prediction is a failure, never skipped. The paired reports are
 * handed to the existing exact McNemar gate (`src/eval/gate.ts`) — the gate
 * verdict is the only thing a policy mapping will accept.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFileSync } from "node:fs";
import { canonicalizeJcs, sha256Hex } from "../safety/lokahi-crypto.js";
import { evaluateGate, type GateDecision, type GatePolicy } from "../eval/gate.js";
import type { EvalReport, EvalResult } from "../eval/types.js";
import {
  parseJsonlRows,
  verifyDatasetFiles,
  type KilnDatasetManifest,
  type KilnDatasetResult,
} from "./dataset.js";

export const KILN_EVAL_REPORT_SCHEMA_VERSION = "dirgha.kiln-eval.v1" as const;

export const DEFAULT_KILN_GATE_POLICY: GatePolicy = {
  minTotal: 4,
  minLiftPp: 0,
  maxRegressionPp: 0,
  requireSignificance: true,
  alpha: 0.05,
};

export interface KilnEvalItem {
  id: string;
  input: string;
  expected: string;
}

export interface KilnEvalReport {
  schemaVersion: typeof KILN_EVAL_REPORT_SCHEMA_VERSION;
  suite: string;
  model: string;
  datasetDigest: string;
  evaluatedAt: string;
  gate: GatePolicy;
  baseline: { passed: number; total: number; passRate: number };
  candidate: { passed: number; total: number; passRate: number };
  liftPp: number;
  pValue?: number;
  pass: boolean;
  reasons: string[];
  regressions: string[];
  improvements: string[];
  baselineReport: EvalReport;
  candidateReport: EvalReport;
  reportDigest: string;
}

export type KilnEvalReportBody = Omit<KilnEvalReport, "reportDigest">;

export function kilnEvalReportDigest(report: KilnEvalReportBody | KilnEvalReport): string {
  const body: KilnEvalReportBody =
    "reportDigest" in report
      ? (() => {
          const { reportDigest: _digest, ...rest } = report as KilnEvalReport;
          return rest;
        })()
      : (report as KilnEvalReportBody);
  return `sha256:${sha256Hex(canonicalizeJcs(body))}`;
}

/**
 * Read the sealed eval split. Refuses when the dataset is not sealed, the
 * file no longer hashes to the manifest pin, or the rows are malformed.
 */
export function readSealedEvalItems(
  manifest: KilnDatasetManifest,
  storeDir: string,
): KilnDatasetResult<{ items: KilnEvalItem[]; evalDigest: string }> {
  if (!manifest.eval || !manifest.splitDigest) {
    return { ok: false, reason: "dataset_not_sealed" };
  }
  const files = verifyDatasetFiles(storeDir, manifest);
  if (!files.ok) return files;
  if (files.evalText === undefined) {
    return { ok: false, reason: "dataset_not_sealed" };
  }
  const parsed = parseJsonlRows(files.evalText);
  if (!parsed.ok) return parsed;
  const items: KilnEvalItem[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < parsed.rows.length; index += 1) {
    const row = parsed.rows[index] as Record<string, unknown>;
    const { id, input, expected } = row;
    if (typeof id !== "string" || id.length === 0) {
      return { ok: false, reason: "eval_item_invalid", errors: [`row ${index + 1}: id`] };
    }
    if (typeof input !== "string" || input.length === 0) {
      return { ok: false, reason: "eval_item_invalid", errors: [`row ${index + 1}: input`] };
    }
    if (typeof expected !== "string" || expected.length === 0) {
      return { ok: false, reason: "eval_item_invalid", errors: [`row ${index + 1}: expected`] };
    }
    if (seen.has(id)) {
      return { ok: false, reason: "eval_item_duplicate_id", errors: [id] };
    }
    seen.add(id);
    items.push({ id, input, expected });
  }
  return { ok: true, items, evalDigest: manifest.splitDigest };
}

/** Parse a predictions JSONL document into id → label. */
export function parsePredictions(
  text: string,
): KilnDatasetResult<{ predictions: Record<string, string> }> {
  const lines = text.split(/\r?\n/);
  const predictions: Record<string, string> = {};
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!.trim();
    if (line.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return { ok: false, reason: "predictions_invalid_jsonl", errors: [`line ${index + 1}`] };
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, reason: "predictions_row_not_object", errors: [`line ${index + 1}`] };
    }
    const row = parsed as Record<string, unknown>;
    if (typeof row.id !== "string" || row.id.length === 0) {
      return { ok: false, reason: "predictions_id_missing", errors: [`line ${index + 1}`] };
    }
    if (typeof row.label !== "string" || row.label.length === 0) {
      return { ok: false, reason: "predictions_label_missing", errors: [`line ${index + 1}`] };
    }
    if (Object.prototype.hasOwnProperty.call(predictions, row.id)) {
      return { ok: false, reason: "predictions_duplicate_id", errors: [row.id] };
    }
    predictions[row.id] = row.label;
  }
  return { ok: true, predictions };
}

export function loadPredictionsFile(
  path: string,
): KilnDatasetResult<{ predictions: Record<string, string> }> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return { ok: false, reason: `predictions_unreadable:${(error as Error).message}` };
  }
  return parsePredictions(text);
}

/** Validate an operator-supplied gate policy JSON document. */
export function parseGatePolicy(raw: unknown): KilnDatasetResult<{ policy: GatePolicy }> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: "gate_policy_invalid" };
  }
  const record = raw as Record<string, unknown>;
  const allowed = new Set([
    "minTotal",
    "minLiftPp",
    "maxRegressionPp",
    "maxCostIncreasePct",
    "requireSignificance",
    "alpha",
  ]);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) return { ok: false, reason: `gate_policy_unknown_field:${key}` };
  }
  const policy: GatePolicy = {};
  for (const key of ["minTotal", "minLiftPp", "maxRegressionPp", "maxCostIncreasePct", "alpha"] as const) {
    const value = record[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return { ok: false, reason: `gate_policy_field_invalid:${key}` };
    }
    policy[key] = value;
  }
  if (record.requireSignificance !== undefined) {
    if (typeof record.requireSignificance !== "boolean") {
      return { ok: false, reason: "gate_policy_field_invalid:requireSignificance" };
    }
    policy.requireSignificance = record.requireSignificance;
  }
  return { ok: true, policy };
}

function scoreReport(
  suite: string,
  model: string,
  items: readonly KilnEvalItem[],
  predictions: Record<string, string>,
  runAt: string,
): EvalReport {
  const results: EvalResult[] = items.map((item) => {
    const label = predictions[item.id];
    if (label === undefined) {
      return { taskId: item.id, ok: false, reason: "missing_prediction", durationMs: 0 };
    }
    const ok = label === item.expected;
    return { taskId: item.id, ok, reason: ok ? "match" : "label_mismatch", durationMs: 0 };
  });
  const passed = results.filter((result) => result.ok).length;
  return {
    suite,
    model,
    runAt,
    total: results.length,
    passed,
    failed: results.length - passed,
    durationMs: 0,
    results,
  };
}

export interface RunKilnEvalInput {
  manifest: KilnDatasetManifest;
  storeDir: string;
  baselinePredictions: Record<string, string>;
  candidatePredictions: Record<string, string>;
  gate?: GatePolicy;
  model?: string;
  suite?: string;
  now?: Date;
}

export type RunKilnEvalResult =
  | { ok: true; report: KilnEvalReport; decision: GateDecision }
  | { ok: false; reason: string; errors?: string[] };

/** Score base and candidate on the sealed split, then run the paired gate. */
export function runKilnEval(input: RunKilnEvalInput): RunKilnEvalResult {
  const items = readSealedEvalItems(input.manifest, input.storeDir);
  if (!items.ok) return items;
  const gate = input.gate ?? DEFAULT_KILN_GATE_POLICY;
  const suite = input.suite ?? `kiln:${input.manifest.name}`;
  const model = input.model ?? "candidate";
  const runAt = (input.now ?? new Date()).toISOString();
  const baselineReport = scoreReport(suite, `${model}:baseline`, items.items, input.baselinePredictions, runAt);
  const candidateReport = scoreReport(suite, model, items.items, input.candidatePredictions, runAt);
  let decision: GateDecision;
  try {
    decision = evaluateGate({ baseline: baselineReport, candidate: candidateReport }, gate);
  } catch (error) {
    return { ok: false, reason: `eval_gate_error:${(error as Error).message}` };
  }
  const rate = (passed: number, total: number) => (total === 0 ? 0 : passed / total);
  const body: KilnEvalReportBody = {
    schemaVersion: KILN_EVAL_REPORT_SCHEMA_VERSION,
    suite,
    model,
    datasetDigest: items.evalDigest,
    evaluatedAt: runAt,
    gate,
    baseline: {
      passed: baselineReport.passed,
      total: baselineReport.total,
      passRate: rate(baselineReport.passed, baselineReport.total),
    },
    candidate: {
      passed: candidateReport.passed,
      total: candidateReport.total,
      passRate: rate(candidateReport.passed, candidateReport.total),
    },
    liftPp: decision.liftPp,
    ...(decision.pValue !== undefined ? { pValue: decision.pValue } : {}),
    pass: decision.pass,
    reasons: decision.reasons,
    regressions: decision.regressions,
    improvements: decision.improvements,
    baselineReport,
    candidateReport,
  };
  const report: KilnEvalReport = { ...body, reportDigest: kilnEvalReportDigest(body) };
  return { ok: true, report, decision };
}
