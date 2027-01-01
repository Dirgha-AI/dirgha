/**
 * Central tool executor used by the agent loop.
 *
 * Looks up the tool by name, validates input shape best-effort, runs
 * the tool's execute() under the caller's AbortSignal, and returns a
 * ToolResult. Tools themselves own their error handling; the executor
 * converts unexpected exceptions into a uniform error result.
 *
 * When an onProgress callback is provided, tools that emit streaming
 * progress push events back through the agent-loop event stream.
 */

import type { ToolCall, ToolResult, ToolExecutor, ToolErrorKind } from "../kernel/types.js";
import type {
  Tool,
  ToolContext,
  ToolRegistry,
  SandboxMode,
  SandboxPolicy,
} from "./registry.js";
import type { SandboxAdapter } from "../safety/sandbox/iface.js";
import { resolveSandboxPolicy } from "../safety/sandbox/policy.js";
import type { Runner } from "../runner/iface.js";
import { durableRunnerEnabled, getAgentRunner } from "../runner/agent-bridge.js";
import type {
  PermissionCheck,
  PermissionDecision,
  PermissionEngine,
} from "./permission.js";
import { safeEnvironment } from "../utils/env.js";
import { selectSandbox } from "../safety/sandbox/select.js";
import {
  createRuntimePermissionEngine,
  extractToolIntent,
  type RuntimeEnforceOptions,
} from "../safety/lokahi-runtime.js";
import type { GuardDecisionLog } from "../safety/guard/decision-log.js";
import {
  enforceRuntimePermissionDecision,
  RUNTIME_PERMISSION_MODULE,
  type RuntimeDecisionEnforceResult,
} from "../safety/guard/runtime-receipts.js";
import { translateToolCall } from "../safety/guard/adapters.js";
import { isReadOnlyMode, type Mode } from "../context/mode.js";
import { isMutatingToolCall } from "../context/mode-enforcement.js";
import {
  createDecisionAudit,
  recordFailClosed,
  type DecisionAudit,
  type DecisionAuditResolution,
} from "../safety/decision-audit.js";
import { resolveModulesConfig } from "../safety/modules-config.js";
import { canonicalizeJcs, sha256Hex } from "../safety/lokahi-crypto.js";
import { wrapLegacyResult, internalError } from './result-wrappers.js';
import { distillToolResult } from './distill.js';
import type { ActionContext, ModuleHost } from "../modules/index.js";
import type { SecretBroker } from "../safety/sandbox/secrets.js";
import {
  buildActionContext,
  executeGovernedAction,
  type ActionContextInput,
  type GovernedActionResult,
} from "../kernel/action-pipeline.js";

export type { ToolExecutor } from "../kernel/types.js";

/**
 * Per-tool deadline applied when a tool declares neither `timeoutMs` nor
 * `resolveTimeoutMs`. Without it a hung tool (an npx install, a stuck
 * network call) stalls the run until the loop-level abort signal, which
 * tools that spawn children never honour on their own.
 */
export const DEFAULT_TOOL_TIMEOUT_MS = 120_000;

export interface ToolExecutorOptions {
  registry: ToolRegistry;
  cwd: string;
  env?: Record<string, string>;
  sessionId: string;
  log?: ToolContext["log"];
  onProgress?: (toolId: string, message: string) => void;
  permission?: PermissionEngine;
  /**
   * Optional canonical Guard decision log. When the permission engine exposes
   * async `enforceCall`/`enforceCheck` methods, each executed call's verdict
   * is appended exactly once (and receipted when the log has a signer),
   * including builtin and MCP-bridged tools. Also forwarded to the auto-wired
   * runtime engine when no explicit `permission` is supplied. When omitted,
   * an explicit permission engine constructed with its own `guardLog` is
   * still respected for executor-level plan-mode blocks and synchronous
   * engines, so the engine never loses its receipt owner.
   */
  guardLog?: GuardDecisionLog;
  /** Execution mode; plan/verify/ask hard-deny mutating calls in the
   *  executor itself (defense in depth for direct executor callers). */
  executionMode?: Mode;
  /** Approval posture recorded in decision audit entries. */
  approvalMode?: "ask" | "auto-accept" | "yolo";
  /** Injectable permission-decision audit (defaults to events.jsonl). */
  decisionAudit?: DecisionAudit;
  /** Effective writable roots stamped onto tool contexts. */
  writableRoots?: string[];
  /** User-selected sandbox mode (config + /sandbox slash command).
   *  Defaults to "off" when omitted (backwards compatible). */
  autoApprove?: boolean;
  sandboxMode?: SandboxMode;
  /** Resolved sandbox policy (mode + network opt-in). Takes precedence
   *  over `sandboxMode`; fields left undefined fall back to
   *  DIRGHA_SANDBOX_MODE / DIRGHA_SANDBOX_NETWORK, then to the defaults
   *  (mode "off", network denied). When the resolved mode is enabled
   *  ("auto"/"strict"), spawning tools fail closed if no real platform
   *  sandbox is available — see src/safety/sandbox/policy.ts. */
  sandboxPolicy?: SandboxPolicy;
  /** Optional per-session secret broker (P3-12). When present, sandboxed
   *  commands receive brokered secrets only when granted to the call id. */
  secretBroker?: SecretBroker;
  /** Optional durable runner (UN7). When omitted and
   *  DIRGHA_DURABLE_RUNNER=1, the executor lazily creates the shared
   *  journal-backed runner; otherwise the existing path is unchanged. */
  runner?: Runner;
  /**
   * Optional promise that, when pending, defers the "not registered" error
   * until after it resolves. Used for lazy-loaded MCP servers: the first
   * tool call may arrive before MCP has finished loading; rather than
   * returning "not registered", the executor awaits the lazy-load promise
   * and retries the lookup once.
   */
  lazyLoadPromise?: Promise<void>;
  /** Optional governed-action host. Requires an actionContextBuilder. */
  moduleHost?: ModuleHost;
  /** Builds the exact action snapshot evaluated by the module host. */
  actionContextBuilder?: (call: ToolCall) => ActionContextInput;
}

function governedMetadata(result: GovernedActionResult): Record<string, unknown> {
  return {
    decision: result.decision,
    reasonCode: result.reasonCode,
    actionDigest: result.actionDigest,
    receiptInputs: result.receiptInputs,
    ...(result.afterAction && result.afterAction.failures.length > 0
      ? { afterActionFailures: result.afterAction.failures }
      : {}),
  };
}

type AsyncPermissionEngine = PermissionEngine & {
  enforceCall?: (
    call: ToolCall,
    opts?: RuntimeEnforceOptions,
  ) => Promise<RuntimeDecisionEnforceResult>;
  enforceCheck?: (
    req: PermissionCheck,
    opts?: RuntimeEnforceOptions,
  ) => Promise<RuntimeDecisionEnforceResult>;
};

function toolError(kind: ToolErrorKind, message: string, opts: { durationMs?: number; fatal_to_loop?: boolean; cause?: unknown } = {}): ToolResult {
  const r = internalError(kind, message);
  if (opts.durationMs !== undefined) r.durationMs = opts.durationMs;
  if (r.isError === true && r.error) {
    if (opts.fatal_to_loop !== undefined) r.error.fatal_to_loop = opts.fatal_to_loop;
    if (opts.cause !== undefined) r.error.cause = opts.cause;
  }
  return r;
}

export function createToolExecutor(opts: ToolExecutorOptions): ToolExecutor {
  if (opts.moduleHost !== undefined && opts.actionContextBuilder === undefined) {
    throw new Error("moduleHost requires an actionContextBuilder");
  }
  const moduleHost = opts.moduleHost;
  const actionContextBuilder = opts.actionContextBuilder;
  const env = opts.env ?? safeEnvironment();

  // Defense-in-depth: if the caller did not inject a PermissionEngine explicitly
  // but an enterprise Org Policy Lock or DIRGHA_LOKAHI_MODE env override is active,
  // auto-wire the runtime Lokahi engine so no entry point can bypass org policy.
  let permission = opts.permission;
  if (!permission) {
    const resolved = resolveModulesConfig();
    if (
      opts.guardLog !== undefined ||
      resolved.orgLocked ||
      resolved.modules.lokahi.mode !== "off" ||
      resolved.modules.arniko.enabled ||
      !resolved.modules.gpuMarket.enabled ||
      (resolved.modules.gpuMarket.allowedJurisdictions?.length ?? 0) > 0
    ) {
      permission = createRuntimePermissionEngine({
        cwd: opts.cwd,
        modules: resolved.modules,
        ...(opts.executionMode !== undefined
          ? { executionMode: opts.executionMode }
          : {}),
        ...(opts.guardLog !== undefined ? { guardLog: opts.guardLog } : {}),
        onAdvisory: (msg) => {
          opts.log?.("warn", msg);
        },
      });
    }
  }

  // Resolve the sandbox policy once per executor: an engine-declared
  // requirement first, then explicit policy > explicit mode >
  // DIRGHA_SANDBOX_MODE/DIRGHA_SANDBOX_NETWORK > default (off, network
  // denied). A permission engine may declare the sandbox policy its calls
  // require (the headless engine declares strict + network denied: the OS
  // sandbox is the boundary, the string checks are only a deterrent). That
  // requirement is forced: caller options and DIRGHA_SANDBOX_* can narrow
  // the sandbox but never switch it off for an engine that demands it.
  const engineSandbox = (
    permission as { shellSandbox?: SandboxPolicy } | undefined
  )?.shellSandbox;
  const sandboxPolicy = engineSandbox
    ? resolveSandboxPolicy({
        mode: engineSandbox.mode,
        networkAllowed: engineSandbox.networkAllowed,
        env: {},
      })
    : resolveSandboxPolicy({
        mode: opts.sandboxPolicy?.mode ?? opts.sandboxMode,
        networkAllowed: opts.sandboxPolicy?.networkAllowed,
        env: process.env,
      });

  // Resolve the platform sandbox adapter once per executor instance.
  // Falls back to null if selectSandbox throws (unsupported platform or
  // misconfigured DIRGHA_SANDBOX override). Tools receive the adapter via
  // ToolContext.sandbox and may opt in to sandbox execution.
  let sandboxPromise: Promise<SandboxAdapter | null>;
  try {
    sandboxPromise = selectSandbox().catch(() => null);
  } catch {
    sandboxPromise = Promise.resolve(null);
  }

  // The executor is the single receipt owner for executor-level plan-mode
  // blocks and for synchronous engines that cannot receipt themselves. An
  // explicit `permission` constructed with its own `guardLog` must not lose
  // its receipts just because the executor was not handed the same log.
  const guardLog =
    opts.guardLog ??
    (permission as { guardLog?: GuardDecisionLog } | undefined)?.guardLog;

  const executionMode = opts.executionMode;
  const decisionAudit = opts.decisionAudit ?? createDecisionAudit();
  const writableRoots = opts.writableRoots ?? [opts.cwd];
  const approvalMode =
    opts.approvalMode ?? (opts.autoApprove === true ? "yolo" : "ask");

  const planBlocked = (call: ToolCall): PermissionDecision => ({
    allowed: false,
    requiresApproval: false,
    reason: `plan_mode: Mode is ${String(executionMode).toUpperCase()} — '${call.name}' is a write tool and is blocked. Switch to ACT mode to execute (slash: /mode act).`,
    ruleIds: [`mode-${String(executionMode)}`],
  });

  const isPlanBlocked = (call: ToolCall): boolean =>
    executionMode !== undefined &&
    isReadOnlyMode(executionMode) &&
    isMutatingToolCall(call);

  const checkPermission = (call: ToolCall): PermissionDecision => {
    if (isPlanBlocked(call)) {
      return planBlocked(call);
    }
    if (!permission) {
      return { allowed: true, reason: "no permission engine configured", requiresApproval: false };
    }
    return permission.checkCall
      ? permission.checkCall(call)
      : permission.check(extractToolIntent(call, opts.cwd).check);
  };

  /**
   * Execute-time permission evaluation. Prefers the runtime engine's async
   * `enforce*` path so the verdict is receipted exactly once when the engine
   * was created with a `guardLog`. Engines that only implement the sync
   * `PermissionEngine` interface keep the existing `checkCall`/`check`
   * behaviour. Plan-mode blocks are receipted directly when the executor owns
   * a `guardLog` or the explicit engine was constructed with one.
   */
  const evaluateForExecute = async (
    call: ToolCall,
    startedAt: number,
  ): Promise<PermissionDecision> => {
    if (isPlanBlocked(call)) {
      const decision = planBlocked(call);
      if (guardLog === undefined) return decision;
      const outcome = await enforceRuntimePermissionDecision({
        decision,
        call: translateToolCall(call, opts.cwd),
        module: RUNTIME_PERMISSION_MODULE,
        log: guardLog,
        sessionId: opts.sessionId,
        ...(call.id !== undefined ? { callId: call.id } : {}),
        latencyMs: Date.now() - startedAt,
        mode: executionMode ?? "act",
        approvalMode,
        resolution: "plan_mode",
      });
      return outcome.decision;
    }
    if (!permission) {
      return {
        allowed: true,
        reason: "no permission engine configured",
        requiresApproval: false,
      };
    }
    const engine = permission as AsyncPermissionEngine;
    const enforceOpts: RuntimeEnforceOptions = {
      sessionId: opts.sessionId,
      ...(call.id !== undefined ? { callId: call.id } : {}),
      latencyMs: Date.now() - startedAt,
      mode: executionMode ?? "act",
      approvalMode,
    };
    if (typeof engine.enforceCall === "function") {
      const outcome = await engine.enforceCall(call, enforceOpts);
      return outcome.decision;
    }
    if (typeof engine.enforceCheck === "function") {
      const req = extractToolIntent(call, opts.cwd).check;
      const outcome = await engine.enforceCheck(req, enforceOpts);
      return outcome.decision;
    }
    const decision = checkPermission(call);
    if (guardLog === undefined) return decision;
    const outcome = await enforceRuntimePermissionDecision({
      decision,
      call: translateToolCall(call, opts.cwd),
      module: RUNTIME_PERMISSION_MODULE,
      log: guardLog,
      sessionId: opts.sessionId,
      ...(call.id !== undefined ? { callId: call.id } : {}),
      latencyMs: Date.now() - startedAt,
      mode: executionMode ?? "act",
      approvalMode,
    });
    return outcome.decision;
  };

  return {
    checkPermission,
    async execute(call: ToolCall, signal: AbortSignal, approval?: { permissionApproved?: boolean }): Promise<ToolResult> {
      let tool = opts.registry.get(call.name);
      if (!tool && opts.lazyLoadPromise) {
        // MCP servers may still be loading — wait for the lazy-load to
        // finish, then retry the lookup once before giving up.
        await opts.lazyLoadPromise;
        tool = opts.registry.get(call.name);
      }
      if (!tool) {
        const available = opts.registry.list().map((t: Tool) => t.name);
        const suggestions = closestMatches(call.name, available, 3);
        return toolError('tool_not_found', `Tool "${call.name}" is not registered. ${available.length} tools available. ${suggestions.length > 0 ? 'Did you mean: ' + suggestions.join(', ') + '?' : 'Use the tool registry list to see what is callable.'}`);
      }
      const startedDecisionAt = Date.now();
      const decision = await evaluateForExecute(call, startedDecisionAt);
      const intent = extractToolIntent(call, opts.cwd);
      const planDenied =
        decision.ruleIds?.some((id) => id.startsWith("mode-")) === true ||
        decision.reason.startsWith("plan_mode:");
      const approvedViaBypass =
        decision.requiresApproval &&
        (opts.autoApprove === true || approval?.permissionApproved === true);
      const auditDecision: "allow" | "ask" | "deny" = !decision.allowed
        ? "deny"
        : decision.requiresApproval && !approvedViaBypass
          ? "ask"
          : "allow";
      const resolution: DecisionAuditResolution = planDenied
        ? "plan_mode"
        : !decision.allowed
          ? "hard_deny"
          : approvedViaBypass
            ? opts.autoApprove === true
              ? approvalMode === "yolo"
                ? "yolo"
                : "auto_accept"
              : "prompt"
            : "policy";
      const auditResult = await recordFailClosed(decisionAudit, {
        kind: "permission_decision",
        sessionId: opts.sessionId,
        callId: call.id,
        tool: call.name,
        action: intent.check.action,
        resource: intent.check.target,
        decision: auditDecision,
        resolution,
        ruleIds: decision.ruleIds ?? [],
        mode: executionMode ?? "act",
        approvalMode,
        sandbox: {
          mode: sandboxPolicy.mode,
          networkAllowed: sandboxPolicy.networkAllowed,
        },
        writableRoots,
        latencyMs: Date.now() - startedDecisionAt,
        reason: decision.reason,
      });
      if (!auditResult.ok && decision.allowed) {
        return toolError(
          'permission',
          `Permission denied: audit_unavailable: ${auditResult.error ?? "audit write failed"}`,
        );
      }
      if (!decision.allowed) {
        return toolError('permission', `Permission denied: ${decision.reason}`);
      }
      if (decision.requiresApproval && !opts.autoApprove && !approval?.permissionApproved) {
        return toolError('permission', `Approval required: ${decision.reason}`);
      }
      const sandbox = await sandboxPromise;
      const runner =
        opts.runner ??
        (durableRunnerEnabled()
          ? await getAgentRunner({ workspaceRoot: opts.cwd, policy: sandboxPolicy })
          : undefined);
      const ctx: ToolContext = {
        cwd: opts.cwd,
        env,
        sessionId: opts.sessionId,
        signal,
        sandbox,
        sandboxMode: sandboxPolicy.mode,
        sandboxPolicy,
        ...(opts.secretBroker ? { secretBroker: opts.secretBroker } : {}),
        invocationId: call.id,
        ...(runner ? { runner } : {}),
        autoApprove: opts.autoApprove,
        writableRoots,
        log: opts.log,
        onProgress: opts.onProgress
          ? (msg: string) => opts.onProgress!(call.id, msg)
          : undefined,
      };
      try {
        if (moduleHost) {
          let action: ActionContext;
          try {
            const actionInput = { ...actionContextBuilder!(call) };
            const argumentsDigest = `sha256:${sha256Hex(canonicalizeJcs(call.input))}`;
            action = buildActionContext({
              ...actionInput,
              argumentsDigest,
              arguments: call.input,
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return toolError(
              'malformed_input',
              `Invalid action context for tool "${call.name}": ${msg}`,
              { cause: err },
            );
          }

          let executionResult: ToolResult | undefined;
          const governed = await executeGovernedAction(
            action,
            moduleHost,
            async (_approvedContext) => {
              executionResult = await runTool(
                tool,
                call.input,
                ctx,
                call.id,
              );
              return executionResult;
            },
          );
          const metadata = governedMetadata(governed);
          if (governed.decision !== "ALLOW") {
            const refusal = toolError(
              governed.decision === "INDETERMINATE" ? 'internal' : 'permission',
              `Governed action ${governed.decision}: ${governed.reasonCode}`,
            );
            refusal.metadata = metadata;
            return refusal;
          }

          const result = executionResult ?? toolError(
            'internal',
            governed.outcome.error?.message ?? `Governed action ${governed.outcome.status}`,
          );
          result.metadata = { ...result.metadata, ...metadata };
          return result;
        }
        return await runTool(tool, call.input, ctx, call.id);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return toolError('internal', `Tool "${call.name}" failed: ${msg}`, { cause: err });
      }
    },
  };
}

async function runTool(
  tool: Tool,
  input: unknown,
  ctx: ToolContext,
  callId?: string,
): Promise<ToolResult> {
  const started = Date.now();
  const deadlineMs = tool.resolveTimeoutMs?.(input) ?? tool.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;

  // Link caller AbortSignal to a per-call AbortController so that tool timeouts
  // also abort underlying child processes / HTTP requests cleanly.
  const cancellation = (kind: 'aborted' | 'timeout', message: string, cause?: unknown): ToolResult => {
    const fatal = kind === 'aborted';
    const result = toolError(kind, message, {
      durationMs: Date.now() - started,
      fatal_to_loop: fatal,
      cause,
    });
    // A tool's own deadline is an ordinary per-tool failure for the model to
    // observe. Only cancellation by the run-owned signal is fatal to the run.
    result.metadata = { aborted: fatal, fatal_to_loop: fatal };
    return result;
  };
  if (ctx.signal?.aborted) {
    return cancellation('aborted', `Tool "${tool.name}" aborted before start.`);
  }
  const callAbort = new AbortController();
  let abortRequested = false;
  const forwardAbort = () => {
    abortRequested = true;
    callAbort.abort();
  };
  ctx.signal?.addEventListener("abort", forwardAbort, { once: true });
  const effectiveCtx: ToolContext = {
    ...ctx,
    signal: callAbort.signal,
  };

  // Cooperative cancellation is awaited, not raced against an already
  // resolved result. The grace covers shell's own 2s termination timeout;
  // shims may override it for focused executor tests.
  const configuredGrace = Number(process.env.DIRGHA_ABORT_SETTLE_MS);
  const settleMs = Number.isFinite(configuredGrace) && configuredGrace > 0
    ? configuredGrace
    : 2_500;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let resolveLate: (result: ToolResult) => void = () => {};
  const late = new Promise<ToolResult>((resolve) => { resolveLate = resolve; });
  const beginSettlement = () => {
    if (settleTimer !== undefined) return;
    const kind = abortRequested || !timedOut ? 'aborted' : 'timeout';
    const message = kind === 'timeout'
      ? `Tool "${tool.name}" did not settle after its ${deadlineMs}ms timeout.`
      : `Tool "${tool.name}" did not settle within ${settleMs}ms of cancellation.`;
    const failure = cancellation(kind, message);
    settleTimer = setTimeout(() => resolveLate(failure), settleMs);
  };
  callAbort.signal.addEventListener("abort", beginSettlement, { once: true });

  try {
    const deadline = deadlineMs > 0
      ? setTimeout(() => { timedOut = true; callAbort.abort(); }, deadlineMs)
      : undefined;
    try {
      const raw = await Promise.race([tool.execute(input, effectiveCtx), late]);
      const durationMs = raw.durationMs ?? Date.now() - started;
      const localDeadlineAbort = timedOut && !abortRequested && raw.isError === true &&
        raw.error?.kind === 'aborted';
      const result = (raw.isError === false && (callAbort.signal.aborted || abortRequested)) || localDeadlineAbort
        ? cancellation(
            abortRequested || !timedOut ? 'aborted' : 'timeout',
            abortRequested || !timedOut
              ? `Tool "${tool.name}" aborted by user (signal).`
              : `Tool "${tool.name}" timed out after ${deadlineMs}ms.`,
          )
        : raw;
      const wrapped = wrapLegacyResult(result, 'external');
      wrapped.durationMs = durationMs;
      if (abortRequested && wrapped.isError) {
        wrapped.metadata = { ...wrapped.metadata, aborted: true, fatal_to_loop: true };
        if (wrapped.error) wrapped.error.fatal_to_loop = true;
      }
      return distillToolResult(wrapped, callId);
    } finally {
      if (deadline !== undefined) clearTimeout(deadline);
      if (settleTimer !== undefined) clearTimeout(settleTimer);
      callAbort.signal.removeEventListener("abort", beginSettlement);
      ctx.signal?.removeEventListener("abort", forwardAbort);
    }
  } catch (error) {
    if (!callAbort.signal.aborted) throw error;
    const message = error instanceof Error ? error.message : String(error);
    return cancellation(abortRequested || !timedOut ? 'aborted' : 'timeout', message, error);
  }
}

function closestMatches(needle: string, haystack: string[], k: number): string[] {
  // Simple Levenshtein-distance approximation with prefix fallback.
  const distance = (a: string, b: string): number => {
    if (a.length < b.length) [a, b] = [b, a];
    return a.split('').reduce((acc, c, i) => acc + (c !== b[i] ? 1 : 0), 0);
  };
  return haystack
    .filter(h => h.startsWith(needle.slice(0, 3)) || distance(needle, h) <= 2)
    .sort((a, b) => distance(needle, a) - distance(needle, b))
    .slice(0, k);
}
