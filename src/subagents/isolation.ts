/**
 * Isolated sub-agent runtime.
 *
 * Each child runs the normal agent loop inside its own private workspace
 * (git worktree or temp copy), with an allowlisted environment, private
 * HOME/TMPDIR, private session store, and its own tool executor rooted at
 * that workspace. Children can be steered mid-run and cancelled by the
 * parent; cancelling a parent cancels every live child and cleans up all
 * of their workspaces.
 *
 * Report-back contract: every child resolves its `report` promise exactly
 * once with an `IsolatedChildReport` (status, output, transcript, usage,
 * stopReason, sessionId, workspace metadata, delivered steer messages).
 */

import { randomUUID } from "node:crypto";
import type {
  AgentHooks,
  Message,
  Provider,
  StopReason,
  ToolDefinition,
  UsageTotal,
} from "../kernel/types.js";
import type { SandboxPolicy } from "../tools/registry.js";
import type { Tool, ToolRegistry } from "../tools/registry.js";
import type { ProviderRegistry } from "../providers/index.js";
import type { Session } from "../context/session.js";
import { createEventStream, type EventStream } from "../kernel/event-stream.js";
import { runAgentLoop } from "../kernel/agent-loop.js";
import { extractText } from "../kernel/message.js";
import { createToolExecutor } from "../tools/exec.js";
import { createSessionStore } from "../context/session.js";
import { DEFAULT_SUBAGENT_TOOLS, type SubagentRequest } from "./delegator.js";
import {
  buildIsolatedEnvironment,
  createIsolatedWorkspace,
  type IsolatedWorkspace,
  type WorkspaceKind,
} from "./workspace.js";

export type IsolatedChildStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export interface IsolatedWorkspaceInfo {
  path: string;
  root: string;
  kind: WorkspaceKind;
  branch?: string;
  repoRoot?: string;
  baseCommit?: string;
  cleaned: boolean;
}

export interface IsolatedChildReport {
  contractVersion: 1;
  childId: string;
  parentSessionId: string;
  status: IsolatedChildStatus;
  output: string;
  usage: UsageTotal;
  transcript: Message[];
  stopReason: StopReason;
  sessionId: string;
  workspace: IsolatedWorkspaceInfo;
  steerDelivered: string[];
  error?: string;
  startedAt: number;
  completedAt: number;
}

export interface IsolatedSubagentRequest extends SubagentRequest {
  /** Keep the workspace after a successful run (arena needs this). */
  retainWorkspace?: boolean;
  /** Workspace isolation mode; defaults to auto (worktree, else copy). */
  workspaceMode?: "auto" | "worktree" | "copy";
  /** Optional per-child timeout; cancels the child and cleans its workspace. */
  timeoutMs?: number;
  /** Optional sandbox policy forwarded to the tool executor. */
  sandboxPolicy?: SandboxPolicy;
  /** Auto-approve approval-required tools (off by default). */
  autoApprove?: boolean;
  /** Arbitrary caller metadata echoed nowhere; reserved for future hooks. */
  metadata?: Record<string, unknown>;
}

export interface IsolatedRuntimeOptions {
  registry: ToolRegistry;
  providers?: ProviderRegistry;
  provider?: Provider;
  /** Optional per-child provider selector (wins over providers/provider). */
  providerFor?: (req: IsolatedSubagentRequest) => Provider;
  defaultModel: string;
  parentSessionId: string;
  /** Parent repo / directory that children are isolated from. */
  sourceDir: string;
  /** Parent temp root for child workspaces. Defaults to OS tmpdir. */
  workspaceRoot?: string;
  /** Maximum concurrently running children (default 3). */
  maxConcurrent?: number;
  /** Cancelling this signal cancels all children and cleans workspaces. */
  parentSignal?: AbortSignal;
  /** Optional event sink for child agent events (prefixed by childId? no). */
  events?: EventStream;
  /** Cleanup workspace automatically unless request.retainWorkspace is true. */
  cleanupOnExit?: boolean;
}

export interface IsolatedChildHandle {
  readonly childId: string;
  readonly status: IsolatedChildStatus;
  readonly workspace: IsolatedWorkspace | undefined;
  /** Queue a steer message for the next turn boundary. False if terminal. */
  steer(message: string): boolean;
  /** Request cancellation; resolves report after loop exits + cleanup. */
  cancel(reason?: string): void;
  /** Wait for the child to finish and its report to be produced. */
  readonly report: Promise<IsolatedChildReport>;
}

interface ChildState {
  id: string;
  req: IsolatedSubagentRequest;
  controller: AbortController;
  status: IsolatedChildStatus;
  workspace?: IsolatedWorkspace;
  steerQueue: string[];
  steerDelivered: string[];
  cancelReason?: string;
  startedAt: number;
  completedAt?: number;
  finished: boolean;
  started: boolean;
  handle?: IsolatedChildHandle;
  resolveReport?: (report: IsolatedChildReport) => void;
  reportPromise: Promise<IsolatedChildReport>;
}

const ZERO_USAGE = (): UsageTotal => ({
  inputTokens: 0,
  outputTokens: 0,
  cachedTokens: 0,
  costUsd: 0,
});

function emptyTranscript(req: IsolatedSubagentRequest): Message[] {
  const messages: Message[] = [];
  if (req.system) messages.push({ role: "system", content: req.system });
  messages.push({ role: "user", content: req.prompt });
  return messages;
}

function createScopedRegistry(tools: Map<string, Tool>): ToolRegistry {
  return {
    register() {
      throw new Error("scoped registry is read-only");
    },
    unregister() {
      return false;
    },
    has: (name: string) => tools.has(name),
    get: (name: string) => tools.get(name),
    list: () => [...tools.values()],
    sanitize(opts?: { descriptionLimit?: number }) {
      const limit = opts?.descriptionLimit ?? Number.POSITIVE_INFINITY;
      const definitions: ToolDefinition[] = [];
      const nameSet = new Set<string>();
      for (const tool of tools.values()) {
        const description =
          tool.description.length > limit
            ? `${tool.description.slice(0, limit - 3)}...`
            : tool.description;
        definitions.push({
          name: tool.name,
          description,
          inputSchema: tool.inputSchema,
        });
        nameSet.add(tool.name);
      }
      return { definitions, nameSet };
    },
  } as unknown as ToolRegistry;
}

export class IsolatedSubagentRuntime {
  private readonly maxConcurrent: number;
  private running = 0;
  private readonly queue: ChildState[] = [];
  private readonly active = new Map<string, ChildState>();
  private readonly allWorkspaces = new Map<string, IsolatedWorkspace>();
  private readonly parentAbortListener?: () => void;
  private disposed = false;

  constructor(private readonly opts: IsolatedRuntimeOptions) {
    this.maxConcurrent = Math.max(1, opts.maxConcurrent ?? 3);
    if (opts.parentSignal) {
      const onAbort = () => {
        void this.cancelAll("parent_cancelled");
      };
      if (opts.parentSignal.aborted) {
        this.disposed = true;
      } else {
        opts.parentSignal.addEventListener("abort", onAbort, { once: true });
        this.parentAbortListener = onAbort;
      }
    }
  }

  get childCount(): number {
    return this.active.size;
  }

  /**
   * Create a workspace, register the child, and schedule it under the
   * concurrency cap. The returned handle exposes status, steer, cancel, and
   * the report promise.
   */
  async spawn(req: IsolatedSubagentRequest): Promise<IsolatedChildHandle> {
    const childId = `sub-${randomUUID().slice(0, 8)}`;
    const controller = new AbortController();
    let resolveReport!: (report: IsolatedChildReport) => void;
    const reportPromise = new Promise<IsolatedChildReport>((resolve) => {
      resolveReport = resolve;
    });
    const state: ChildState = {
      id: childId,
      req,
      controller,
      status: "pending",
      steerQueue: [],
      steerDelivered: [],
      startedAt: 0,
      finished: false,
      started: false,
      resolveReport,
      reportPromise,
    };
    state.workspace = await createIsolatedWorkspace({
      id: childId,
      sourceDir: this.opts.sourceDir,
      mode: req.workspaceMode,
      workspaceRoot: this.opts.workspaceRoot,
    });
    this.allWorkspaces.set(childId, state.workspace);

    const handle: IsolatedChildHandle = {
      childId,
      get status() {
        return state.status;
      },
      get workspace() {
        return state.workspace;
      },
      steer: (message: string) => this.steerState(state, message),
      cancel: (reason?: string) => this.cancelState(state, reason ?? "cancelled"),
      report: reportPromise,
    };
    state.handle = handle;
    this.active.set(childId, state);

    if (this.disposed || this.opts.parentSignal?.aborted) {
      this.cancelState(state, "parent_cancelled");
      return handle;
    }

    this.queue.push(state);
    this.drain();
    return handle;
  }

  /** Queue a steer message for a running/pending child by id. */
  steer(childId: string, message: string): boolean {
    const state = this.active.get(childId);
    if (!state) return false;
    return this.steerState(state, message);
  }

  private steerState(state: ChildState, message: string): boolean {
    if (state.finished || state.controller.signal.aborted) return false;
    if (state.status !== "pending" && state.status !== "running") return false;
    const trimmed = message.trim();
    if (!trimmed) return false;
    state.steerQueue.push(trimmed);
    return true;
  }

  private cancelState(state: ChildState, reason: string): void {
    if (state.finished) return;
    if (!state.cancelReason) state.cancelReason = reason;
    if (!state.controller.signal.aborted) state.controller.abort(reason);
    if (!state.started) {
      // Queued or not yet started: finish immediately and clean the workspace.
      state.status = "cancelled";
      void this.finishCancelled(state);
    }
  }

  /** Cancel every live child and wait until all loops exit + clean up. */
  async cancelAll(reason = "cancelled"): Promise<void> {
    const states = [...this.active.values()];
    for (const state of states) this.cancelState(state, reason);
    await Promise.allSettled(states.map((s) => s.reportPromise));
  }

  /** Cancel live children and remove every workspace, including retained ones. */
  async cleanupAll(): Promise<void> {
    await this.cancelAll("cleanup");
    await Promise.allSettled(
      [...this.allWorkspaces.values()].map((ws) => ws.cleanup()),
    );
    if (this.parentAbortListener && this.opts.parentSignal) {
      this.opts.parentSignal.removeEventListener("abort", this.parentAbortListener);
    }
    this.allWorkspaces.clear();
  }

  /** Dispose alias: cancel live children and release the parent listener. */
  async dispose(): Promise<void> {
    await this.cleanupAll();
  }

  private drain(): void {
    while (this.running < this.maxConcurrent && this.queue.length > 0) {
      const state = this.queue.shift()!;
      if (state.finished) continue;
      if (state.controller.signal.aborted) {
        state.status = "cancelled";
        void this.finishCancelled(state);
        continue;
      }
      this.running++;
      state.started = true;
      state.status = "running";
      state.startedAt = Date.now();
      void this.runChild(state).finally(() => {
        this.running--;
        this.drain();
      });
    }
  }

  private async finishCancelled(state: ChildState): Promise<void> {
    const workspace = state.workspace!;
    const report: IsolatedChildReport = {
      contractVersion: 1,
      childId: state.id,
      parentSessionId: this.opts.parentSessionId,
      status: "cancelled",
      output: "",
      usage: ZERO_USAGE(),
      transcript: emptyTranscript(state.req),
      stopReason: "aborted",
      sessionId: `${this.opts.parentSessionId}-${state.id}`,
      workspace: workspaceInfo(workspace),
      steerDelivered: [...state.steerDelivered],
      error: state.cancelReason ?? "cancelled",
      startedAt: state.startedAt,
      completedAt: Date.now(),
    };
    await this.finish(state, report, true);
  }

  private async finish(
    state: ChildState,
    report: IsolatedChildReport,
    forceCleanup = false,
  ): Promise<void> {
    if (state.finished) return;
    state.finished = true;
    state.status = report.status;
    state.completedAt = report.completedAt;
    const shouldCleanup =
      forceCleanup ||
      report.status === "cancelled" ||
      (this.opts.cleanupOnExit ?? true) &&
        state.req.retainWorkspace !== true;
    if (state.workspace && shouldCleanup) {
      await state.workspace.cleanup();
      this.allWorkspaces.delete(state.id);
    }
    report.workspace = workspaceInfo(state.workspace!);
    this.active.delete(state.id);
    state.resolveReport?.(report);
  }

  private async runChild(state: ChildState): Promise<void> {
    const workspace = state.workspace!;
    const req = state.req;
    const sessionId = `${this.opts.parentSessionId}-${state.id}`;
    const env = buildIsolatedEnvironment(workspace);
    const events = createEventStream();
    const unsubscribeSink = this.opts.events
      ? events.subscribe((ev) => this.opts.events!.emit(ev))
      : undefined;

    const allowlist =
      req.toolAllowlist !== undefined
        ? new Set(req.toolAllowlist)
        : DEFAULT_SUBAGENT_TOOLS;
    const scoped = new Map<string, Tool>();
    for (const tool of this.opts.registry.list()) {
      if (allowlist.has(tool.name)) scoped.set(tool.name, tool);
    }
    const scopedRegistry = createScopedRegistry(scoped);
    const sanitized = scopedRegistry.sanitize({ descriptionLimit: 200 });
    const executor = createToolExecutor({
      registry: scopedRegistry,
      cwd: workspace.path,
      env,
      sessionId,
      sandboxPolicy: req.sandboxPolicy,
      autoApprove: req.autoApprove,
    });

    const sessions = createSessionStore({ directory: workspace.sessionDir });
    let subSession: Session | undefined;
    const messages = emptyTranscript(req);
    let timeout: ReturnType<typeof setTimeout> | undefined;

    try {
      subSession = await sessions.create(sessionId);
      void subSession.append({
        type: "message",
        ts: new Date().toISOString(),
        message: messages[messages.length - 1]!,
      });

      const resolvedModel = req.model ?? this.opts.defaultModel;
      const provider = this.opts.providerFor
        ? this.opts.providerFor(req)
        : this.opts.providers
          ? this.opts.providers.forModel(resolvedModel)
          : this.opts.provider!;
      if (!provider) throw new Error("no provider configured for isolated subagent");

      if (req.timeoutMs && req.timeoutMs > 0) {
        timeout = setTimeout(() => {
          this.cancelState(state, `timeout after ${req.timeoutMs}ms`);
        }, req.timeoutMs);
        timeout.unref?.();
      }

      const hooks: AgentHooks = {
        beforeTurn: async (_turnIndex, history) => {
          if (state.controller.signal.aborted) return "abort";
          while (state.steerQueue.length > 0) {
            const steer = state.steerQueue.shift()!;
            state.steerDelivered.push(steer);
            const msg: Message = { role: "user", content: `[steer] ${steer}` };
            history.push(msg);
            if (subSession) {
              await subSession.append({
                type: "message",
                ts: new Date().toISOString(),
                message: msg,
              });
            }
          }
          return "continue";
        },
      };

      const result = await runAgentLoop({
        sessionId,
        model: resolvedModel,
        messages,
        tools: sanitized.definitions,
        maxTurns: req.maxTurns ?? 6,
        provider,
        toolExecutor: executor,
        events,
        session: subSession,
        signal: state.controller.signal,
        hooks,
      });

      for (const msg of result.messages) {
        // Agent loop already appends through session; only ensure the final
        // transcript is complete for the report.
        void msg;
      }

      const lastAssistant = [...result.messages]
        .reverse()
        .find((m) => m.role === "assistant");
      let output = lastAssistant ? extractText(lastAssistant) : "";
      if (!lastAssistant && result.stopReason === "error") {
        const lastMsg = result.messages[result.messages.length - 1];
        output =
          lastMsg && lastMsg.role === "tool"
            ? `[sub-agent error] ${extractText(lastMsg).slice(0, 500)}`
            : `[sub-agent error] loop stopped with reason: ${result.stopReason}`;
      }

      const cancelled =
        state.controller.signal.aborted || result.stopReason === "aborted";
      let status: IsolatedChildStatus;
      let error: string | undefined;
      if (cancelled) {
        status = "cancelled";
        error = state.cancelReason ?? "cancelled";
      } else if (result.stopReason === "error") {
        status = "failed";
        error = "agent-loop reported error";
      } else {
        status = "completed";
      }

      const report: IsolatedChildReport = {
        contractVersion: 1,
        childId: state.id,
        parentSessionId: this.opts.parentSessionId,
        status,
        output,
        usage: result.usage,
        transcript: result.messages,
        stopReason: result.stopReason,
        sessionId,
        workspace: workspaceInfo(workspace),
        steerDelivered: [...state.steerDelivered],
        error,
        startedAt: state.startedAt,
        completedAt: Date.now(),
      };
      await this.finish(state, report, cancelled);
    } catch (err) {
      const cancelled = state.controller.signal.aborted;
      const report: IsolatedChildReport = {
        contractVersion: 1,
        childId: state.id,
        parentSessionId: this.opts.parentSessionId,
        status: cancelled ? "cancelled" : "failed",
        output: "",
        usage: ZERO_USAGE(),
        transcript: messages,
        stopReason: cancelled ? "aborted" : "error",
        sessionId,
        workspace: workspaceInfo(workspace),
        steerDelivered: [...state.steerDelivered],
        error: cancelled
          ? state.cancelReason ?? "cancelled"
          : err instanceof Error
            ? err.message
            : String(err),
        startedAt: state.startedAt,
        completedAt: Date.now(),
      };
      await this.finish(state, report, cancelled);
    } finally {
      if (timeout) clearTimeout(timeout);
      unsubscribeSink?.();
      events.close();
      try {
        subSession?.close();
      } catch {
        /* best effort */
      }
    }
  }
}

function workspaceInfo(workspace: IsolatedWorkspace): IsolatedWorkspaceInfo {
  return {
    path: workspace.path,
    root: workspace.root,
    kind: workspace.kind,
    branch: workspace.branch,
    repoRoot: workspace.repoRoot,
    baseCommit: workspace.baseCommit,
    cleaned: workspace.cleaned,
  };
}
