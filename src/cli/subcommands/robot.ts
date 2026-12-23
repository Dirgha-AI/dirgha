/**
 * `dirgha robot replay` — recompute a LeRobot v2.x episode's BLAKE3 trace and
 * replay the episode in MuJoCo.
 *
 * Thin, checked wrapper: flag parsing, interpreter resolution and the exit-code
 * contract live here; every dataset and physics operation lives in
 * `plugins/robotics-physical-ai/lerobot_replay.py`, where pyarrow, blake3 and
 * MuJoCo are available. See `docs/robotics.md` for the trace definition.
 *
 * Exit codes: 0 trace and replay reproduce the recording · 1 trace mismatch or
 * replay drift · 2 usage or malformed dataset · 3 no stored trace to compare
 * against (indeterminate) · 4 replay unavailable (interpreter, dependency,
 * MuJoCo or model missing — a named reason, never a silent skip).
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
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

const KNOWN_FLAGS = new Set([
  "dataset",
  "episode",
  "robot",
  "mjcf-path",
  "python",
  "json",
  "help",
  "h",
]);

const HELP = [
  "Usage:",
  "  dirgha robot replay --dataset <path> [--episode <n>] [--robot <model>] [--json]",
  "",
  "  --dataset   LeRobot v2.x dataset directory (meta/info.json + data/chunk-*)",
  "  --episode   Episode index to replay (default 0)",
  "  --robot     MuJoCo builtin model id (default so101_6dof_arm)",
  "  --mjcf-path Replay an MJCF file instead of a builtin model",
  "  --python    Interpreter with mujoco, blake3, pyarrow and numpy (default:",
  "              $DIRGHA_ROBOT_PYTHON, then .venv/bin/python3, then python3)",
  "  --json      Machine-readable report (the default when --json is absent is a",
  "              short human summary; both carry the same fields)",
  "",
  "Recomputes the episode's BLAKE3 trace over the recorded state/action stream,",
  "compares it with the trace stored in the dataset, replays the recorded actions",
  "in MuJoCo through a PD position servo, and reports trace_match plus both",
  "hashes. Trace: frame = float32le(observation.state || action), rolling digest.",
  "",
  "Exit codes: 0 verified · 1 trace mismatch or replay drift · 2 usage/malformed",
  "dataset · 3 no stored trace (indeterminate) · 4 replay unavailable (named",
  "reason: python_not_found, python_dependencies_missing, mujoco_unavailable,",
  "model_invalid, sidecar_not_found).",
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
    stdout.write(`robot replay: ${String(payload.reason ?? "failed")}\n`);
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

export function runRobot(argv: string[], ctx: SubcommandCtx): number {
  const { flags, positionals } = parseFlags(argv);
  if (flags.help === true || flags.h === true) {
    stdout.write(HELP + "\n");
    return 0;
  }
  const sub = positionals[0];
  if (sub === undefined) {
    stderr.write(`dirgha robot: missing command\n\n${HELP}\n`);
    return 2;
  }
  if (sub !== "replay") {
    stderr.write(`dirgha robot: unknown command "${sub}" (only "replay" exists)\n\n${HELP}\n`);
    return 2;
  }
  if (positionals.length > 1) {
    stderr.write(`dirgha robot replay: unexpected argument "${positionals[1]}" — pass --dataset <path>\n`);
    return 2;
  }
  for (const key of Object.keys(flags)) {
    if (!KNOWN_FLAGS.has(key)) {
      stderr.write(`dirgha robot replay: unknown flag --${key}\n\n${HELP}\n`);
      return 2;
    }
  }

  const json = flags.json === true;
  const datasetFlag = flags.dataset;
  if (typeof datasetFlag !== "string" || datasetFlag.length === 0) {
    stderr.write("dirgha robot replay: --dataset <path> is required\n");
    return 2;
  }

  let episode = 0;
  const episodeFlag = flags.episode;
  if (episodeFlag !== undefined) {
    if (typeof episodeFlag !== "string" || !/^\d+$/.test(episodeFlag)) {
      stderr.write(`dirgha robot replay: --episode must be a non-negative integer\n`);
      return 2;
    }
    episode = Number.parseInt(episodeFlag, 10);
  }

  const robot = typeof flags.robot === "string" ? flags.robot : undefined;
  const mjcfPath = typeof flags["mjcf-path"] === "string" ? flags["mjcf-path"] : undefined;
  const script = process.env.DIRGHA_ROBOT_REPLAY_SCRIPT ?? DEFAULT_SCRIPT;
  if (!existsSync(script)) {
    emit(
      {
        ok: false,
        verb: "robot replay",
        reason: "sidecar_not_found",
        detail: `replay module not found: ${script}`,
        dataset: datasetFlag,
        episode,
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
        dataset: datasetFlag,
        episode,
        trace_match: null,
      },
      json,
    );
    return 4;
  }

  const args = [script, "--dataset", resolve(ctx.cwd, datasetFlag), "--episode", String(episode)];
  if (robot) args.push("--robot", robot);
  if (mjcfPath) args.push("--mjcf-path", resolve(ctx.cwd, mjcfPath));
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
        dataset: datasetFlag,
        episode,
        trace_match: null,
      },
      json,
    );
    return 1;
  }

  emit(payload, json);
  return status === 0 || status === 1 || status === 2 || status === 3 || status === 4 ? status : 1;
}

export const robotSubcommand: Subcommand = {
  name: "robot",
  description: "Replay a recorded robot episode: recompute its BLAKE3 trace and re-run it in MuJoCo",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    return runRobot(argv, ctx);
  },
};
