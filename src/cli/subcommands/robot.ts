/**
 * `dirgha robot` — replay a recorded episode and keep the model registry honest.
 *
 * Thin, checked wrapper: flag parsing, interpreter resolution, task/model bundle
 * resolution and the exit-code contract live here; every dataset and physics
 * operation lives in `plugins/robotics-physical-ai/lerobot_replay.py`, where
 * pyarrow, blake3 and MuJoCo are available. The task specs and the licence check
 * on model bundles live in `plugins/robotics-physical-ai/robot_task.py`, which
 * also owns the schema; this file mirrors only what it needs to refuse early and
 * to write a bundle. See `docs/robotics.md` for the trace definition.
 *
 * Exit codes: 0 trace and replay reproduce the recording · 1 trace mismatch or
 * replay drift · 2 usage or malformed dataset/spec · 3 no stored trace to compare
 * against (indeterminate) · 4 replay unavailable (interpreter, dependency,
 * MuJoCo or model missing — a named reason, never a silent skip).
 */

import { spawnSync } from "node:child_process";
import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stdout, stderr } from "node:process";
import { parseFlags } from "../flags.js";
import type { Subcommand, SubcommandCtx } from "./index.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url)).replace(/[\\/]+$/, "");

const DEFAULT_SCRIPT = resolve(
  REPO_ROOT,
  "plugins",
  "robotics-physical-ai",
  "lerobot_replay.py",
);

const REQUIRED_MODULES = ["mujoco", "blake3", "pyarrow", "numpy"];

const PROBE_TIMEOUT_MS = 60_000;
const REPLAY_TIMEOUT_MS = 300_000;

const REPLAY_FLAGS = new Set([
  "dataset",
  "episode",
  "robot",
  "mjcf-path",
  "model-path",
  "task",
  "tasks-dir",
  "python",
  "json",
  "help",
  "h",
]);

const MODEL_FLAGS = new Set([
  "from",
  "name",
  "licence",
  "source",
  "models-dir",
  "force",
  "json",
  "help",
  "h",
]);

const TASK_ID_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const LICENCE_FILE_NAMES = ["LICENSE", "LICENSE.txt", "LICENSE.md", "COPYING"];
const MODEL_FILE_NAMES = ["model.xml", "model.mjcf", "robot.xml"];
const MODEL_SCHEMA = "dirgha.robot_model/v1";

const HELP = [
  "Usage:",
  "  dirgha robot replay --dataset <path> [--episode <n>] [--robot <model>] [--json]",
  "  dirgha robot replay --task <id> [--model-path <dir>] [--json]",
  "  dirgha robot model import --from <dir> --name <name> [--licence <spdx>] [--source <url>]",
  "  dirgha robot model list [--json]",
  "  dirgha robot verify-receipt <receipt.json> [--public-key <path>] [--json]",
  "",
  "  --dataset    LeRobot v2.x dataset directory (meta/info.json + data/chunk-*)",
  "  --task       Named task from data/robots/tasks/<id>.json: dataset, episode,",
  "               model and the BLAKE3 trace the recording must reproduce",
  "  --tasks-dir  Directory of task specs (default <cwd>/data/robots/tasks)",
  "  --episode    Episode index to replay (task default, else 0)",
  "  --robot      MuJoCo builtin model id (default so101_6dof_arm)",
  "  --mjcf-path  Replay an MJCF file instead of a builtin model",
  "  --model-path Licensed model bundle under data/robots/models/<name>/",
  "  --python     Interpreter with mujoco, blake3, pyarrow and numpy (default:",
  "               $DIRGHA_ROBOT_PYTHON, then .venv/bin/python3, then python3)",
  "  --json       Machine-readable report",
  "",
  "Recomputes the episode's BLAKE3 trace over the recorded state/action stream,",
  "compares it with the trace stored in the dataset (and with the one a task",
  "pins), replays the recorded actions in MuJoCo through a PD position servo, and",
  "reports trace_match plus both hashes. Trace: frame = float32le(state || action),",
  "rolling digest.",
  "",
  "A model bundle must carry LICENSE and provenance.json; replaying a model whose",
  "licence or provenance is not on record is refused (model_licence_missing,",
  "model_provenance_missing), never replayed on unclear terms.",
  "",
  "Exit codes: 0 verified · 1 trace mismatch or replay drift · 2 usage/malformed",
  "dataset or spec · 3 no stored trace (indeterminate) · 4 replay unavailable",
  "(named reason: python_not_found, python_dependencies_missing,",
  "mujoco_unavailable, model_invalid, model_not_found, model_licence_missing,",
  "model_provenance_missing, model_provenance_invalid, sidecar_not_found).",
  "",
  "verify-receipt checks a signed dirgha.robot_episode/v1 receipt completely offline:",
  "it recomputes the canonical SHA-256 digest, re-runs every per-step verdict against",
  "the embedded policy contract, and verifies the Ed25519 signature with the embedded",
  "key (or, with --public-key, pins a trusted public key file). A key path inside the",
  "workspace or repo is refused as trusted_key_inside_workspace. Exit codes: 0 verified",
  "· 1 verification failed (named reason) · 2 usage or malformed receipt.",
].join("\n");

interface ReplayPayload {
  ok?: boolean;
  reason?: string;
  detail?: string;
  trace_match?: boolean | null;
  episode?: number;
  frames?: number;
  fps?: number;
  dataset?: string;
  task?: { id?: string; trace_matches_expected?: boolean } | null;
  trace?: {
    algorithm?: string;
    recorded_hash?: string;
    stored_hash?: string;
    stored_source?: string | null;
    first_mismatch_frame?: number | null;
  };
  replay?: {
    engine?: string;
    version?: string;
    model?: string;
    frames_replayed?: number;
    max_abs_state_error?: number;
    state_match?: boolean;
    deterministic?: boolean;
  };
}

function interpreterCandidates(explicit?: string): string[] {
  const candidates: string[] = [];
  const add = (value: string | undefined): void => {
    if (value && value.length > 0 && !candidates.includes(value)) candidates.push(value);
  };
  add(explicit);
  add(process.env.DIRGHA_ROBOT_PYTHON);
  const venvBin = process.platform === "win32" ? "Scripts" : "bin";
  for (const name of process.platform === "win32" ? ["python.exe", "python3.exe"] : ["python3", "python"]) {
    add(resolve(REPO_ROOT, ".venv", venvBin, name));
  }
  add(process.platform === "win32" ? "python" : "python3");
  add("python");
  return candidates;
}

function canRun(interpreter: string): boolean {
  const probe = spawnSync(interpreter, ["-c", "import sys"], {
    encoding: "utf8",
    timeout: PROBE_TIMEOUT_MS,
  });
  return probe.status === 0;
}

function hasReplayDependencies(interpreter: string): boolean {
  const modules = REQUIRED_MODULES.map((name) => `"${name}"`).join(", ");
  const script =
    "import importlib.util as u, sys; " +
    `sys.exit(0 if all(u.find_spec(m) is not None for m in (${modules},)) else 1)`;
  const probe = spawnSync(interpreter, ["-c", script], {
    encoding: "utf8",
    timeout: PROBE_TIMEOUT_MS,
  });
  return probe.status === 0;
}

interface InterpreterLookup {
  python?: string;
  reason?: string;
  detail?: string;
}

function pickInterpreter(explicit?: string): InterpreterLookup {
  if (explicit) {
    // An explicitly named interpreter is honoured or reported, never silently
    // swapped for another one the caller did not ask for.
    if (!canRun(explicit)) {
      return { reason: "python_not_found", detail: `--python ${explicit} did not run` };
    }
    if (!hasReplayDependencies(explicit)) {
      return {
        reason: "python_dependencies_missing",
        detail: `--python ${explicit} lacks ${REQUIRED_MODULES.join(", ")}: pip install mujoco blake3 pyarrow numpy`,
      };
    }
    return { python: explicit };
  }
  let ranSomething = false;
  for (const candidate of interpreterCandidates(explicit)) {
    if (!canRun(candidate)) continue;
    ranSomething = true;
    if (hasReplayDependencies(candidate)) return { python: candidate };
  }
  if (!ranSomething) {
    return {
      reason: "python_not_found",
      detail: `no Python interpreter ran; install Python 3.10+ or pass --python (${REQUIRED_MODULES.join(", ")} required)`,
    };
  }
  return {
    reason: "python_dependencies_missing",
    detail: `no interpreter has ${REQUIRED_MODULES.join(", ")}: pip install mujoco blake3 pyarrow numpy`,
  };
}

function emit(payload: Record<string, unknown>, json: boolean): void {
  if (json) {
    stdout.write(JSON.stringify(payload, null, 2) + "\n");
    return;
  }
  if (payload.ok === false) {
    stdout.write(`robot: ${String(payload.reason ?? "failed")}\n`);
    if (typeof payload.detail === "string" && payload.detail.length > 0) {
      stdout.write(`  ${payload.detail}\n`);
    }
    return;
  }
  stdout.write(renderSummary(payload as ReplayPayload));
}

function shortHash(value: string | undefined): string {
  if (!value) return "-";
  return value.length > 16 ? `${value.slice(0, 16)}…` : value;
}

function renderSummary(payload: ReplayPayload): string {
  const trace = payload.trace ?? {};
  const replay = payload.replay ?? {};
  const lines = [
    `episode ${payload.episode ?? 0} · ${payload.frames ?? 0} frames · ${payload.fps ?? 0} fps`,
    `recorded  ${trace.recorded_hash ?? "-"}`,
    `stored    ${trace.stored_hash ?? "-"} (${trace.stored_source ?? "none"})`,
    `trace_match  ${String(payload.trace_match)}`,
  ];
  if (payload.task?.id) {
    lines.push(`task  ${payload.task.id} · trace matches expected ${String(payload.task.trace_matches_expected)}`);
  }
  if (trace.first_mismatch_frame !== null && trace.first_mismatch_frame !== undefined) {
    lines.push(`first_mismatch_frame  ${trace.first_mismatch_frame}`);
  }
  lines.push(
    `replay  ${replay.engine ?? "mujoco"} ${replay.version ?? "?"} · ${replay.model ?? "?"} · ` +
      `${replay.frames_replayed ?? 0} frames · max state error ${replay.max_abs_state_error ?? "?"} rad · ` +
      `state_match ${String(replay.state_match)} · deterministic ${String(replay.deterministic)}`,
  );
  if (payload.trace_match === true) {
    lines.push(`trace ${shortHash(trace.recorded_hash)} verified`);
  }
  return lines.join("\n") + "\n";
}

const EPISODE_SCHEMA = "dirgha.robot_episode/v1";
const EPISODE_MATERIAL_MAGIC = "DIRGHA-ROBOT-EPISODE-V1\0";
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const VERIFY_FLAGS = new Set(["public-key", "json", "help", "h"]);

interface EpisodeStep {
  index: number;
  action: number[];
  verdict: string;
  reason?: string | null;
}

interface EpisodeSummary {
  steps: number;
  allowed: number;
  held: number;
  refused: number;
}

interface EpisodeReceipt {
  schema: string;
  episode_id: string;
  policy_id: string;
  policy_sha256: string;
  contract_sha256: string;
  dof: number;
  action_kind: string;
  action_min: number;
  action_max: number;
  chunk_horizon: number;
  control_hz: number;
  steps: EpisodeStep[];
  summary: EpisodeSummary;
  receipt_sha256: string;
  ed25519_pubkey_hex: string;
  ed25519_sig_hex: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isHex64 = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

const validEpisodeId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);

function pushField(parts: Buffer[], value: Buffer | string): void {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32LE(bytes.length, 0);
  parts.push(length, bytes);
}

function pushF64(parts: Buffer[], value: number): void {
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleLE(value, 0);
  pushField(parts, bytes);
}

/** Must stay byte-identical to `RobotEpisodeReceipt::signing_material` in native-host. */
function episodeSigningMaterial(receipt: EpisodeReceipt): Buffer {
  const parts: Buffer[] = [Buffer.from(EPISODE_MATERIAL_MAGIC, "utf8")];
  pushField(parts, receipt.schema);
  pushField(parts, receipt.episode_id);
  pushField(parts, receipt.policy_id);
  pushField(parts, receipt.policy_sha256);
  pushField(parts, receipt.contract_sha256);
  pushField(parts, String(receipt.dof));
  pushField(parts, receipt.action_kind);
  pushF64(parts, receipt.action_min);
  pushF64(parts, receipt.action_max);
  pushField(parts, String(receipt.chunk_horizon));
  pushF64(parts, receipt.control_hz);
  pushField(parts, String(receipt.steps.length));
  for (const step of receipt.steps) {
    pushField(parts, String(step.index));
    pushField(parts, step.verdict);
    pushField(parts, step.reason ?? "");
    pushField(parts, String(step.action.length));
    for (const value of step.action) pushF64(parts, value);
  }
  return Buffer.concat(parts);
}

function evaluateEpisodeAction(
  dof: number,
  min: number,
  max: number,
  action: number[],
): { verdict: string; reason: string | null } {
  if (action.length !== dof) return { verdict: "refuse", reason: "action_dof_mismatch" };
  if (action.some((value) => !Number.isFinite(value))) return { verdict: "refuse", reason: "action_non_finite" };
  if (action.some((value) => value < min || value > max)) return { verdict: "refuse", reason: "action_out_of_range" };
  if (action.every((value) => value === 0)) return { verdict: "hold", reason: "zero_action" };
  return { verdict: "allow", reason: null };
}

function verifyEd25519(pubkey: Buffer, message: Buffer, signature: Buffer): boolean {
  try {
    const key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, pubkey]),
      format: "der",
      type: "spki",
    });
    return verifySignature(null, message, key, signature);
  } catch {
    return false;
  }
}

interface ReceiptVerification {
  ok: boolean;
  reason?: string;
  detail?: string;
  receipt?: EpisodeReceipt;
}

function verifyEpisodeReceipt(value: unknown): ReceiptVerification {
  if (!isRecord(value)) return { ok: false, reason: "receipt_malformed", detail: "receipt must be a JSON object" };
  if (value.schema !== EPISODE_SCHEMA) {
    return { ok: false, reason: "schema_unsupported", detail: `expected schema ${EPISODE_SCHEMA}` };
  }
  const malformed =
    !validEpisodeId(value.episode_id) ||
    typeof value.policy_id !== "string" ||
    value.policy_id.length === 0 ||
    !isHex64(value.policy_sha256) ||
    !isHex64(value.contract_sha256) ||
    !Number.isInteger(value.dof) ||
    (value.dof as number) < 1 ||
    (value.dof as number) > 32 ||
    typeof value.action_kind !== "string" ||
    value.action_kind.length === 0 ||
    !isFiniteNumber(value.action_min) ||
    !isFiniteNumber(value.action_max) ||
    value.action_min > value.action_max ||
    !Number.isInteger(value.chunk_horizon) ||
    (value.chunk_horizon as number) < 1 ||
    (value.chunk_horizon as number) > 128 ||
    !isFiniteNumber(value.control_hz) ||
    value.control_hz <= 0 ||
    value.control_hz > 1000 ||
    !Array.isArray(value.steps) ||
    value.steps.length === 0 ||
    value.steps.length > 10_000 ||
    !isRecord(value.summary) ||
    typeof value.receipt_sha256 !== "string" ||
    typeof value.ed25519_pubkey_hex !== "string" ||
    typeof value.ed25519_sig_hex !== "string";
  if (malformed) return { ok: false, reason: "receipt_malformed", detail: "receipt fields are invalid" };
  const receipt = value as unknown as EpisodeReceipt;
  let allowed = 0;
  let held = 0;
  let refused = 0;
  for (let position = 0; position < receipt.steps.length; position += 1) {
    const step: unknown = receipt.steps[position];
    if (
      !isRecord(step) ||
      step.index !== position ||
      !Array.isArray(step.action) ||
      !step.action.every(isFiniteNumber) ||
      typeof step.verdict !== "string" ||
      (step.reason !== undefined && step.reason !== null && typeof step.reason !== "string")
    ) {
      return { ok: false, reason: "step_verdict_invalid", detail: `step ${position} is malformed` };
    }
    const recordedReason = typeof step.reason === "string" ? step.reason : null;
    const expected = evaluateEpisodeAction(receipt.dof, receipt.action_min, receipt.action_max, step.action);
    if (step.verdict !== expected.verdict || recordedReason !== expected.reason) {
      return {
        ok: false,
        reason: "step_verdict_invalid",
        detail: `step ${position} verdict does not match the policy contract gate`,
      };
    }
    if (expected.verdict === "allow") allowed += 1;
    else if (expected.verdict === "hold") held += 1;
    else refused += 1;
  }
  if (
    receipt.summary.steps !== receipt.steps.length ||
    receipt.summary.allowed !== allowed ||
    receipt.summary.held !== held ||
    receipt.summary.refused !== refused
  ) {
    return { ok: false, reason: "summary_mismatch", detail: "summary does not match the step verdicts" };
  }
  const digest = createHash("sha256").update(episodeSigningMaterial(receipt)).digest("hex");
  if (digest !== receipt.receipt_sha256) {
    return { ok: false, reason: "digest_mismatch", detail: "receipt digest does not match the canonical signing material" };
  }
  if (!/^[0-9a-f]{64}$/.test(receipt.ed25519_pubkey_hex)) {
    return { ok: false, reason: "pubkey_invalid", detail: "embedded Ed25519 public key must be 32 bytes of hex" };
  }
  if (!/^[0-9a-f]{128}$/.test(receipt.ed25519_sig_hex)) {
    return { ok: false, reason: "signature_invalid", detail: "embedded Ed25519 signature must be 64 bytes of hex" };
  }
  const verified = verifyEd25519(
    Buffer.from(receipt.ed25519_pubkey_hex, "hex"),
    Buffer.from(receipt.receipt_sha256, "utf8"),
    Buffer.from(receipt.ed25519_sig_hex, "hex"),
  );
  if (!verified) {
    return { ok: false, reason: "signature_invalid", detail: "Ed25519 signature does not verify against the embedded key" };
  }
  return { ok: true, receipt };
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function loadTrustedReceiptKey(keyArg: string, cwd: string): { keyHex?: string; reason?: string; detail?: string } {
  let canonical: string;
  try {
    canonical = realpathSync(resolve(cwd, keyArg));
  } catch {
    return { reason: "trusted_key_unreadable", detail: `cannot read trusted key ${keyArg}` };
  }
  const roots: string[] = [];
  try {
    roots.push(realpathSync(cwd));
  } catch {
    roots.push(resolve(cwd));
  }
  try {
    roots.push(realpathSync(REPO_ROOT));
  } catch {
    roots.push(REPO_ROOT);
  }
  for (const root of roots) {
    if (isInside(root, canonical)) {
      return {
        reason: "trusted_key_inside_workspace",
        detail: `trusted key ${keyArg} resolves inside the workspace ${root}; put the public key outside the repo`,
      };
    }
  }
  let keyHex: string;
  try {
    keyHex = readFileSync(canonical, "utf8").trim().toLowerCase();
  } catch {
    return { reason: "trusted_key_unreadable", detail: `cannot read trusted key ${keyArg}` };
  }
  if (!/^[0-9a-f]{64}$/.test(keyHex)) {
    return { reason: "trusted_key_invalid", detail: "trusted public key must be 32 bytes of hex" };
  }
  return { keyHex };
}

function runRobotVerifyReceipt(
  args: string[],
  flags: Record<string, string | boolean>,
  ctx: SubcommandCtx,
): number {
  for (const key of Object.keys(flags)) {
    if (!VERIFY_FLAGS.has(key)) {
      stderr.write(`dirgha robot verify-receipt: unknown flag --${key}\n`);
      return 2;
    }
  }
  const json = flags.json === true;
  const receiptArg = args[0];
  if (receiptArg === undefined) {
    stderr.write("dirgha robot verify-receipt: <receipt.json> is required\n");
    return 2;
  }
  if (args.length > 1) {
    stderr.write(`dirgha robot verify-receipt: unexpected argument "${args[1]}"\n`);
    return 2;
  }
  const fail = (reason: string, detail: string, code: number): number => {
    if (json) {
      stdout.write(JSON.stringify({ ok: false, verb: "robot verify-receipt", reason, detail }, null, 2) + "\n");
    } else {
      stdout.write(`robot verify-receipt: ${reason}\n  ${detail}\n`);
    }
    return code;
  };
  let raw: Buffer;
  try {
    raw = readFileSync(resolve(ctx.cwd, receiptArg));
  } catch {
    return fail("receipt_unreadable", `cannot read receipt ${receiptArg}`, 2);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    return fail("receipt_malformed", "receipt is not valid JSON", 2);
  }
  const verification = verifyEpisodeReceipt(parsed);
  if (!verification.ok || !verification.receipt) {
    return fail(verification.reason ?? "receipt_malformed", verification.detail ?? "receipt did not verify", 1);
  }
  const receipt = verification.receipt;
  let trustedKey: string | undefined;
  if (typeof flags["public-key"] === "string") {
    const loaded = loadTrustedReceiptKey(flags["public-key"], ctx.cwd);
    if (!loaded.keyHex) {
      return fail(loaded.reason ?? "trusted_key_invalid", loaded.detail ?? "trusted key rejected", 1);
    }
    if (loaded.keyHex !== receipt.ed25519_pubkey_hex) {
      return fail("trusted_key_mismatch", "embedded Ed25519 key does not match the trusted public key", 1);
    }
    trustedKey = loaded.keyHex;
  }
  if (json) {
    stdout.write(
      JSON.stringify(
        {
          ok: true,
          verb: "robot verify-receipt",
          schema: receipt.schema,
          episode_id: receipt.episode_id,
          policy_id: receipt.policy_id,
          receipt_sha256: receipt.receipt_sha256,
          summary: receipt.summary,
          trusted_key: trustedKey !== undefined,
        },
        null,
        2,
      ) + "\n",
    );
    return 0;
  }
  stdout.write(
    [
      `receipt ${receipt.episode_id} verified · ${receipt.schema}`,
      `policy ${receipt.policy_id} · ${receipt.summary.steps} steps (allow ${receipt.summary.allowed} · hold ${receipt.summary.held} · refuse ${receipt.summary.refused})`,
      `sha256 ${receipt.receipt_sha256}`,
      trustedKey !== undefined ? "trusted key matched" : "embedded key (use --public-key to pin a trusted key)",
    ].join("\n") + "\n",
  );
  return 0;
}

function usageError(message: string): number {
  stderr.write(`${message}\n`);
  return 2;
}

function runReplay(argv: string[], ctx: SubcommandCtx): number {
  const { flags, positionals } = parseFlags(argv);
  if (flags.help === true || flags.h === true || argv[0] === "help") {
    stdout.write(HELP + "\n");
    return 0;
  }
  if (positionals.length > 0) {
    return usageError(`dirgha robot replay: unexpected argument "${positionals[0]}" — pass --dataset <path> or --task <id>`);
  }
  for (const key of Object.keys(flags)) {
    if (!REPLAY_FLAGS.has(key)) return usageError(`dirgha robot replay: unknown flag --${key}\n\n${HELP}`);
  }

  const json = flags.json === true;
  const datasetFlag = typeof flags.dataset === "string" ? flags.dataset : undefined;
  const taskFlag = typeof flags.task === "string" ? flags.task : undefined;
  if (!datasetFlag && !taskFlag) {
    return usageError("dirgha robot replay: --dataset <path> or --task <id> is required");
  }
  if (datasetFlag && taskFlag) {
    return usageError("dirgha robot replay: --dataset and --task are mutually exclusive");
  }
  if (taskFlag && !TASK_ID_PATTERN.test(taskFlag)) {
    return usageError(`dirgha robot replay: --task ${taskFlag} must match ${TASK_ID_PATTERN.source}`);
  }

  let episode: number | undefined;
  const episodeFlag = flags.episode;
  if (episodeFlag !== undefined) {
    if (typeof episodeFlag !== "string" || !/^\d+$/.test(episodeFlag)) {
      return usageError(`dirgha robot replay: --episode must be a non-negative integer`);
    }
    episode = Number.parseInt(episodeFlag, 10);
  }

  const robot = typeof flags.robot === "string" ? flags.robot : undefined;
  const mjcfPath = typeof flags["mjcf-path"] === "string" ? flags["mjcf-path"] : undefined;
  const modelPath = typeof flags["model-path"] === "string" ? flags["model-path"] : undefined;
  if (mjcfPath && modelPath) {
    return usageError("dirgha robot replay: --mjcf-path and --model-path are mutually exclusive");
  }

  const script = process.env.DIRGHA_ROBOT_REPLAY_SCRIPT ?? DEFAULT_SCRIPT;
  if (!existsSync(script)) {
    emit(
      {
        ok: false,
        verb: "robot replay",
        reason: "sidecar_not_found",
        detail: `replay module not found: ${script}`,
        dataset: datasetFlag ?? taskFlag,
        episode: episode ?? 0,
        trace_match: null,
      },
      json,
    );
    return 4;
  }

  const lookup = pickInterpreter(typeof flags.python === "string" ? flags.python : undefined);
  if (!lookup.python) {
    emit(
      {
        ok: false,
        verb: "robot replay",
        reason: lookup.reason,
        detail: lookup.detail,
        dataset: datasetFlag ?? taskFlag,
        episode: episode ?? 0,
        trace_match: null,
      },
      json,
    );
    return 4;
  }

  const args = [script];
  if (datasetFlag) args.push("--dataset", resolve(ctx.cwd, datasetFlag));
  if (taskFlag) {
    args.push("--task", taskFlag);
    const tasksDir = typeof flags["tasks-dir"] === "string" ? flags["tasks-dir"] : "data/robots/tasks";
    args.push("--tasks-dir", resolve(ctx.cwd, tasksDir), "--repo-root", REPO_ROOT);
  }
  if (episode !== undefined) args.push("--episode", String(episode));
  if (robot) args.push("--robot", robot);
  if (mjcfPath) args.push("--mjcf-path", resolve(ctx.cwd, mjcfPath));
  if (modelPath) args.push("--model-path", resolve(ctx.cwd, modelPath));
  args.push("--json");

  const result = spawnSync(lookup.python, args, {
    encoding: "utf8",
    cwd: ctx.cwd,
    timeout: REPLAY_TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024,
  });

  const status = typeof result.status === "number" ? result.status : 1;
  const text = (result.stdout ?? "").trim();
  let payload: Record<string, unknown> | undefined;
  if (text.length > 0) {
    try {
      payload = JSON.parse(text) as Record<string, unknown>;
    } catch {
      payload = undefined;
    }
  }
  if (!payload) {
    const detail =
      result.error?.message ??
      (text.length > 0 ? `replay module wrote unparseable output: ${text.slice(0, 400)}` : "replay module wrote no output");
    const tail = (result.stderr ?? "").trim();
    emit(
      {
        ok: false,
        verb: "robot replay",
        reason: "sidecar_error",
        detail: tail.length > 0 ? `${detail}\n${tail.slice(-800)}` : detail,
        dataset: datasetFlag ?? taskFlag,
        episode: episode ?? 0,
        trace_match: null,
      },
      json,
    );
    return 1;
  }

  emit(payload, json);
  return status === 0 || status === 1 || status === 2 || status === 3 || status === 4 ? status : 1;
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function readLicence(dir: string): string | undefined {
  for (const name of LICENCE_FILE_NAMES) {
    const candidate = join(dir, name);
    if (existsSync(candidate) && statSync(candidate).size > 0) return candidate;
  }
  return undefined;
}

function findModelFile(dir: string): string | undefined {
  const candidates = readdirSync(dir)
    .filter((name) => /\.(xml|mjcf)$/i.test(name))
    .map((name) => join(dir, name))
    .filter((path) => statSync(path).isFile());
  if (candidates.length !== 1) return undefined;
  return statSync(candidates[0]).size > 0 ? candidates[0] : undefined;
}

interface ImportedProvenance {
  licence: string;
  source: string;
}

function provenanceFromFile(path: string): ImportedProvenance | { reason: string; detail: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return { reason: "model_provenance_invalid", detail: `${path}: ${(error as Error).message}` };
  }
  if (typeof parsed !== "object" || parsed === null) {
    return { reason: "model_provenance_invalid", detail: `${path}: expected a JSON object` };
  }
  const record = parsed as Record<string, unknown>;
  const licence = record.licence ?? record.license;
  if (typeof licence !== "string" || licence.trim().length === 0) {
    return { reason: "model_provenance_invalid", detail: `${path}: licence must be an SPDX identifier` };
  }
  if (typeof record.source !== "string" || record.source.trim().length === 0) {
    return { reason: "model_provenance_invalid", detail: `${path}: source must say where the model came from` };
  }
  return { licence: licence.trim(), source: record.source.trim() };
}

function runModelImport(argv: string[], ctx: SubcommandCtx): number {
  const { flags, positionals } = parseFlags(argv);
  if (flags.help === true || flags.h === true || argv[0] === "help") {
    stdout.write(HELP + "\n");
    return 0;
  }
  if (positionals.length > 0) {
    return usageError(`dirgha robot model import: unexpected argument "${positionals[0]}"`);
  }
  for (const key of Object.keys(flags)) {
    if (!MODEL_FLAGS.has(key)) return usageError(`dirgha robot model import: unknown flag --${key}\n\n${HELP}`);
  }

  const json = flags.json === true;
  const name = typeof flags.name === "string" ? flags.name : undefined;
  const fromFlag = typeof flags.from === "string" ? flags.from : undefined;
  const fail = (reason: string, detail: string): number => {
    emit({ ok: false, verb: "robot model import", reason, detail, name: name ?? null }, json);
    return 2;
  };
  if (!name) return usageError("dirgha robot model import: --name <name> is required");
  if (!TASK_ID_PATTERN.test(name)) return usageError(`dirgha robot model import: --name ${name} must match ${TASK_ID_PATTERN.source}`);
  if (!fromFlag) return usageError("dirgha robot model import: --from <dir> is required");

  const source = resolve(ctx.cwd, fromFlag);
  if (!existsSync(source) || !statSync(source).isDirectory()) {
    return fail("model_not_found", `model source directory not found: ${source}`);
  }

  const licenceFile = readLicence(source);
  if (!licenceFile) {
    return fail(
      "model_licence_missing",
      `${source} has no non-empty ${LICENCE_FILE_NAMES.join("/")}; a model is not imported without its licence text`,
    );
  }

  const provenanceFile = join(source, "provenance.json");
  const explicitLicence = typeof flags.licence === "string" ? flags.licence : undefined;
  const explicitSource = typeof flags.source === "string" ? flags.source : undefined;
  let licence = explicitLicence;
  let provenanceSource = explicitSource;
  if (existsSync(provenanceFile)) {
    const read = provenanceFromFile(provenanceFile);
    if ("reason" in read) return fail(read.reason, read.detail);
    licence = licence ?? read.licence;
    provenanceSource = provenanceSource ?? read.source;
  }
  if (!licence || !provenanceSource) {
    return fail(
      "model_provenance_missing",
      `${source} has no provenance.json and no --licence/--source: record the licence id and where the model came from`,
    );
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9.+-]{0,63}$/.test(licence)) {
    return usageError(`dirgha robot model import: --licence ${licence} must be an SPDX identifier`);
  }

  const modelFile = findModelFile(source);
  if (!modelFile) {
    return fail(
      "model_bundle_incomplete",
      `${source} holds no single MuJoCo model (${MODEL_FILE_NAMES.join(", ")} or one *.xml/*.mjcf)`,
    );
  }

  const modelsDir = resolve(
    ctx.cwd,
    typeof flags["models-dir"] === "string" ? flags["models-dir"] : join("data", "robots", "models"),
  );
  const target = join(modelsDir, name);
  if (existsSync(target) && flags.force !== true) {
    return fail("model_exists", `${target} already exists; pass --force to replace it`);
  }

  mkdirSync(target, { recursive: true });
  const modelTarget = join(target, basename(modelFile));
  copyFileSync(modelFile, modelTarget);
  const licenceTarget = join(target, basename(licenceFile));
  copyFileSync(licenceFile, licenceTarget);

  const importedAt = new Date().toISOString().slice(0, 10);
  const files = [modelTarget, licenceTarget].map((path) => ({
    path: basename(path),
    bytes: statSync(path).size,
    sha256: sha256File(path),
  }));
  const provenance = {
    schema: MODEL_SCHEMA,
    name,
    licence,
    source: provenanceSource,
    imported_at: importedAt,
    files: files.map((file) => ({ path: file.path, sha256: file.sha256 })),
  };
  writeFileSync(join(target, "provenance.json"), JSON.stringify(provenance, null, 2) + "\n", "utf8");

  const summary = {
    ok: true,
    verb: "robot model import",
    name,
    path: target,
    licence,
    source: provenanceSource,
    imported_at: importedAt,
    model: basename(modelFile),
    files,
  };
  if (json) {
    stdout.write(JSON.stringify(summary, null, 2) + "\n");
  } else {
    stdout.write(`imported ${name} · ${licence} · ${basename(modelFile)}\n  ${target}\n`);
  }
  return 0;
}

function runModelList(argv: string[], ctx: SubcommandCtx): number {
  const { flags, positionals } = parseFlags(argv);
  if (flags.help === true || flags.h === true || argv[0] === "help") {
    stdout.write(HELP + "\n");
    return 0;
  }
  if (positionals.length > 0) {
    return usageError(`dirgha robot model list: unexpected argument "${positionals[0]}"`);
  }
  for (const key of Object.keys(flags)) {
    if (!MODEL_FLAGS.has(key)) return usageError(`dirgha robot model list: unknown flag --${key}\n\n${HELP}`);
  }
  const modelsDir = resolve(
    ctx.cwd,
    typeof flags["models-dir"] === "string" ? flags["models-dir"] : join("data", "robots", "models"),
  );
  const entries = existsSync(modelsDir)
    ? readdirSync(modelsDir)
        .map((name) => join(modelsDir, name))
        .filter((path) => statSync(path).isDirectory())
        .map((path) => {
          const name = basename(path);
          const provenanceFile = join(path, "provenance.json");
          const hasLicence = readLicence(path) !== undefined;
          if (!existsSync(provenanceFile)) {
            return { name, licence: null, source: null, problem: "model_provenance_missing" };
          }
          const read = provenanceFromFile(provenanceFile);
          if ("reason" in read) return { name, licence: null, source: null, problem: read.reason };
          if (!hasLicence) return { name, licence: read.licence, source: read.source, problem: "model_licence_missing" };
          return { name, licence: read.licence, source: read.source, problem: null };
        })
        .sort((left, right) => left.name.localeCompare(right.name))
    : [];

  if (flags.json === true) {
    stdout.write(JSON.stringify({ ok: true, verb: "robot model list", models: entries }, null, 2) + "\n");
    return 0;
  }
  if (entries.length === 0) {
    stdout.write(`no model bundles in ${modelsDir}\n`);
    return 0;
  }
  stdout.write(
    entries
      .map((entry) => `${entry.name}  ${entry.licence ?? "-"}  ${entry.problem ?? "ok"}`)
      .join("\n") + "\n",
  );
  return 0;
}

/** The argv that follows the first `count` positional words, flags intact. */
function withoutPositionals(argv: string[], count: number): string[] {
  const { positionals } = parseFlags(argv);
  const remaining: string[] = [];
  let taken = 0;
  for (const token of argv) {
    if (taken < count && token === positionals[taken]) {
      taken += 1;
      continue;
    }
    remaining.push(token);
  }
  return remaining;
}

export function runRobot(argv: string[], ctx: SubcommandCtx): number {
  const { flags, positionals } = parseFlags(argv);
  if (flags.help === true || flags.h === true || argv[0] === "help") {
    stdout.write(HELP + "\n");
    return 0;
  }
  const sub = positionals[0];
  if (sub === undefined) {
    stderr.write(`dirgha robot: missing command\n\n${HELP}\n`);
    return 2;
  }
  if (sub === "replay") return runReplay(withoutPositionals(argv, 1), ctx);
  if (sub === "verify-receipt") {
    return runRobotVerifyReceipt(positionals.slice(1), flags, ctx);
  }
  if (sub === "model") {
    const action = positionals[1];
    if (action === "import") return runModelImport(withoutPositionals(argv, 2), ctx);
    if (action === "list") return runModelList(withoutPositionals(argv, 2), ctx);
    if (action === undefined) {
      stderr.write(`dirgha robot model: missing command (import, list)\n\n${HELP}\n`);
      return 2;
    }
    stderr.write(`dirgha robot model: unknown command "${action}" (import, list)\n\n${HELP}\n`);
    return 2;
  }
  stderr.write(`dirgha robot: unknown command "${sub}" (replay, model, verify-receipt)\n\n${HELP}\n`);
  return 2;
}

export const robotSubcommand: Subcommand = {
  name: "robot",
  description: "Replay a recorded robot episode, manage the licence-checked model registry, or verify a signed dirgha.robot_episode/v1 receipt offline",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    return runRobot(argv, ctx);
  },
};
