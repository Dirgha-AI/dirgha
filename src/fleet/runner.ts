/**
 * fleet/runner.ts — Spawn and orchestrate N subagents in parallel worktrees.
 *
 * Each agent runs v2's agent-loop directly, NOT as a subprocess. cwd is
 * swapped per-agent via the ToolExecutor's `cwd`, so file operations are
 * isolated to the worktree without process isolation overhead.
 *
 * Flow:
 *   1. Resolve subtasks (decompose goal if not supplied).
 *   2. Create one worktree per subtask.
 *   3. Spawn agents under a bounded-concurrency semaphore.
 *   4. Forward per-agent AgentEvents + FleetEvents onto the parent stream.
 *   5. Gather results, compute totals, return FleetResult.
 *   6. Optional cleanup of worktrees.
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgentLoop } from "../kernel/agent-loop.js";
import { createEventStream, type EventStream } from "../kernel/event-stream.js";
import { extractText } from "../kernel/message.js";
import type { AgentEvent, Message, UsageTotal } from "../kernel/types.js";
import { ProviderRegistry } from "../providers/index.js";
import { builtInTools } from "../tools/index.js";
import { createToolRegistry, type ToolRegistry } from "../tools/registry.js";
import { createToolExecutor } from "../tools/exec.js";
import { repairJSON } from "../utils/json-repair.js";
import {
  createWorktree,
  destroyWorktree,
  getRepoRoot,
  slug,
} from "./worktree.js";
import { openScratchpad, type ScratchpadHandle } from "./scratchpad.js";
import { createScratchpadTools } from "./scratchpad-tools.js";
import { createLedgerHook, fleetLedgerScope } from "./ledger-hook.js";
import {
  HostUnreachableError,
  hostClientFromEnvironment,
  type HostGrant,
} from "./host-client.js";
import { writeFleetState } from "./state.js";
import { InstaboxHostClient, leaseBoundCommand } from "./instabox-host.js";
import {
  DagPlane,
  buildFleetNodeDoc,
  buildSandboxPolicy,
  ensureWorkerIdentity,
  fleetNodeId,
  fleetRootId,
  localBoxId,
  sealWorkerEvidence,
  slugifyNodeId,
  stableRepoId,
} from "./dag-plane.js";
import {
  AGENT_TYPE_TOOLS,
  type AgentType,
  type FleetAgent,
  type FleetConfig,
  type FleetDagConfig,
  type FleetEvent,
  type FleetResult,
  type FleetSubtask,
  type HostDispatchClient,
  type WorktreeHandle,
} from "./types.js";
import { getTemplate, listTemplateNames } from "./templates.js";
import { createSessionStore } from "../context/session.js";
import {
  assertRealDispatchAllowed,
  makeDryRunPlan,
  shouldPlanDispatch,
} from "../safety/dry-run.js";

const DECOMPOSE_SYSTEM = `You are a task decomposer. Given a user goal, split it into 2-5 INDEPENDENT subtasks that can run in PARALLEL without conflicting with each other (no shared-file edits).

For each subtask, pick ONE agent type:
  - explore:  read-only codebase investigation
  - plan:     produces a step-by-step plan (no code changes)
  - verify:   reads code + runs tests/checks
  - code:     makes code changes
  - research: web search + browse

Output STRICT JSON only — no prose, no markdown fences:
{
  "subtasks": [
    { "id": "short-kebab-id", "title": "human title", "task": "precise agent prompt with file paths", "type": "code" }
  ]
}

Rules:
- Max 5 subtasks
- IDs are kebab-case, unique, <30 chars
- Each task prompt is self-contained (no "see above")
- Prefer explore+plan before code agents when goal is vague
- If the goal is ALREADY a single atomic task, return 1 subtask`;

/**
 * Run a fleet. Accepts either explicit `subtasks` or a bare `goal` that
 * will be decomposed via the planner model.
 */
export async function runFleet(config: FleetConfig): Promise<FleetResult> {
  const started = Date.now();
  const cwd = config.cwd ?? process.cwd();

  if (shouldPlanDispatch(config.dryRun, "fleet-dispatch")) {
    // Zero side effects: no repo probe, no scratchpad, no worktrees, no model
    // call, no ledger write, no events.
    const planned =
      config.subtasks && config.subtasks.length > 0
        ? config.subtasks.map(normalizeSubtask)
        : config.template
          ? expandTemplate(config.template, config.goal)
          : [];
    const plan = makeDryRunPlan(
      "fleet-dispatch",
      `run fleet for "${config.goal}"`,
      [
        `concurrency: ${config.concurrency ?? 3}`,
        `model: ${config.model ?? defaultModel()}`,
        ...(planned.length > 0
          ? planned.map((s) => `subtask ${s.id} (${s.type}): ${s.title}`)
          : [`would decompose the goal into 2-5 subtasks with the planner model`]),
        planned.length > 0
          ? `would create ${planned.length} worktree(s)`
          : `would create one worktree per decomposed subtask`,
        `would spawn the fleet agents and stream their events`,
        `would write fleet state and the spend ledger`,
      ],
    );
    return {
      goal: config.goal,
      agents: [],
      worktrees: [],
      successCount: 0,
      failCount: 0,
      durationMs: 0,
      totalTokens: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 },
      failed: [],
      dryRun: true,
      plan,
    };
  }

  // Dispatch boundary: refuses while DRY_RUN is set without an override.
  assertRealDispatchAllowed("fleet-dispatch");

  if (config.hosts && config.hosts.length > 0 && !config.dag) {
    throw new Error(
      "fleet: hosts require a DAG state dir (remote workers are lease-bound through the Task DAG)",
    );
  }

  const repoRoot = await getRepoRoot(cwd);
  const model = config.model ?? defaultModel();
  const plannerModel = config.plannerModel ?? model;
  const events = config.events ?? createEventStream();
  const providers = new ProviderRegistry();
  const runId = config.runId ?? randomUUID().slice(0, 8);

  const subtasks =
    config.subtasks && config.subtasks.length > 0
      ? config.subtasks.map(normalizeSubtask)
      : config.template
        ? expandTemplate(config.template, config.goal)
        : await decomposeGoal(config.goal, plannerModel, providers);

  const worktrees: WorktreeHandle[] = [];
  const agents: FleetAgent[] = [];
  const goalSlug = slug(config.goal);

  // `hosts` is the explicit InstaBox policy: subtasks are spread across exactly
  // those boxes. Without it, host-bound subtasks keep the environment host
  // policy (`DIRGHA_FLEET_HOST_POLICY`), never an allowlist derived from the
  // task's own target.
  const instaboxHosts = config.hosts && config.hosts.length > 0 ? [...new Set(config.hosts)] : [];
  if (instaboxHosts.length > 0) {
    subtasks.forEach((sub, index) => {
      if (!sub.host) sub.host = instaboxHosts[index % instaboxHosts.length];
    });
  }
  const hostClient =
    config.hostClient ??
    (instaboxHosts.length > 0
      ? new InstaboxHostClient({ hosts: instaboxHosts })
      : hostClientFromEnvironment());

  const dag = config.dag
    ? await prepareFleetDag({
        dag: config.dag,
        runId,
        goalSlug,
        subtasks,
        repoRoot,
        hostClient,
      })
    : undefined;

  // Shared scratchpad + ledger scope for the entire fleet run.
  const scratchpad = await openScratchpad(repoRoot, goalSlug);
  const ledgerScope = fleetLedgerScope(goalSlug);

  const { local: localSubtasks, host: hostSubtasks } = partitionSubtasks(subtasks);

  for (const sub of localSubtasks) {
    const branch = `fleet/${goalSlug}/${sub.id}`;
    const handle = await createWorktree(branch, {
      repoRoot,
      worktreeBase: config.worktreeBase,
      reuseBranch: config.reuseBranch,
    });
    worktrees.push(handle);
    agents.push({
      id: sub.id,
      subtask: sub,
      status: "pending",
      worktreePath: handle.path,
      branchName: handle.branch,
      startedAt: 0,
      output: "",
      bytesWritten: 0,
      usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 },
    });
  }

  for (const sub of hostSubtasks) {
    // A host-bound task has no worktree and no branch: it runs where the host is.
    agents.push({
      id: sub.id,
      subtask: sub,
      status: "pending",
      worktreePath: "",
      branchName: "",
      startedAt: 0,
      output: "",
      bytesWritten: 0,
      usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 },
      hostId: sub.host,
    });
  }

  // Initial checkpoint before any agent runs.
  void writeFleetState(runId, goalSlug, config, agents).catch(() => {});

  emitFleetEvent(events, {
    type: "fleet_start",
    goal: config.goal,
    agents: [...agents],
  });
  for (const a of agents) config.onAgent?.(a);

  await runWithConcurrency(agents.filter((agent) => !agent.subtask.host), {
    providers,
    model,
    maxTurns: config.maxTurns ?? 15,
    timeoutMs: config.timeoutMs ?? 10 * 60 * 1000,
    concurrency: Math.max(1, config.concurrency ?? 3),
    events,
    signal: config.signal,
    verbose: config.verbose ?? false,
    onAgent: config.onAgent,
    scratchpad,
    ledgerScope,
    runId,
    goalSlug,
    fleetConfig: config,
    allAgents: agents,
    dag,
  });

  await runHostAgents(
    agents.filter((agent) => Boolean(agent.subtask.host)),
    hostClient,
    config.concurrency ?? 3,
    config.timeoutMs ?? 10 * 60 * 1000,
    dag ? { runtime: dag, goalSlug } : undefined,
  );

  const successCount = agents.filter((a) => a.status === "completed").length;
  const failCount = agents.filter(
    (a) => a.status === "failed" || a.status === "cancelled" || a.status === "lost",
  ).length;
  const durationMs = Date.now() - started;
  const totalTokens = agents.reduce<UsageTotal>(
    (acc, a) => ({
      inputTokens: acc.inputTokens + a.usage.inputTokens,
      outputTokens: acc.outputTokens + a.usage.outputTokens,
      cachedTokens: acc.cachedTokens + a.usage.cachedTokens,
      costUsd: acc.costUsd + a.usage.costUsd,
    }),
    { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 },
  );

  emitFleetEvent(events, {
    type: "fleet_end",
    goal: config.goal,
    successCount,
    failCount,
    durationMs,
  });

  if (config.autoCleanup) {
    await Promise.allSettled(worktrees.map((wt) => destroyWorktree(wt)));
  }

  let dagSummary: FleetResult["dag"];
  if (dag) {
    const verified = await dag.plane.verifyReceipts(dag.rootId);
    dagSummary = {
      rootId: dag.rootId,
      nodes: Object.fromEntries(dag.nodes),
      evidenceIds: [...dag.evidenceIds],
      // An empty chain is not evidence of a verified run: require at least one receipt.
      receiptsVerified: verified.verified === true && verified.receipts > 0,
    };
  }

  return {
    goal: config.goal,
    agents,
    worktrees,
    successCount,
    failCount,
    durationMs,
    totalTokens,
    failed: agents.filter(
      (a) => a.status === "failed" || a.status === "cancelled" || a.status === "lost",
    ),
    ...(dagSummary ? { dag: dagSummary } : {}),
  };
}

/* ---------------------- Task DAG front end ----------------------- */

export interface FleetDagRuntime {
  plane: DagPlane;
  rootId: string;
  box: string;
  policyPath: string;
  ttlSeconds: number;
  /** subtask id → DAG node id */
  nodes: Map<string, string>;
  evidenceIds: string[];
  /** subtask id → lease heartbeat timer while the worker runs. */
  heartbeats?: Map<string, ReturnType<typeof setInterval>>;
  /** subtask id → why the last heartbeat renewal failed (the worker is aborted on it). */
  heartbeatErrors?: Map<string, string>;
  /** subtask id → abort hook for the running worker, invoked when lease renewal fails. */
  aborters?: Map<string, () => void>;
  /** remote boxes that could not be measured at preflight (stopped/suspended): their workers go `lost`. */
  unreachableBoxes?: Set<string>;
}

/** The path measured on a remote InstaBox box by `measureFreeBytes`. */
export const REMOTE_PREFLIGHT_PATH = "/data";

export function fleetWorkerId(goalSlug: string, subtaskId: string): string {
  return slugifyNodeId(`${goalSlug}-${subtaskId}`).slice(0, 64).replace(/-+$/, "") || "worker";
}

async function ensurePolicyFile(stateDir: string): Promise<string> {
  const path = join(stateDir, "fleet-sandbox-policy.json");
  mkdirSync(stateDir, { recursive: true });
  if (!existsSync(path)) writeFileSync(path, JSON.stringify(buildSandboxPolicy()), { mode: 0o600 });
  return path;
}

/** Import one DAG node per subtask and preflight the box before any worker runs. */
export async function prepareFleetDag(args: {
  dag: FleetDagConfig;
  runId: string;
  goalSlug: string;
  subtasks: FleetSubtask[];
  repoRoot: string;
  hostClient?: HostDispatchClient;
}): Promise<FleetDagRuntime> {
  const plane = new DagPlane({ stateDir: args.dag.stateDir, ...(args.dag.exec ? { exec: args.dag.exec } : {}) });
  await plane.init();
  const box = args.dag.box ?? localBoxId();
  const preflightPath = args.dag.preflightPath ?? args.repoRoot;
  const boxes = new Set<string>([box, ...args.subtasks.map((sub) => sub.host).filter((h): h is string => Boolean(h))]);
  const unreachableBoxes = new Set<string>();
  for (const target of boxes) {
    if (target === box) {
      await plane.preflight(target, preflightPath);
      continue;
    }
    // A remote box must be measured over the transport; never admit it on this
    // host's local disk stats.
    if (!args.hostClient?.measureFreeBytes) {
      throw new Error(
        `fleet: remote host ${target} has no transport that can measure its free disk for the 10 GiB preflight`,
      );
    }
    try {
      const free = await args.hostClient.measureFreeBytes(target);
      await plane.preflightMeasured(target, REMOTE_PREFLIGHT_PATH, free);
    } catch (error) {
      if (error instanceof HostUnreachableError) {
        // One stopped box must not abort the whole launch: its workers go `lost`
        // at dispatch and are never relocated to another box.
        unreachableBoxes.add(target);
        continue;
      }
      throw error;
    }
  }
  const policyPath = await ensurePolicyFile(args.dag.stateDir);
  const repoId = args.dag.repoId ?? stableRepoId(args.repoRoot);
  const nodes = new Map<string, string>();
  for (const sub of args.subtasks) {
    const nodeId = fleetNodeId(args.goalSlug, `${sub.id}-${args.runId}`);
    const doc = buildFleetNodeDoc({
      nodeId,
      title: sub.title,
      kind: sub.type === "research" ? "research" : "build",
      repoId,
      scopePath: `fleet/${args.goalSlug}/${sub.id}/`,
      box,
    });
    const dir = await mkdtemp(join(tmpdir(), "dirgha-fleet-node-"));
    const file = join(dir, "node.json");
    await writeFile(file, JSON.stringify(doc), "utf8");
    await plane.addNode(file);
    nodes.set(sub.id, nodeId);
  }
  for (const sub of args.subtasks) {
    if (sub.host && unreachableBoxes.has(sub.host)) {
      const nodeId = nodes.get(sub.id);
      if (nodeId) await plane.failNode(nodeId, "host_unreachable");
    }
  }
  return {
    plane,
    rootId: args.dag.rootId ?? fleetRootId(args.goalSlug, args.runId),
    box,
    policyPath,
    ttlSeconds: args.dag.ttlSeconds ?? 300,
    nodes,
    evidenceIds: [],
    heartbeats: new Map(),
    heartbeatErrors: new Map(),
    aborters: new Map(),
    unreachableBoxes,
  };
}

/** Claim the worker's node under its per-worker did:key; fail closed on refusal. */
export async function claimWorkerLease(dag: FleetDagRuntime, agent: FleetAgent, goalSlug: string, box?: string): Promise<void> {
  const nodeId = dag.nodes.get(agent.id);
  if (!nodeId) return;
  const workerId = fleetWorkerId(goalSlug, agent.id);
  const identity = ensureWorkerIdentity(workerId);
  const lease = await dag.plane.claim({
    workerId,
    nodeId,
    box: box ?? dag.box,
    policyPath: dag.policyPath,
    ttlSeconds: dag.ttlSeconds,
  });
  agent.dag = {
    rootId: dag.rootId,
    nodeId,
    workerId,
    did: identity.did,
    leaseId: lease.lease_id,
    fenceToken: lease.fence_token,
  };
  // Renew the lease while the worker runs: a run outliving the TTL would otherwise
  // lose its lease mid-task and be reclaimable by a second worker.
  const interval = Math.max(1000, Math.floor((dag.ttlSeconds * 1000) / 3));
  const timer = setInterval(() => {
    void dag.plane
      .renewLease(lease.lease_id, lease.fence_token, dag.ttlSeconds)
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        dag.heartbeatErrors?.set(agent.id, message);
        clearInterval(timer);
        dag.heartbeats?.delete(agent.id);
        if (agent.status === "running") {
          agent.status = "failed";
          agent.error = `lease renewal failed: ${message}`;
        }
        dag.aborters?.get(agent.id)?.();
      });
  }, interval);
  timer.unref?.();
  dag.heartbeats?.set(agent.id, timer);
}

/** Seal the worker's evidence bundle, then release its lease under the same fence. */
export async function settleWorkerLease(dag: FleetDagRuntime, agent: FleetAgent): Promise<void> {
  const record = agent.dag;
  if (!record) return;
  const timer = dag.heartbeats?.get(agent.id);
  if (timer) {
    clearInterval(timer);
    dag.heartbeats?.delete(agent.id);
  }
  dag.aborters?.delete(agent.id);
  const heartbeatError = dag.heartbeatErrors?.get(agent.id);
  if (heartbeatError && agent.status === "completed") {
    agent.status = "failed";
    agent.error = `lease renewal failed: ${heartbeatError}`;
  }
  try {
    const identity = ensureWorkerIdentity(record.workerId);
    const evidence = await sealWorkerEvidence(dag.plane, {
      rootDagId: record.rootId,
      nodeId: record.nodeId,
      identity,
      command: agent.subtask.task,
      output: agent.output || agent.error || "(no output)",
      headCommit: "",
      baseTreeSha256: `sha256:${"0".repeat(64)}`,
      patchSha256: `sha256:${"0".repeat(64)}`,
      result: agent.status === "completed" ? "pass" : "fail",
    });
    record.evidenceId = evidence.evidence_id;
    dag.evidenceIds.push(evidence.evidence_id);
  } catch (error) {
    agent.status = agent.status === "completed" ? "failed" : agent.status;
    agent.error = `${agent.error ? `${agent.error}; ` : ""}${
      error instanceof Error ? error.message : String(error)
    }`;
  }
  // Release under the same fence even when sealing failed: an unreleased lease
  // keeps the node and its sandbox alive until the TTL sweeps it.
  if (record.leaseId !== undefined && record.fenceToken !== undefined && !record.leaseReleased) {
    try {
      const state =
        agent.status === "completed"
          ? "review"
          : agent.status === "lost"
            ? "failed"
            : "queued";
      await dag.plane.release(record.leaseId, record.fenceToken, state);
      record.leaseReleased = true;
    } catch (error) {
      if (agent.status !== "lost") agent.status = "failed";
      agent.error = `${agent.error ? `${agent.error}; ` : ""}${
        error instanceof Error ? error.message : String(error)
      }`;
    }
  }
}

/* --------------------------- host dispatch ---------------------------- */

/** Split subtasks by target. A hostless subtask stays on the local path, unchanged. */
export function partitionSubtasks(subtasks: FleetSubtask[]): {
  local: FleetSubtask[];
  host: FleetSubtask[];
} {
  return {
    local: subtasks.filter((subtask) => !subtask.host),
    host: subtasks.filter((subtask) => Boolean(subtask.host)),
  };
}


/**
 * Dispatch one host-bound fleet task, and only that.
 *
 * A task whose host is gone is terminal as `lost`: it is never re-queued, never retried on
 * another host, and never quietly run locally instead. Work does not migrate.
 */
export async function dispatchHostTask(
  agent: FleetAgent,
  client: HostDispatchClient,
  timeoutMs?: number,
  dag?: { runtime: FleetDagRuntime; goalSlug: string },
): Promise<void> {
  const hostId = agent.subtask.host;
  if (!hostId) throw new Error("dispatchHostTask requires a subtask that names a host");
  agent.hostId = hostId;
  agent.status = "running";
  agent.startedAt = Date.now();

  if (dag?.runtime?.unreachableBoxes?.has(hostId)) {
    agent.status = "lost";
    agent.completedAt = Date.now();
    agent.lossReason = `HOST-UNREACHABLE: host '${hostId}' could not be measured at preflight`;
    agent.error = agent.lossReason;
    return;
  }

  if (dag?.runtime) {
    try {
      await claimWorkerLease(dag.runtime, agent, dag.goalSlug, hostId);
    } catch (error) {
      agent.status = "failed";
      agent.completedAt = Date.now();
      agent.error = error instanceof Error ? error.message : String(error);
      return;
    }
  }

  // A lost lease must stop the remote command, not just mark the task failed:
  // the box keeps running until its own timeout otherwise.
  const abort = new AbortController();
  if (dag?.runtime) dag.runtime.aborters?.set(agent.id, () => abort.abort());

  let grant: HostGrant;
  try {
    grant = await client.grant(hostId);
  } catch (error) {
    // No grant, no dispatch. The denial names the rule that refused.
    agent.status = "failed";
    agent.completedAt = Date.now();
    agent.error = (error as Error).message;
    if (dag?.runtime) await settleWorkerLease(dag.runtime, agent);
    return;
  }

  try {
    const base = agent.subtask.hostCommand ?? agent.subtask.task;
    const command =
      dag?.runtime && agent.dag
        ? leaseBoundCommand(base, {
            leaseId: agent.dag.leaseId ?? "",
            fenceToken: agent.dag.fenceToken ?? 0,
            did: agent.dag.did,
          })
        : base;
    const result = await client.dispatch(grant, command, timeoutMs, abort.signal);
    agent.output = result.stdout;
    if (abort.signal.aborted) {
      agent.status = "failed";
      agent.error = `${agent.error ? `${agent.error}; ` : ""}remote command aborted: lease lost`;
    } else if (result.exitCode === 0) {
      agent.status = "completed";
    } else {
      agent.status = "failed";
      agent.error = `host command exited ${String(result.exitCode)}: ${result.stderr}`.trim();
    }
  } catch (error) {
    const unreachable = error instanceof HostUnreachableError;
    agent.status = unreachable ? "lost" : "failed";
    agent.error = (error as Error).message;
    if (unreachable) agent.lossReason = (error as Error).message;
  } finally {
    agent.completedAt = Date.now();
    if (dag?.runtime) await settleWorkerLease(dag.runtime, agent);
  }
}

/** Run host-bound agents under the same bounded concurrency as local ones. */
async function runHostAgents(
  agents: FleetAgent[],
  client: HostDispatchClient,
  concurrency: number,
  timeoutMs: number,
  dag?: { runtime: FleetDagRuntime; goalSlug: string },
): Promise<void> {
  const queue = [...agents];
  const inflight = new Set<Promise<void>>();
  while (queue.length > 0 || inflight.size > 0) {
    while (inflight.size < Math.max(1, concurrency) && queue.length > 0) {
      const agent = queue.shift()!;
      const p = dispatchHostTask(agent, client, timeoutMs, dag).finally(() => {
        inflight.delete(p);
      });
      inflight.add(p);
    }
    if (inflight.size > 0) await Promise.race(inflight);
  }
}

/* --------------------------- internals ---------------------------- */

interface RunOptions {
  providers: ProviderRegistry;
  model: string;
  maxTurns: number;
  timeoutMs: number;
  concurrency: number;
  events: EventStream;
  signal: AbortSignal | undefined;
  verbose: boolean;
  onAgent: ((a: FleetAgent) => void) | undefined;
  scratchpad: ScratchpadHandle;
  ledgerScope: ReturnType<typeof fleetLedgerScope>;
  runId: string;
  goalSlug: string;
  fleetConfig: FleetConfig;
  allAgents: FleetAgent[];
  dag?: FleetDagRuntime;
}

async function runWithConcurrency(
  agents: FleetAgent[],
  opts: RunOptions,
): Promise<void> {
  const queue = [...agents];
  const inflight = new Set<Promise<void>>();
  while (queue.length > 0 || inflight.size > 0) {
    while (inflight.size < opts.concurrency && queue.length > 0) {
      if (opts.signal?.aborted) break; // don't start new agents after fleet cancel
      const agent = queue.shift()!;
      const p = runOneAgent(agent, opts).finally(() => {
        inflight.delete(p);
      });
      inflight.add(p);
    }
    if (inflight.size > 0) await Promise.race(inflight);
  }
}

// runOneAgent is ~100 lines — consider splitting into smaller helpers
// (e.g. setupAgentController, runAgentLoopWithHooks) once the event
// relay and ledger side-effects are stable enough to factor out.
async function runOneAgent(agent: FleetAgent, opts: RunOptions): Promise<void> {
  agent.status = "running";
  agent.startedAt = Date.now();
  opts.onAgent?.(agent);

  const sessionId = `fleet-${agent.id}-${Date.now().toString(36)}`;
  agent.sessionId = sessionId;

  if (opts.dag) {
    try {
      await claimWorkerLease(opts.dag, agent, opts.goalSlug);
    } catch (error) {
      agent.status = "failed";
      agent.error = error instanceof Error ? error.message : String(error);
      agent.completedAt = Date.now();
      opts.onAgent?.(agent);
      emitFleetEvent(opts.events, {
        type: "fleet_agent_end",
        agentId: agent.id,
        status: agent.status,
        error: agent.error,
        usage: agent.usage,
      });
      return;
    }
  }

  try {
    await runOneAgentBody(agent, opts, sessionId);
  } catch (err) {
    agent.status = "failed";
    agent.error = err instanceof Error ? err.message : String(err);
  } finally {
    agent.completedAt = Date.now();
    if (opts.dag) await settleWorkerLease(opts.dag, agent);
    opts.onAgent?.(agent);
    emitFleetEvent(opts.events, {
      type: "fleet_agent_end",
      agentId: agent.id,
      status: agent.status,
      error: agent.error,
      usage: agent.usage,
    });
  }
}

async function runOneAgentBody(
  agent: FleetAgent,
  opts: RunOptions,
  sessionId: string,
): Promise<void> {
  // Create a persistent session for crash-safe audit + resume.
  const sessions = createSessionStore();
  const fleetSession = await sessions.create(sessionId);
  void fleetSession.append({ type: "message", ts: new Date().toISOString(), message: { role: "user", content: agent.subtask.task } });

  emitFleetEvent(opts.events, {
    type: "fleet_agent_start",
    agentId: agent.id,
    subtask: agent.subtask,
    worktreePath: agent.worktreePath,
    branch: agent.branchName,
  });

  const controller = new AbortController();
  opts.dag?.aborters?.set(agent.id, () => controller.abort());
  const parentListener = () => {
    controller.abort();
  };
  opts.signal?.addEventListener("abort", parentListener, { once: true });
  const timer = setTimeout(() => {
    controller.abort();
  }, opts.timeoutMs);

  const registry = agentRegistry(agent.subtask, opts.scratchpad, agent.id);
  const sanitized = registry.sanitize({ descriptionLimit: 200 });
  const executor = createToolExecutor({
    registry,
    cwd: agent.worktreePath,
    sessionId,
  });

  // Ledger hook: auto-persists key findings after each turn.
  const ledgerHookRaw = createLedgerHook(agent.id, opts.ledgerScope);
  const ledgerHook = ledgerHookRaw as typeof ledgerHookRaw & {
    _state: { lastText: string };
  };

  // Per-agent local event stream — we relay into parent + collect usage.
  const localEvents = createEventStream();
  const unsubscribe = localEvents.subscribe((ev) => {
    opts.events.emit(ev);
    onLocalEvent(agent, ev, opts);
    // Feed last assistant text into the ledger hook.
    if (ev.type === "text_delta") ledgerHook._state.lastText += ev.delta;
    if (ev.type === "turn_end") {
      void writeFleetState(
        opts.runId,
        opts.goalSlug,
        opts.fleetConfig,
        opts.allAgents,
      ).catch(() => {});
    }
  });

  const messages: Message[] = [
    { role: "system", content: agentSystemPrompt(agent.subtask) },
    { role: "user", content: agent.subtask.task },
  ];

  try {
    const result = await runAgentLoop({
      sessionId,
      model: agent.subtask.model ?? opts.model,
      messages,
      tools: sanitized.definitions,
      maxTurns: opts.maxTurns,
      provider: opts.providers.forModel(agent.subtask.model ?? opts.model),
      toolExecutor: executor,
      events: localEvents,
      signal: controller.signal,
      hooks: ledgerHookRaw,
      session: fleetSession,
    });
    agent.transcript = result.messages;
    agent.stopReason = result.stopReason;
    agent.usage = result.usage;
    const lastAssistant = [...result.messages]
      .reverse()
      .find((m) => m.role === "assistant");
    agent.output = lastAssistant ? extractText(lastAssistant) : "";

    if (result.stopReason === "aborted") {
      if (agent.error?.startsWith("lease renewal failed")) {
        agent.status = "failed";
      } else {
        agent.status = "cancelled";
        agent.error =
          controller.signal.aborted && !opts.signal?.aborted
            ? `timeout after ${opts.timeoutMs}ms`
            : "cancelled";
      }
    } else if (result.stopReason === "error") {
      agent.status = "failed";
      agent.error = agent.error ?? "agent-loop reported error";
    } else {
      agent.status = "completed";
    }
  } catch (err) {
    agent.status = "failed";
    agent.error = err instanceof Error ? err.message : String(err);
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", parentListener);
    unsubscribe();
    localEvents.close();
  }
}

/* Per-event side effects: text accumulation + verbose mirroring. */
function onLocalEvent(
  agent: FleetAgent,
  ev: AgentEvent,
  opts: RunOptions,
): void {
  if (ev.type === "text_delta") {
    agent.output += ev.delta;
    agent.bytesWritten += ev.delta.length;
    if (opts.verbose) process.stderr.write(`[${agent.id}] ${ev.delta}`);
    emitFleetEvent(opts.events, {
      type: "fleet_agent_progress",
      agentId: agent.id,
      status: agent.status,
      bytes: agent.bytesWritten,
    });
  } else if (ev.type === "error") {
    agent.error = ev.message;
  } else if (ev.type === "usage") {
    agent.usage.inputTokens += ev.inputTokens;
    agent.usage.outputTokens += ev.outputTokens;
    agent.usage.cachedTokens += ev.cachedTokens ?? 0;
  } else if (ev.type === "tool_exec_end") {
    // Counting tool executions lets us distinguish "agent did real work"
    // from "agent emitted text claiming completion without calling
    // anything" — a common LLM failure mode that previously inflated
    // fleet success counts.
    agent.toolExecCount = (agent.toolExecCount ?? 0) + 1;
  }
}

function agentRegistry(
  subtask: FleetSubtask,
  scratchpad: ScratchpadHandle,
  agentId: string,
): ToolRegistry {
  const type: AgentType = subtask.type ?? "code";
  const allow = subtask.toolAllowlist ?? AGENT_TYPE_TOOLS[type];
  const allowSet = new Set(allow);
  const scoped = builtInTools.filter((t) =>
    allowSet.size === 0 ? true : allowSet.has(t.name),
  );
  // Always inject scratchpad tools — they're safe for all agent types.
  const [fleetNote, fleetRead] = createScratchpadTools(scratchpad, agentId);
  return createToolRegistry([...scoped, fleetNote, fleetRead]);
}

function agentSystemPrompt(subtask: FleetSubtask): string {
  const type = subtask.type ?? "code";
  const isCodeOrVerify = type === "code" || type === "verify";
  const toolMandate = isCodeOrVerify
    ? 'You MUST use the available tools (fs_write, fs_edit, shell, etc.) to make changes. Do NOT respond with text claiming you completed work — you have no effect on the filesystem unless you invoke a tool. After your tool calls, commit any new files with the shell tool (`shell git add <file> && shell git commit -m "<msg>"`) so the work shows up on your branch.'
    : "Use tools (fs_read, search_grep, etc.) to inspect the workspace. Respond with a short summary of what you found.";
  return `You are a fleet subagent focused on a single subtask.
Subtask: ${subtask.title}
Type: ${type}
Cwd: your assigned worktree (relative paths only — never write outside it).

${toolMandate}

You have two shared scratchpad tools: fleet_read (check early — see what other agents found) and fleet_note (record key discoveries for other agents). Use them.

When the subtask is genuinely complete, respond with a short one-line
summary of what you did — no apologies, no filler, no preamble.`;
}

function emitFleetEvent(events: EventStream, ev: FleetEvent): void {
  // Fleet events are cast onto the AgentEvent stream so parent UIs that
  // understand extended events can render them; ones that don't will
  // treat them as opaque custom events via the `type` field.
  events.emit(ev as unknown as AgentEvent);
}

function defaultModel(): string {
  return process.env["DIRGHA_MODEL"] ?? "minimaxai/minimax-m2.7";
}

function normalizeSubtask(s: FleetSubtask): FleetSubtask {
  return {
    id: slug(s.id),
    title: s.title.slice(0, 80),
    task: s.task,
    type: s.type ?? "code",
    model: s.model,
    toolAllowlist: s.toolAllowlist,
  };
}

/* ------------------------- template expansion --------------------- */

/**
 * Expand a named template into FleetSubtask[]. Each AgentSlot with count N
 * produces N subtasks titled "<templateName>-<type>-<i>" (1-indexed).
 * Throws with the list of valid names when the template is not found.
 */
function expandTemplate(templateName: string, goal: string): FleetSubtask[] {
  const tmpl = getTemplate(templateName);
  if (!tmpl) {
    throw new Error(
      `Unknown template "${templateName}". Valid names: ${listTemplateNames().join(", ")}.`,
    );
  }
  const out: FleetSubtask[] = [];
  for (const slot of tmpl.agents) {
    for (let i = 1; i <= slot.count; i++) {
      const suffix = slot.count > 1 ? `-${i}` : "";
      const id = slug(`${tmpl.name}-${slot.type}${suffix}`, 30);
      out.push({
        id,
        title: `${tmpl.name}-${slot.type}${suffix}`,
        task: goal,
        type: slot.type,
        toolAllowlist: slot.tools,
      });
    }
  }
  return out;
}

/* ------------------------- decomposition -------------------------- */

/**
 * Decompose a goal into subtasks via an LLM call. Single-shot; falls back
 * to a 1-element list ({ id:slug(goal), task:goal, type:'code' }) on any
 * error or unparseable response.
 */
export async function decomposeGoal(
  goal: string,
  model: string,
  providers: ProviderRegistry,
): Promise<FleetSubtask[]> {
  const provider = providers.forModel(model);
  const events: AgentEvent[] = [];
  const stream = provider.stream({
    model,
    messages: [
      { role: "system", content: DECOMPOSE_SYSTEM },
      {
        role: "user",
        content: `Goal: ${goal}\n\nDecompose into parallel subtasks as JSON.`,
      },
    ],
  });
  try {
    for await (const ev of stream) events.push(ev);
  } catch {
    return fallbackSubtask(goal);
  }

  const text = events
    .filter(
      (e): e is Extract<AgentEvent, { type: "text_delta" }> =>
        e.type === "text_delta",
    )
    .map((e) => e.delta)
    .join("");
  return parseSubtasks(text, goal);
}

function parseSubtasks(raw: string, goal: string): FleetSubtask[] {
  const match = /\{[\s\S]*"subtasks"[\s\S]*\}/m.exec(raw);
  if (!match) return fallbackSubtask(goal);

  const parsed = repairJSON(match[0]);
  if (!parsed || typeof parsed !== "object") return fallbackSubtask(goal);

  const raw2 = (parsed as { subtasks?: unknown }).subtasks;
  if (!Array.isArray(raw2) || raw2.length === 0) return fallbackSubtask(goal);

  const out: FleetSubtask[] = [];
  const seenIds = new Set<string>();
  for (const item of raw2.slice(0, 5)) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const baseId = typeof o.id === "string" ? o.id : `task-${out.length + 1}`;
    let id = slug(baseId, 30);
    while (seenIds.has(id)) id = `${id}-${out.length + 1}`;
    seenIds.add(id);
    const title =
      typeof o.title === "string"
        ? o.title.slice(0, 80)
        : typeof o.task === "string"
          ? o.task.slice(0, 80)
          : `Subtask ${out.length + 1}`;
    const task =
      typeof o.task === "string"
        ? o.task
        : typeof o.title === "string"
          ? o.title
          : goal;
    const type: AgentType = isAgentType(o.type) ? o.type : "code";
    out.push({ id, title, task, type });
  }
  return out.length > 0 ? out : fallbackSubtask(goal);
}

function isAgentType(v: unknown): v is AgentType {
  return (
    v === "explore" ||
    v === "plan" ||
    v === "verify" ||
    v === "code" ||
    v === "research" ||
    v === "custom"
  );
}

function fallbackSubtask(goal: string): FleetSubtask[] {
  return [
    {
      id: slug(goal) || "main",
      title: goal.slice(0, 80),
      task: goal,
      type: "code",
    },
  ];
}
