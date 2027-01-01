/**
 * fleet/cli-command.ts — Fleet dispatch for v2's slash + CLI flow.
 *
 * Exports three entry points so the host can plug in whichever fits:
 *
 *   1. fleetCommand(argv, env) — call from main.ts when positionals[0] === 'fleet'.
 *      Handles all subcommands non-interactively, writes to stdout/stderr,
 *      returns exit code.
 *
 *   2. registerFleetSlash(slashRegistry, opts) — register `/fleet`, `/triple`,
 *      `/worktrees` so the interactive REPL picks them up.
 *
 *   3. The default export `fleetCommand` is a thin façade matching the
 *      integration contract specified by the spec.
 *
 * Subcommands:
 *   fleet launch <goal…>       — decompose + spawn agents in worktrees
 *   fleet list                 — list active fleet worktrees
 *   fleet merge <branch>       — applyBack (3-way by default)
 *   fleet discard <branch>     — destroyWorktree + deleteBranch
 *   fleet triple <goal…>       — tripleshot + judge
 *   fleet dag <step…>          — sequential chain, including ask:<session>:"…"
 *   fleet cleanup              — remove every fleet/ worktree
 */

import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { GpuLaunchError, parseCheckpointEvery, parseGpuSpec, runGpuLaunch } from "./gpu-launch.js";
import { createEventStream } from "../kernel/event-stream.js";
import { runFleet } from "./runner.js";
import { runTripleshot } from "./tripleshot.js";
import { applyBack } from "./apply-back.js";
import { parseDagSteps, runDag, DagStepParseError, type DagResult, type DagStep } from "./dag.js";
import { DagPlane } from "./dag-plane.js";
import { loadConfig, type DirghaConfig } from "../cli/config.js";
import { ProviderRegistry } from "../providers/index.js";
import { builtInTools, createToolRegistry } from "../tools/index.js";
import { openMailbox, MailboxError } from "../state/mailbox.js";
import { parseFlags } from "../cli/flags.js";
import {
  createWorktree,
  deleteBranch,
  destroyWorktree,
  detachFromCleanup,
  getRepoRoot,
  listWorktrees,
} from "./worktree.js";
import { findLatestState, readFleetState } from "./state.js";
import type {
  ApplyStrategy,
  FleetAgent,
  FleetConfig,
  FleetResult,
  TripleshotResult,
  WorktreeHandle,
} from "./types.js";
import type { SlashHandler, SlashRegistry } from "../cli/slash.js";

export interface FleetCommandOptions {
  cwd?: string;
  model?: string;
  plannerModel?: string;
  verbose?: boolean;
  json?: boolean;
  autoMerge?: boolean;
  strategy?: ApplyStrategy;
  maxTurns?: number;
  concurrency?: number;
  timeoutMs?: number;
  /** Pre-configured team template (e.g. "bugfix"). Passed through to FleetConfig. */
  template?: string;
  /** Already-loaded CLI config; `dag` uses it instead of loading a second time. */
  config?: DirghaConfig;
}

/**
 * Entry point for `dirgha fleet …` — returns a POSIX exit code.
 * `argv` is the list of tokens AFTER the `fleet` verb.
 */
export async function fleetCommand(
  argv: string[],
  opts: FleetCommandOptions = {},
): Promise<number> {
  // `--verbose` and `--json` are top-level switches main.ts already merged
  // into `opts`; they may sit between the verb and its subcommand
  // (`dirgha fleet --verbose launch`), so drop them before choosing the
  // subcommand instead of reading one as the subcommand.
  const [sub, ...rest] = argv.filter(
    (token) => token !== "--verbose" && token !== "--json",
  );
  switch (sub) {
    case undefined:
    case "--help":
    case "-h":
    case "help":
      printHelp();
      return 0;
    case "launch":
      return doLaunch(rest, opts);
    case "resume":
      return doResume(rest, opts);
    case "triple":
      return doTriple(rest, opts);
    case "dag":
      return doDag(rest, opts);
    case "list":
      return doList(opts);
    case "merge":
      return doMerge(rest, opts);
    case "discard":
      return doDiscard(rest, opts);
    case "cleanup":
      return doCleanup(opts);
    case "status":
      return doStatus(rest, opts);
    default:
      process.stderr.write(`fleet: unknown subcommand "${sub}"\n`);
      printHelp();
      return 1;
  }
}

/* ---------------------------- subcommands ------------------------- */

async function doLaunch(
  argv: string[],
  opts: FleetCommandOptions,
): Promise<number> {
  // Strip every flag (top-level + fleet-local) so only the goal words
  // remain. Top-level flags (`-m`, `--max-turns`, `--concurrency`,
  // `--verbose`, `--json`) are already merged into `opts` by main.ts;
  // fleet-local flags here are `--single`, `--branch=<x>`,
  // `--auto-merge`, `--strategy=<kind>`. Anything else with a leading
  // `-` is dropped from the goal so it doesn't end up in the subtask
  // title.
  const FLAG_TAKES_VALUE = new Set([
    "-m",
    "--model",
    "--max-turns",
    "--concurrency",
    "--planner",
    "--strategy",
    "--timeout-ms",
    "--template",
    "--gpu",
    "--checkpoint",
    "--gpu-cmd",
    "--steps",
    "--run-id",
  ]);
  const positional: string[] = [];
  let single = false;
  let branchOverride: string | undefined;
  let templateOverride: string | undefined = opts.template;
  let dagStateDir: string | undefined = process.env.DIRGHA_DAG_STATE_DIR;
  let dagBox: string | undefined = process.env.DIRGHA_DAG_BOX;
  const hosts: string[] = [];
  let gpuSpec: string | undefined;
  let checkpointFlag: string | undefined;
  let gpuCommand: string | undefined;
  let gpuSteps: number | undefined;
  let runIdOverride: string | undefined;
  let resumeRunId: string | undefined;
  let flagError: string | undefined;
  const valueAfter = (flag: string, index: number): string | undefined => {
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("-")) {
      flagError = flagError ?? `${flag} takes a value`;
      return undefined;
    }
    return next;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--single") {
      single = true;
      continue;
    }
    if (a.startsWith("--host=") || a === "--host") {
      const value = a === "--host" ? argv[++i] : a.slice("--host=".length);
      for (const host of String(value ?? "").split(",")) {
        if (host.trim()) hosts.push(host.trim());
      }
      continue;
    }
    if (a.startsWith("--dag-state-dir=")) {
      dagStateDir = a.slice("--dag-state-dir=".length);
      continue;
    }
    if (a === "--dag-state-dir") {
      dagStateDir = argv[++i];
      continue;
    }
    if (a.startsWith("--box=")) {
      dagBox = a.slice("--box=".length);
      continue;
    }
    if (a === "--box") {
      dagBox = argv[++i];
      continue;
    }
    if (a.startsWith("--branch=")) {
      branchOverride = a.slice("--branch=".length);
      continue;
    }
    if (a === "--branch") {
      branchOverride = argv[i + 1];
      i++;
      continue;
    }
    if (a.startsWith("--template=")) {
      templateOverride = a.slice("--template=".length);
      continue;
    }
    if (a === "--template") {
      templateOverride = argv[i + 1];
      i++;
      continue;
    }
    if (a === "--verbose" || a === "--json" || a === "--auto-merge") {
      continue;
    }
    if (a.startsWith("--gpu=")) { gpuSpec = a.slice("--gpu=".length); continue; }
    if (a === "--gpu") { const v = valueAfter("--gpu", i); if (v !== undefined) { gpuSpec = v; i++; } continue; }
    if (a.startsWith("--checkpoint=")) { checkpointFlag = a.slice("--checkpoint=".length); continue; }
    if (a === "--checkpoint") { const v = valueAfter("--checkpoint", i); if (v !== undefined) { checkpointFlag = v; i++; } continue; }
    if (a.startsWith("--gpu-cmd=")) { gpuCommand = a.slice("--gpu-cmd=".length); continue; }
    if (a === "--gpu-cmd") { const v = valueAfter("--gpu-cmd", i); if (v !== undefined) { gpuCommand = v; i++; } continue; }
    if (a.startsWith("--steps=")) { gpuSteps = Number(a.slice("--steps=".length)); continue; }
    if (a === "--steps") { const v = valueAfter("--steps", i); if (v !== undefined) { gpuSteps = Number(v); i++; } continue; }
    if (a.startsWith("--run-id=")) { runIdOverride = a.slice("--run-id=".length); continue; }
    if (a === "--run-id") { const v = valueAfter("--run-id", i); if (v !== undefined) { runIdOverride = v; i++; } continue; }
    if (a.startsWith("--resume=")) { resumeRunId = a.slice("--resume=".length); continue; }
    if (a === "--resume") { const v = valueAfter("--resume", i); if (v !== undefined) { resumeRunId = v; i++; } continue; }
    if (FLAG_TAKES_VALUE.has(a)) {
      i++;
      continue;
    } // skip flag + its value
    if (a.startsWith("-")) {
      continue;
    } // unknown flag, drop
    positional.push(a);
  }
  if (gpuSpec === undefined && resumeRunId === undefined) {
    const gpuOnly = [
      checkpointFlag !== undefined ? "--checkpoint" : null,
      gpuCommand !== undefined ? "--gpu-cmd" : null,
      gpuSteps !== undefined ? "--steps" : null,
      runIdOverride !== undefined ? "--run-id" : null,
    ].filter((flag): flag is string => flag !== null);
    if (gpuOnly.length > 0) flagError = flagError ?? `${gpuOnly.join(", ")} require --gpu or --resume`;
  }
  if (flagError) {
    process.stderr.write(`fleet launch: ${flagError}\n`);
    return 1;
  }
  const goal = positional.join(" ").trim();
  if (gpuSpec !== undefined || resumeRunId !== undefined) {
    return doGpuLaunch({
      gpuSpec,
      checkpointFlag,
      gpuCommand,
      gpuSteps,
      runIdOverride,
      resumeRunId,
      dagStateDir,
      opts,
    });
  }
  if (!goal) {
    process.stderr.write(
      "usage: dirgha fleet launch [--single] [--branch=<name>] <goal>\n",
    );
    return 1;
  }
  if (hosts.length > 0 && !dagStateDir) {
    process.stderr.write(
      "fleet launch: --host requires --dag-state-dir <dir> (remote workers are lease-bound through the Task DAG)\n",
    );
    return 1;
  }
  const events = createEventStream();
  if (opts.verbose) subscribeVerbose(events);
  const config: FleetConfig = {
    goal,
    cwd: opts.cwd ?? process.cwd(),
    model: opts.model,
    plannerModel: opts.plannerModel,
    maxTurns: opts.maxTurns,
    concurrency: opts.concurrency,
    timeoutMs: opts.timeoutMs,
    events,
    verbose: opts.verbose,
    template: templateOverride,
    ...(dagStateDir ? { dag: { stateDir: dagStateDir, ...(dagBox ? { box: dagBox } : {}) } } : {}),
    ...(hosts.length > 0 ? { hosts } : {}),
    ...(single
      ? {
          subtasks: [
            {
              id: branchOverride ?? "task",
              title: goal,
              task: goal,
              type: "code",
            },
          ],
        }
      : {}),
  };
  process.stderr.write(
    single
      ? `[fleet] launching single-task agent…\n`
      : templateOverride
        ? `[fleet] using template "${templateOverride}"…\n`
        : `[fleet] decomposing and launching…\n`,
  );
  const result = await runFleet(config);
  emitResult("launch", result, opts);
  return result.failCount > 0 && result.successCount === 0 ? 1 : 0;
}

async function doGpuLaunch(input: {
  gpuSpec: string | undefined;
  checkpointFlag: string | undefined;
  gpuCommand: string | undefined;
  gpuSteps: number | undefined;
  runIdOverride: string | undefined;
  resumeRunId: string | undefined;
  dagStateDir: string | undefined;
  opts: FleetCommandOptions;
}): Promise<number> {
  try {
    let every: number | undefined;
    if (input.checkpointFlag !== undefined) every = parseCheckpointEvery(input.checkpointFlag);
    if (input.gpuSpec !== undefined) parseGpuSpec(input.gpuSpec);
    if (input.gpuSteps !== undefined && (!Number.isInteger(input.gpuSteps) || input.gpuSteps < 1)) {
      throw new GpuLaunchError("invalid_steps", "--steps takes a positive integer");
    }
    if (every === undefined && input.resumeRunId === undefined) {
      throw new GpuLaunchError("checkpoint_interval_required", "--checkpoint every=N is required with --gpu");
    }
    const stateDir = input.dagStateDir ?? join(homedir(), ".dirgha", "fleet-dag");
    const controller = new AbortController();
    const onSignal = () => controller.abort();
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    let result;
    try {
      result = await runGpuLaunch({
        stateDir,
        ...(input.gpuSpec !== undefined ? { gpu: input.gpuSpec } : {}),
        ...(every !== undefined ? { checkpointEvery: every } : {}),
        ...(input.gpuCommand !== undefined ? { workload: input.gpuCommand } : {}),
        ...(input.gpuSteps !== undefined ? { totalSteps: input.gpuSteps } : {}),
        ...(input.resumeRunId !== undefined ? { resumeRunId: input.resumeRunId } : {}),
        ...(input.runIdOverride !== undefined ? { runId: input.runIdOverride } : {}),
        repoRoot: input.opts.cwd ?? process.cwd(),
        signal: controller.signal,
        log: input.opts.json ? undefined : (line) => process.stderr.write(`${line}\n`),
      });
    } finally {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    }
    if (input.opts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(
        `GPU run ${result.run_id} attempt ${result.attempt}: ${result.status} on ${result.box} (${result.gpu})\n`,
      );
      process.stdout.write(
        `  receipt chain: ${result.chain.ok ? "verified" : "UNVERIFIED"} (${result.chain.attempts} attempt(s), head ${result.chain.head ?? "none"})\n`,
      );
      process.stdout.write(
        `  teardown: ${result.teardown.verified ? "verified" : "FAILED"} (lease_released=${result.teardown.lease_released} box_stopped=${result.teardown.box_stopped})\n`,
      );
      process.stdout.write(`  checkpoints: ${result.checkpoint_dir}\n`);
    }
    return result.status === "completed" && result.chain.ok && result.teardown.verified ? 0 : 1;
  } catch (error) {
    process.stderr.write(`fleet launch: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

async function doResume(
  argv: string[],
  opts: FleetCommandOptions,
): Promise<number> {
  const arg = argv[0];
  if (!arg) {
    process.stderr.write(
      "usage: dirgha fleet resume <goal-substring|state-file.json> [--skip-failed]\n",
    );
    return 1;
  }
  const skipFailed = argv.includes("--skip-failed");

  // Resolve state file.
  let statePath: string | null;
  if (arg.endsWith(".json") && existsSync(arg)) {
    statePath = arg;
  } else {
    statePath = await findLatestState(arg);
    if (!statePath) {
      process.stderr.write(
        `fleet resume: no state file found matching "${arg}" in ~/.dirgha/fleet-state/\n`,
      );
      return 1;
    }
  }

  const state = await readFleetState(statePath);
  process.stderr.write(
    `[fleet] resuming run ${state.runId} — goal: ${state.goal}\n`,
  );

  // Partition agents.
  const toRun = state.agents.filter((a) => {
    if (a.status === "completed") return false;
    if ((a.status === "failed" || a.status === "cancelled") && skipFailed)
      return false;
    return true;
  });
  if (!toRun.length) {
    process.stdout.write("All agents already completed. Nothing to resume.\n");
    return 0;
  }

  const cwd = opts.cwd ?? process.cwd();
  const events = createEventStream();
  if (opts.verbose) subscribeVerbose(events);

  // Rebuild FleetAgent objects from state. Agents that were `running` when
  // the process died restart as pending — their branch has prior commits.
  const agents: FleetAgent[] = toRun.map((s) => ({
    id: s.id,
    subtask: {
      ...s.subtask,
      task:
        s.status === "running"
          ? `[RESUMING] Your prior run was interrupted mid-turn. Check \`git log --oneline -5\` to see prior commits. Continue from where you left off.\n\n${s.subtask.task}`
          : s.subtask.task,
    },
    status: "pending" as const,
    worktreePath: s.worktreePath,
    branchName: s.branchName,
    startedAt: 0,
    output: "",
    bytesWritten: 0,
    usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 },
  }));

  const config: FleetConfig = {
    goal: state.goal,
    subtasks: agents.map((a) => a.subtask),
    cwd,
    model: opts.model ?? state.model,
    maxTurns: opts.maxTurns ?? state.maxTurns,
    concurrency: opts.concurrency ?? 3,
    timeoutMs: opts.timeoutMs ?? state.timeoutMs,
    events,
    verbose: opts.verbose,
    runId: state.runId,
    reuseBranch: true, // check out existing branches, do NOT delete prior commits
  };

  const result = await runFleet(config);
  emitResult("resume", result, opts);
  return result.failCount > 0 && result.successCount === 0 ? 1 : 0;
}

async function doTriple(
  argv: string[],
  opts: FleetCommandOptions,
): Promise<number> {
  const goal = argv.join(" ").trim();
  if (!goal) {
    process.stderr.write("usage: dirgha fleet triple <goal>\n");
    return 1;
  }
  const events = createEventStream();
  if (opts.verbose) subscribeVerbose(events);
  const result = await runTripleshot(goal, {
    goal,
    cwd: opts.cwd ?? process.cwd(),
    model: opts.model,
    plannerModel: opts.plannerModel,
    maxTurns: opts.maxTurns,
    timeoutMs: opts.timeoutMs,
    events,
    verbose: opts.verbose,
    autoMerge: opts.autoMerge,
  });
  emitTripleshot(result, opts);
  return result.winner ? 0 : 1;
}

async function doDag(
  argv: string[],
  opts: FleetCommandOptions,
): Promise<number> {
  const parsed = parseFlags(argv);
  const flags = parsed.flags;
  const specs = parsed.positionals;
  if (specs.length === 0) {
    process.stderr.write(
      'usage: dirgha fleet dag "step: <goal>" [\'ask:<session>:"<question>"\'] ...\n',
    );
    return 1;
  }

  let steps: DagStep[];
  try {
    steps = parseDagSteps(specs);
  } catch (error) {
    if (error instanceof DagStepParseError) {
      process.stderr.write(`fleet dag: ${error.message}\n`);
      return 1;
    }
    throw error;
  }

  const timeoutFlag = flags["ask-timeout"];
  const timeoutSeconds =
    typeof timeoutFlag === "string" ? Number(timeoutFlag) : undefined;
  if (
    timeoutSeconds !== undefined &&
    (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 0)
  ) {
    process.stderr.write("fleet dag: --ask-timeout takes a non-negative number of seconds\n");
    return 1;
  }

  const cwd = opts.cwd ?? process.cwd();
  const sessionId =
    typeof flags.session === "string"
      ? flags.session
      : (process.env.DIRGHA_SESSION_ID ?? randomUUID());

  let result: DagResult;
  try {
    const config = opts.config ?? (await loadConfig(cwd));
    result = await runDag({
      steps,
      config,
      providers: new ProviderRegistry(),
      registry: createToolRegistry(builtInTools),
      cwd,
      sessionId,
      maxTurnsPerStep: opts.maxTurns,
      ...(timeoutSeconds !== undefined
        ? { askTimeoutMs: timeoutSeconds * 1000 }
        : {}),
      mailbox: openMailbox(),
    });
  } catch (error) {
    if (error instanceof MailboxError) {
      process.stderr.write(`${error.code}: ${error.message}\n`);
      return 1;
    }
    process.stderr.write(
      `fleet dag: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }

  emitDag(result, opts, sessionId);
  return result.success ? 0 : 1;
}

async function doList(opts: FleetCommandOptions): Promise<number> {
  const repoRoot = await getRepoRoot(opts.cwd ?? process.cwd());
  const wts = (await listWorktrees(repoRoot)).filter((w) =>
    w.branch.startsWith("fleet/"),
  );
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ worktrees: wts }, null, 2)}\n`);
  } else if (wts.length === 0) {
    process.stdout.write("No fleet worktrees.\n");
  } else {
    process.stdout.write(`Fleet worktrees (${wts.length}):\n`);
    for (const w of wts) {
      process.stdout.write(`  ${w.branch.padEnd(50)}  ${w.path}\n`);
    }
  }
  return 0;
}

const MERGE_BOOLEAN_FLAGS = new Set(["json", "verbose", "auto-merge", "help"]);

async function doMerge(
  argv: string[],
  opts: FleetCommandOptions,
): Promise<number> {
  // DAG-gated merge: when a DAG state dir is named, the fleet merge goes
  // through the merge car (approved exact-head nodes only), never straight
  // into applyBack.
  const flag = new Map<string, string>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--") && a.includes("=")) {
      const idx = a.indexOf("=");
      flag.set(a.slice(2, idx), a.slice(idx + 1));
    } else if (a.startsWith("--")) {
      const name = a.slice(2);
      const next = argv[i + 1];
      if (!MERGE_BOOLEAN_FLAGS.has(name) && next !== undefined && !next.startsWith("-")) {
        flag.set(name, next);
        i++;
      } else {
        flag.set(name, "");
      }
    } else {
      positional.push(a);
    }
  }
  const dagStateDir = flag.get("dag-state-dir") ?? process.env.DIRGHA_DAG_STATE_DIR;
  // An empty `--dag-state-dir` (or a bare `--root`) is still a DAG merge request:
  // fail closed rather than falling back to a direct apply.
  const dagMergeRequested =
    flag.has("dag-state-dir") || Boolean(process.env.DIRGHA_DAG_STATE_DIR) || flag.has("root");
  if (dagMergeRequested) {
    if (!dagStateDir || !flag.get("root")) {
      process.stderr.write(
        "fleet merge: a DAG-scheduled merge needs --dag-state-dir <dir> and --root <id>; refusing to fall back to a direct apply\n",
      );
      return 1;
    }
    return doCarMerge(dagStateDir, positional[0], flag, opts);
  }
  const target = positional[0];
  if (!target) {
    process.stderr.write("usage: dirgha fleet merge <branch|agent-id> [--dag-state-dir <dir> --root <id> --repo <r> --base <sha> --expected-old-main <sha> --git-dir <dir> --node <id>]\n");
    return 1;
  }
  const repoRoot = await getRepoRoot(opts.cwd ?? process.cwd());
  const wt = (await listWorktrees(repoRoot)).find(
    (w) =>
      w.branch === target ||
      w.branch.endsWith(`/${target}`) ||
      w.branch.includes(`/${target}`),
  );
  if (!wt) {
    process.stderr.write(
      `fleet: no worktree found for "${target}". Try \`dirgha fleet list\`.\n`,
    );
    return 1;
  }
  const result = await applyBack(wt, {
    strategy: opts.strategy ?? "3way",
    message: `fleet: ${target}`,
    repoRoot,
  });
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.success) {
    process.stdout.write(
      `Applied ${result.appliedFiles.length} file(s) via ${result.strategy}. Review with \`git diff\`.\n`,
    );
  } else {
    process.stderr.write(
      `fleet: merge failed — ${result.error ?? "unknown error"}\n`,
    );
    if (result.conflicts.length) {
      process.stderr.write(
        `Conflicts:\n${result.conflicts.map((c) => `  - ${c}`).join("\n")}\n`,
      );
    }
  }
  return result.success ? 0 : 1;
}

async function doCarMerge(
  stateDir: string,
  target: string | undefined,
  flag: Map<string, string>,
  opts: FleetCommandOptions,
): Promise<number> {
  const root = flag.get("root") ?? "";
  const repo = flag.get("repo") ?? "";
  const base = flag.get("base") ?? "";
  const expectedOldMain = flag.get("expected-old-main") ?? base;
  const gitDir = flag.get("git-dir") ?? (opts.cwd ?? process.cwd());
  const node = flag.get("node") ?? target ?? "";
  const owner = flag.get("owner") ?? "fleet:merge";
  const admission = (flag.get("admission") ?? "rehearsal") as "normal" | "rehearsal" | "emergency";
  if (!repo || !base || !node) {
    process.stderr.write("fleet merge (car): --root, --repo, --base and a node (--node or the target) are required\n");
    return 1;
  }
  try {
    const plane = new DagPlane({ stateDir });
    const acquired = await plane.acquireRailOwner({ root, repo, owner });
    const car = await plane.buildMergeCar({
      root,
      repo,
      base,
      expectedOldMain,
      nodes: [node],
      owner,
      gitDir,
      epoch: acquired.fencing_epoch,
      admission,
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ car }, null, 2)}\n`);
    } else {
      process.stdout.write(
        `Merge car ${String(car.car_id)} built for ${node}: integrated ${String(car.integrated_commit_git)} (${String(car.ci_result)} gate).\n`,
      );
    }
    return 0;
  } catch (error) {
    process.stderr.write(`fleet merge: gated by the merge car — ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

async function doDiscard(
  argv: string[],
  opts: FleetCommandOptions,
): Promise<number> {
  const target = argv[0];
  if (!target) {
    process.stderr.write("usage: dirgha fleet discard <branch|agent-id>\n");
    return 1;
  }
  const repoRoot = await getRepoRoot(opts.cwd ?? process.cwd());
  const wt = (await listWorktrees(repoRoot)).find(
    (w) =>
      w.branch === target ||
      w.branch.endsWith(`/${target}`) ||
      w.branch.includes(`/${target}`),
  );
  if (!wt) {
    process.stderr.write(`fleet: no worktree found for "${target}".\n`);
    return 1;
  }
  await destroyWorktree(wt, true);
  await deleteBranch(repoRoot, wt.branch, true);
  if (opts.json) {
    process.stdout.write(
      `${JSON.stringify({ discarded: wt.branch, path: wt.path })}\n`,
    );
  } else {
    process.stdout.write(`Discarded ${wt.branch}.\n`);
  }
  return 0;
}

async function doStatus(
  argv: string[],
  opts: FleetCommandOptions,
): Promise<number> {
  let stateDir = process.env.DIRGHA_DAG_STATE_DIR;
  let root: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--dag-state-dir=")) stateDir = a.slice("--dag-state-dir=".length);
    else if (a === "--dag-state-dir") stateDir = argv[++i];
    else if (a.startsWith("--root=")) root = a.slice("--root=".length);
    else if (a === "--root") root = argv[++i];
  }
  if (!stateDir) {
    process.stderr.write("usage: dirgha fleet status --dag-state-dir <dir> [--root <id>]\n");
    return 1;
  }
  try {
    const plane = new DagPlane({ stateDir });
    const { nodes } = await plane.listNodes();
    const rows = [];
    for (const node of nodes.filter((n) => n.id.startsWith("fleet-"))) {
      const shown = await plane.showNode(node.id);
      rows.push({ node, activeLease: shown.active_lease });
    }
    const receipts = root ? await plane.verifyReceipts(root) : undefined;
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ stateDir, nodes: rows, receipts }, null, 2)}\n`);
      return 0;
    }
    if (rows.length === 0) {
      process.stdout.write("No fleet DAG nodes.\n");
    } else {
      process.stdout.write(`Fleet DAG nodes (${rows.length}):\n`);
      for (const { node, activeLease } of rows) {
        const lease = activeLease
          ? ` lease=${String(activeLease.lease_id)} expires=${String(activeLease.expires_at_ms)}`
          : "";
        process.stdout.write(`  ${node.id.padEnd(56)} ${node.state.padEnd(9)}${lease}\n`);
      }
    }
    if (receipts) {
      process.stdout.write(
        `Receipts ${receipts.root_dag_id}: ${receipts.receipts} verified=${receipts.verified}\n`,
      );
    }
    return 0;
  } catch (error) {
    process.stderr.write(`fleet status: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

async function doCleanup(opts: FleetCommandOptions): Promise<number> {
  const repoRoot = await getRepoRoot(opts.cwd ?? process.cwd());
  const wts = (await listWorktrees(repoRoot)).filter((w) =>
    w.branch.startsWith("fleet/"),
  );
  let removed = 0;
  for (const w of wts) {
    try {
      await destroyWorktree(w, true);
      await deleteBranch(repoRoot, w.branch, true);
      removed++;
    } catch {
      /* skip */
    }
  }
  process.stdout.write(`Removed ${removed}/${wts.length} fleet worktrees.\n`);
  return 0;
}

/* -------------------------- emit helpers -------------------------- */

function emitResult(
  phase: string,
  r: FleetResult,
  opts: FleetCommandOptions,
): void {
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ phase, result: r }, null, 2)}\n`);
    return;
  }
  process.stdout.write(
    `\nFleet done: ${r.successCount}/${r.agents.length} succeeded · ${Math.floor(r.durationMs / 1000)}s\n`,
  );
  let noopCount = 0;
  for (const a of r.agents) {
    const noop = a.status === "completed" && (a.toolExecCount ?? 0) === 0;
    if (noop) noopCount++;
    const dot =
      a.status === "completed"
        ? noop
          ? "⚠"
          : "✓"
        : a.status === "failed"
          ? "✗"
          : a.status === "cancelled"
            ? "⊘"
            : "·";
    const dur =
      a.completedAt && a.startedAt
        ? `${Math.floor((a.completedAt - a.startedAt) / 1000)}s`
        : "";
    const toolNote = noop ? " (no tool calls — likely hallucinated)" : "";
    process.stdout.write(
      `  ${dot} ${a.subtask.title.padEnd(40)} ${a.branchName.padEnd(30)} ${dur}${toolNote}\n`,
    );
  }
  if (noopCount > 0) {
    process.stdout.write(
      `\n⚠  ${noopCount} agent(s) finished without invoking any tool. Re-run with a stronger model or a more specific prompt — current LLM may be hallucinating completion.\n`,
    );
  }
  if (
    r.failed.length === 0 &&
    r.successCount > 0 &&
    noopCount < r.agents.length
  ) {
    process.stdout.write(
      "\nNext:\n  dirgha fleet list\n  dirgha fleet merge <branch>\n  dirgha fleet discard <branch>\n",
    );
  }
}

function emitDag(
  result: DagResult,
  opts: FleetCommandOptions,
  sessionId: string,
): void {
  if (opts.json) {
    process.stdout.write(
      `${JSON.stringify({ sessionId, ...result }, null, 2)}\n`,
    );
    return;
  }
  process.stdout.write(`DAG session: ${sessionId}\n`);
  result.steps.forEach((step, index) => {
    const mark = step.failure ? "✗" : "✓";
    process.stdout.write(
      `  ${mark} ${index + 1}. ${step.goal} (${step.stopReason})\n`,
    );
  });
  if (result.failure) {
    process.stderr.write(
      `DAG failed: ${result.failure.code}: ${result.failure.message}\n`,
    );
    return;
  }
  process.stdout.write(`DAG done: ${result.steps.length} step(s)\n`);
}

function emitTripleshot(r: TripleshotResult, opts: FleetCommandOptions): void {
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
    return;
  }
  process.stdout.write(`\nTripleShot: ${r.winner ?? "(none)"}\n`);
  process.stdout.write(`  runner-up: ${r.runnerUp ?? "(none)"}\n`);
  process.stdout.write(`  reason:    ${r.reason}\n`);
  if (r.apply) {
    if (r.apply.success) {
      process.stdout.write(
        `  applied:   ${r.apply.appliedFiles.length} file(s) via ${r.apply.strategy}\n`,
      );
    } else {
      process.stdout.write(`  apply failed: ${r.apply.error}\n`);
    }
  }
}

function subscribeVerbose(events: ReturnType<typeof createEventStream>): void {
  events.subscribe((ev) => {
    if (ev.type === "text_delta") process.stderr.write(ev.delta);
    else if (ev.type === "error")
      process.stderr.write(`\n[err] ${ev.message}\n`);
  });
}

function printHelp(): void {
  process.stdout.write(
    `dirgha fleet — parallel multi-agent work in isolated git worktrees

Usage:
  dirgha fleet launch <goal>      Decompose + spawn agents in worktrees
  dirgha fleet triple <goal>      TripleShot (3 variants + judge)
  dirgha fleet dag <step...>      Sequential chain; ask:<session>:"<q>" waits for a reply
  dirgha fleet list               List fleet worktrees
  dirgha fleet merge <branch>     Apply worktree diff back (3-way unstaged)
  dirgha fleet discard <branch>   Remove worktree + branch
  dirgha fleet cleanup            Remove every fleet/* worktree
  dirgha fleet status             Read DAG node and lease state (--dag-state-dir) 

Options (applicable where relevant):
  --model <id>         Model for subagents
  --planner <id>       Model for decomposition + judge
  --concurrency <n>    Max concurrent agents (default 3)
  --max-turns <n>      Per-agent turn cap (default 15)
  --ask-timeout <s>    Seconds an ask step waits for one reply (default 120)
  --session <id>       Session a dag sends from and receives replies on
  --auto-merge         Auto-apply the winner in tripleshot
  --strategy <kind>    3way (default) | merge | cherry-pick
  --gpu <type:count>   Launch on an InstaBox GPU box (e.g. a100:1) with a DAG GPU lease
  --checkpoint every=N Checkpoint the GPU workload every N steps
  --gpu-cmd <cmd>      Checkpoint-aware command run on the GPU box (env: DIRGHA_RUN_DIR, DIRGHA_CHECKPOINT_EVERY)
  --steps <n>          Total training steps passed to the GPU workload as DIRGHA_TOTAL_STEPS
  --resume <run-id>    Resume a GPU run from its last checkpoint on a fresh box
  --run-id <id>        Stable run id for a GPU launch (default: random)
  --dag-state-dir <d>  Schedule the launch through the Task DAG (one node + lease per worker)
  --box <id>           Host box id recorded on the lease (default: this hostname)
  --host <box>         Dispatch to an InstaBox host (repeat or comma-list to spread subtasks)
  --root <id>          DAG root whose receipt chain fleet status verifies
  --verbose            Mirror agent text to stderr
  --json               NDJSON output to stdout
`,
  );
}

/* ------------------------- slash integration ---------------------- */

export interface SlashOptions {
  cwd?: string;
  model?: string;
  plannerModel?: string;
}

/**
 * Register /fleet, /triple and /worktrees in a SlashRegistry.
 * The handlers call through to fleetCommand; their return value is the
 * text the REPL prints.
 */
export function registerFleetSlash(
  registry: SlashRegistry,
  opts: SlashOptions = {},
): void {
  const fleetHandler: SlashHandler = async (args) => {
    const captured = captureStdout();
    try {
      await fleetCommand(args, {
        cwd: opts.cwd,
        model: opts.model,
        plannerModel: opts.plannerModel,
      });
    } finally {
      captured.restore();
    }
    return captured.stdout || undefined;
  };

  const tripleHandler: SlashHandler = async (args) => {
    const captured = captureStdout();
    try {
      await fleetCommand(["triple", ...args], {
        cwd: opts.cwd,
        model: opts.model,
        plannerModel: opts.plannerModel,
      });
    } finally {
      captured.restore();
    }
    return captured.stdout || undefined;
  };

  const worktreesHandler: SlashHandler = async () => {
    const captured = captureStdout();
    try {
      await fleetCommand(["list"], { cwd: opts.cwd });
    } finally {
      captured.restore();
    }
    return captured.stdout || undefined;
  };

  registry.register("fleet", fleetHandler);
  registry.register("triple", tripleHandler);
  registry.register("worktrees", worktreesHandler);
}

interface StdoutCapture {
  stdout: string;
  restore: () => void;
}

function captureStdout(): StdoutCapture {
  const original = process.stdout.write;
  let buffer = "";
  (process.stdout.write as unknown as (chunk: unknown) => boolean) = (
    chunk: unknown,
  ): boolean => {
    buffer += typeof chunk === "string" ? chunk : String(chunk);
    return true;
  };
  return {
    get stdout(): string {
      return buffer;
    },
    restore(): void {
      process.stdout.write = original;
    },
  };
}

/**
 * Public helper for callers who want to build worktrees by hand
 * (e.g. scripts wrapping fleet).
 */
export async function openWorktreeByBranch(
  branch: string,
  opts: { repoRoot?: string; cwd?: string } = {},
): Promise<WorktreeHandle> {
  const repoRoot =
    opts.repoRoot ?? (await getRepoRoot(opts.cwd ?? process.cwd()));
  const existing = (await listWorktrees(repoRoot)).find(
    (w) => w.branch === branch,
  );
  if (existing) {
    detachFromCleanup(existing);
    return existing;
  }
  return createWorktree(branch, { repoRoot });
}
