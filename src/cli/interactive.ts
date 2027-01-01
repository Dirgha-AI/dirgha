/**
 * Interactive REPL. A thin readline loop that routes user input either
 * to the agent loop (regular prompts) or to the slash registry
 * (commands starting with /). Streaming output is rendered via the TUI
 * renderer subscribed to the shared event stream.
 */

import { randomUUID } from "node:crypto";
import { parseBangCommand, runBangCommand } from "./bang-shell.js";
import { drainBackgroundShellNotifications } from "../tools/shell-bg.js";
import { drainSubagentReports } from "../subagents/reports.js";
import { registerSession, closeSession } from "../state/index.js";
import { createInterface, emitKeypressEvents } from "node:readline";

/** Prompt only while the readline interface is open; a turn can finish after EOF closed it. */
function promptIfOpen(rl: ReturnType<typeof createInterface>): void {
  try {
    rl.prompt();
  } catch {
    // Closed between the turn ending and the next prompt; nothing to prompt.
  }
}
import type { Message, UsageTotal, Provider, ApprovalBus } from "../kernel/types.js";
import { createEventStream } from "../kernel/event-stream.js";
import { TurnDiffTracker } from "../diff/last-turn.js";
import { appendAudit } from "../audit/writer.js";
import { runAgentLoop } from "../kernel/agent-loop.js";
import type { ProviderRegistry } from "../providers/index.js";
import type { ToolRegistry } from "../tools/registry.js";
import { createToolExecutor } from "../tools/exec.js";
import { createRuntimePermissionEngine } from "../safety/lokahi-runtime.js";
import { createDefaultGuardDecisionLog } from "../safety/guard/default-log.js";
import type { GuardDecisionLog } from "../safety/guard/decision-log.js";
import { resolveSandboxPolicy } from "../safety/sandbox/policy.js";
import { renderStreamingEvents } from "../tui/renderer.js";
import { createPlainRenderer, isPlainMode, PLAIN_KEYBOARD_HINTS } from "../tui/plain.js";
import { renderStatusBar } from "../tui/status-bar.js";
import { createUsageMeter } from "../tui/usage-meter.js";
import { createNotificationSound } from "../tui/notification-sound.js";
import { getTheme, noColour, style, type Theme, type ThemeName } from "../tui/theme.js";
import { createTuiApprovalBus } from "../tui/approval.js";
import { tuiApprovalsFromConfig } from "../tui/approval-quorum-config.js";
import type { SessionStore, Session } from "../context/session.js";
import { recordTurnCheckpoint } from "../context/workspace-checkpoints.js";
import {
  compactionConfigFields,
  maybeCompact,
  manualCompact,
} from "../context/compaction.js";
import { createModeAwareApprovalBus } from "../safety/permission-modes.js";
import { ProgressLedgerTracker } from "../context/progress-ledger.js";
import { compactionBudgetFor, contextWindowFor } from "../intelligence/prices.js";
import { resolveRoleModel } from "../intelligence/role-models.js";
import { appendStepCost } from "../intelligence/cost-ledger.js";
import { persistModelSwitch } from "../context/model-switch.js";
import { buildModelCatalogue } from "../intelligence/model-catalogue.js";
import { readRecentModelsSync, recordRecentModel } from "../intelligence/recent-models.js";
import { runModelPickerDetached } from "./model-picker.js";
import { buildAgentHooksFromConfig } from "../hooks/config-bridge.js";
import { enforceMode, composeHooks } from "../context/mode-enforcement.js";
import {
  createDefaultSlashRegistry,
  registerBuiltinSlashCommands,
  type SlashContext,
} from "./slash.js";
import { renderCoreReplHelp } from "./slash/core-help.js";
import {
  compactedViewWithoutSystem,
  formatCompactionNotice,
  mergeCompactedTurnHistory,
} from "./repl-context.js";
import type { DirghaConfig } from "./config.js";
import {
  loadToken,
  migrateLegacyAuth,
  type Token,
} from "../integrations/device-auth.js";
import { resolveMode, type Mode } from "../context/mode.js";
import { loadProjectPrimer, composeSystemPrompt } from "../context/primer.js";
import { renderLspContext } from "../lsp/index.js";
import {
  loadAutoMemoryContext,
  makeTurnMemoryNote,
  recordAutoMemory,
} from "../context/auto-memory.js";
import { queryKb } from "../context/kb-query.js";
import { ledgerScope, renderLedgerContext } from "../context/ledger.js";
import { probeGitState, renderGitState } from "../context/git-state.js";
import { loadSoul } from "../context/soul.js";
import { modePreamble } from "../context/mode.js";
import { isAutoApprove } from "../context/mode.js";
import { createErrorClassifier } from "../intelligence/error-classifier.js";
import { SubagentDelegator } from "../subagents/delegator.js";
import { LoopDetector } from "../subagents/loop-detector.js";
import { LoopScheduler } from "./loop.js";
import {
  collectNotificationSecrets,
  createDesktopNotificationSink,
  createNotificationService,
  createTerminalNotificationSink,
  notifyApprovalBus,
  notifyOnAgentEvents,
} from "../tui/notifications.js";

export interface InteractiveOptions {
  registry: ToolRegistry;
  providers: ProviderRegistry;
  sessions: SessionStore;
  config: DirghaConfig;
  cwd: string;
  /** Workspace roots from the primary cwd plus `--add-dir`. */
  writableRoots?: string[];
  /** Additional `--add-dir` roots for permission checks. */
  extraRoots?: string[];
  systemPrompt?: string;
  initialMessages?: Message[];
  taskDelegatorRef?: { current: InstanceType<typeof SubagentDelegator> | null };
  /** Shared Guard decision log; defaults to the product entry-point log. */
  guardLog?: GuardDecisionLog;
}

export async function runInteractive(opts: InteractiveOptions): Promise<void> {
  const guardLog = opts.guardLog ?? createDefaultGuardDecisionLog();
  const sessionId = randomUUID();
let activeSessionId: string = sessionId;
  let activeSession: Session = await opts.sessions.create(sessionId);
  const progressLedger = await ProgressLedgerTracker.open({ sessionId });
  // Register in unified state index (fire-and-forget, never blocks).
  void registerSession(sessionId, opts.config.model);
  if (opts.taskDelegatorRef) {
    opts.taskDelegatorRef.current = new SubagentDelegator({
      registry: opts.registry,
      providers: opts.providers,
      defaultModel: opts.config.model,
      cwd: opts.cwd,
      parentSessionId: sessionId,
    });
  }
  const events = createEventStream();
  const slash = createDefaultSlashRegistry();
  await registerBuiltinSlashCommands(slash);
  const notificationService = createNotificationService({
    config: opts.config.notifications,
    secrets: collectNotificationSecrets(),
    sinks: [
      createTerminalNotificationSink({
        write: (chunk) => {
          process.stdout.write(chunk);
        },
        isTTY: process.stdout.isTTY === true,
      }),
      createDesktopNotificationSink(),
    ],
  });
  const approvals = tuiApprovalsFromConfig(opts.config, opts.cwd);
  const approvalBus = createModeAwareApprovalBus({
    getMode: () => currentMode,
    override: opts.config.permissionMode,
    inner: notifyApprovalBus(
      createTuiApprovalBus(new Set(opts.config.autoApproveTools), {
        sound: createNotificationSound({ enabled: opts.config.soundAlerts === true }),
        ...(approvals ? { approvals } : {}),
      }),
      notificationService,
    ),
    cwd: opts.cwd,
    onWarning: (msg) => process.stderr.write(`\n${msg}\n`),
    audit: (entry) => {
      void appendAudit({
        kind: entry.kind,
        actor: sessionId,
        summary: `${entry.mode} ${entry.tool} ${entry.decision} (${entry.ruleClass})`,
        mode: entry.mode,
        tool: entry.tool,
        action: entry.action,
        target: entry.target,
        ruleClass: entry.ruleClass,
        decision: entry.decision,
        reason: entry.reason,
        ts: entry.ts,
      });
    },
  });
  notifyOnAgentEvents(events, notificationService);
  const plain = isPlainMode(opts.config);
  const render = plain
    ? createPlainRenderer({ showThinking: opts.config.showThinking })
    : renderStreamingEvents({ showThinking: opts.config.showThinking });

  events.subscribe(render);

  const turnDiffTracker = new TurnDiffTracker();
  events.subscribe((ev) => {
    if (ev.type === "agent_start") {
      turnDiffTracker.beginTurn();
    } else if (ev.type === "tool_exec_end") {
      turnDiffTracker.record(ev.metadata);
    } else if (ev.type === "agent_end") {
      turnDiffTracker.endTurn();
    }
  });

  let currentModel = opts.config.model;
  let isProcessing = false;

  // Audit writer: produces entries the `dirgha audit` reader can show.
  // Same shape as the one-shot path in cli/main.ts — kept inline so the
  // closure can read currentModel for accurate model attribution.
  events.subscribe((ev) => {
    if (ev.type === "tool_exec_end") {
      void appendAudit({
        kind: "tool",
        actor: sessionId,
        summary: `${ev.id} ${ev.isError ? "error" : "done"} ${ev.durationMs}ms`,
        toolId: ev.id,
        isError: ev.isError,
        durationMs: ev.durationMs,
      });
    } else if (ev.type === "agent_end") {
      void appendAudit({
        kind: "turn-end",
        actor: sessionId,
        summary: `model=${currentModel} stop=${ev.stopReason} in=${ev.usage.inputTokens} out=${ev.usage.outputTokens}`,
        model: currentModel,
        stopReason: ev.stopReason,
        usage: ev.usage,
      });
    } else if (ev.type === "error") {
      void appendAudit({
        kind: "error",
        actor: sessionId,
        summary: ev.message,
      });
    }
  });
  let currentMode: Mode = await resolveMode();
  // A persisted YOLO mode counts as the session opt-in: confirm it once so
  // the permission controller allows calls, and surface the warning.
  if (currentMode === "yolo") approvalBus.controller.confirmYolo();
  let currentThemeName: ThemeName =
    (opts.config.theme as ThemeName | undefined) ?? "readable";
  let currentTheme: Theme = plain ? noColour() : getTheme(currentThemeName);
  let currentSandboxMode: "off" | "auto" | "strict" = opts.config.sandbox ?? "off";
  // /loop scheduler is created after handleLine is defined (it re-enters the
  // REPL); prompts that arrive mid-turn are queued and drained in the finally.
  let loopScheduler: LoopScheduler | null = null;
  const pendingLoopPrompts: string[] = [];

  const initial: Message[] = [...(opts.initialMessages ?? [])];
  // System prompt is rebuilt per turn below so mode changes apply live.
  const history: Message[] = [...initial];

  // Manual `/compact` path: same contract as automatic compaction
  // (system prompt + tool schema digest + anchored progress ledger).
  const compactHistory = async (): Promise<string> => {
    if (history.length === 0) return "Nothing to compact.";
    const provider = opts.providers.forModel(currentModel);
    const sanitized = opts.registry.sanitize({ descriptionLimit: 200 });
    const result = await manualCompact(
      history,
      {
        ...compactionBudgetFor(currentModel),
        ...compactionConfigFields(opts.config.compaction),
        preserveLastTurns: opts.config.compaction.preserveLastTurns,
        summarizer: provider,
        summaryModel: opts.config.summaryModel,
        ledger: progressLedger.snapshot(),
        tools: sanitized.definitions,
      },
      activeSession,
    );
    if (!result.compacted) {
      return "Nothing to compact (history is already within the preserved tail).";
    }
    history.length = 0;
    history.push(...result.messages);
    return `compacted ${result.tokensBefore} → ${result.tokensAfter} tokens (saved ~${result.tokensSaved})`;
  };
  const totals: UsageTotal = {
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    costUsd: 0,
  };
  const stepStats = { steps: 0, unknownCostSteps: 0 };
  // Per-step cost ledger: the agent loop emits `step_cost` with the actual
  // provider/model (including role-model overrides), token usage, and honest
  // pricing status. Session usage entries are written from the same event so
  // totals and ledger reconcile.
  events.subscribe(async (ev) => {
    if (ev.type === "step_cost") {
      stepStats.steps += 1;
      if (ev.costUsd === null) stepStats.unknownCostSteps += 1;
      totals.inputTokens += ev.inputTokens;
      totals.outputTokens += ev.outputTokens;
      totals.cachedTokens += ev.cachedTokens;
      totals.costUsd += ev.costUsd ?? 0;
      try {
        await activeSession.append({
          type: "usage",
          ts: new Date().toISOString(),
          usage: {
            inputTokens: ev.inputTokens,
            outputTokens: ev.outputTokens,
            cachedTokens: ev.cachedTokens,
            costUsd: ev.costUsd ?? 0,
          },
        });
      } catch {
        /* swallow */
      }
      try {
        await appendStepCost({
          sessionId,
          threadId: sessionId,
          step: ev.turnIndex,
          role: ev.role,
          provider: ev.provider,
          model: ev.model,
          inputTokens: ev.inputTokens,
          outputTokens: ev.outputTokens,
          cachedTokens: ev.cachedTokens,
          costUsd: ev.costUsd,
          pricing: ev.pricing,
        });
      } catch {
        /* ledger persistence must not break the turn */
      }
    }
  });

  // Canonical auth lives in device-auth.ts. Migrate any legacy blob
  // synchronously-before-REPL-start, then prime the slash-command token.
  await migrateLegacyAuth().catch(() => undefined);
  let currentToken: Token | null = await loadToken();

  const promptText = (): string =>
    plain ? "> " : style(currentTheme.userPrompt, "❯ ");

  process.stdout.write(
    plain
      ? `\ndirgha-cli interactive mode. /help for commands.\n${PLAIN_KEYBOARD_HINTS}\n\n`
      : style(
          currentTheme.accent,
          "\ndirgha-cli interactive mode.  /help for commands.\n\n",
        ),
  );

  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
    prompt: promptText(),
  });
  promptIfOpen(rl);

  // ESC key handling in readline mode: abort in-flight turn or clear input.
  // Plain/screen-reader mode keeps canonical line input (no raw mode or
  // keypress interception) so assistive tech receives normal lines.
  const abortRef: { current: AbortController | null } = { current: null };
  if (!plain) {
    emitKeypressEvents(process.stdin);
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    process.stdin.on("keypress", (_str, key) => {
      if (key.name !== "escape") return;
      if (isProcessing && abortRef.current !== null) {
        abortRef.current.abort();
        process.stdout.write(style(currentTheme.muted, "\n[Interrupted]\n"));
      } else if ((rl.line?.length ?? 0) > 0) {
        rl.write(null, { ctrl: true, name: "u" });
      }
    });
  }

  rl.on("line", (line) => {
    if (isProcessing) return;
    void handleLine(line);
  });
  rl.on("close", () => {
    loopScheduler?.dispose();
    activeSession.close();
    void closeSession(activeSessionId);
    process.exit(0);
  });

  const restoreTerminal = (): void => {
    try {
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
    } catch {
      /* best-effort */
    }
    process.stdin.resume();
  };

  const gracefulShutdown = (): void => {
    restoreTerminal();
    loopScheduler?.dispose();
    try {
      activeSession.close();
      void closeSession(activeSessionId);
    } catch {
      /* best-effort */
    }
    process.exit(0);
  };
  process.once("SIGINT", gracefulShutdown);
  process.once("SIGTERM", gracefulShutdown);

  const emitStatus = (message: string): void => {
    process.stdout.write(style(currentTheme.muted, `\n${message}\n`));
    promptIfOpen(rl);
  };

  // Load the project primer once at boot. We walk up from cwd for
  // DIRGHA.md (or CLAUDE.md as compat). Cached for the session — if
  // the file changes mid-session, /clear or restart picks it up.
  const primerLoaded = loadProjectPrimer(opts.cwd);
  if (primerLoaded.source) {
    process.stdout.write(
      style(
        currentTheme.muted,
        `  primer: ${primerLoaded.source}${primerLoaded.truncated ? " (truncated)" : ""}\n`,
      ),
    );
  }

  const soulLoaded = loadSoul();
  /** Build the per-turn system prompt: soul + mode + primer + kb + git_state + --system. */
  const buildSystem = async (userTurn?: string): Promise<string> => {
    const ledgerCtx = await renderLedgerContext(ledgerScope("default"));
    const autoMemoryCtx = await loadAutoMemoryContext({
      enabled: opts.config.autoMemory === true,
      cwd: opts.cwd,
    });
    const kbCtx =
      opts.config.kbAutoInject !== false && userTurn
        ? await queryKb(userTurn)
        : undefined;
    const lspCtx =
      opts.config.lsp?.enabled === true
        ? await renderLspContext(opts.cwd, {
            ...(opts.config.lsp.maxFiles !== undefined
              ? { maxFiles: opts.config.lsp.maxFiles }
              : {}),
          }).catch(() => "")
        : "";
    return composeSystemPrompt({
      soul: soulLoaded.text,
      modePreamble: modePreamble(currentMode),
      primer: primerLoaded.primer,
      autoMemoryContext: autoMemoryCtx,
      ledgerContext: ledgerCtx,
      kbContext: kbCtx,
      lspContext: lspCtx,
      gitState: renderGitState(probeGitState(opts.cwd)),
      userSystem: opts.systemPrompt,
    });
  };

  const handleLine = async (raw: string): Promise<void> => {
    isProcessing = true;
    try {
      const line = raw.trim();
      if (line.length === 0) {
        promptIfOpen(rl);
        return;
      }

      if (line.startsWith("/")) {
        const ctx = buildSlashCtx({
          session: activeSession,
          opts,
          approvalBus,
          modelRef: {
            get model() {
              return currentModel;
            },
            set model(v) {
              currentModel = v;
            },
          },
          totals,
          clearHistory: () => {
            history.length = 0;
            history.push(...initial);
          },
          exit: () => rl.close(),
          tokenRef: {
            get token() {
              return currentToken;
            },
            set token(v) {
              currentToken = v;
            },
          },
          status: emitStatus,
          modeRef: {
            get mode() {
              return currentMode;
            },
            set mode(v) {
              currentMode = v;
              approvalBus.setMode(v);
            },
          },
          themeRef: {
            get name() {
              return currentThemeName;
            },
            set name(v) {
              currentThemeName = v;
              currentTheme = plain ? noColour() : getTheme(v);
              rl.setPrompt(promptText());
            },
          },
          sandboxRef: {
            get mode() {
              return currentSandboxMode;
            },
            set mode(v) {
              currentSandboxMode = v;
            },
          },
          providerForCurrent: () => opts.providers.forModel(currentModel),
          providerForModel: (model: string) => opts.providers.forModel(model),
          roleModels: opts.config.roleModels,
          stepStats,
          summaryModel: opts.config.summaryModel,
          switchSession: async (id: string): Promise<string> => {
            const next = await opts.sessions.open(id);
            if (!next) return `Session ${id} not found.`;
            try { activeSession.close(); } catch { /* best-effort */ }
            void closeSession(activeSessionId);
            activeSession = next;
            activeSessionId = id;
            void registerSession(id, currentModel);
            const msgs = await next.messages();
            history.length = 0;
            history.push(...msgs.filter((m) => m.role !== "system"));
            return `Switched to session ${id} (${msgs.length} message${msgs.length === 1 ? "" : "s"}).`;
          },
          reloadHistory: (messages: Message[]): void => {
            history.length = 0;
            history.push(...messages.filter((m) => m.role !== "system"));
          },
          loopScheduler: () => loopScheduler,
          lastTurnDiff: () => turnDiffTracker.getLastTurn(),
          submit: (prompt: string) => {
            // Queue as the next turn instead of recursing into handleLine
            // while this dispatch is still on the stack.
            setImmediate(() => {
              if (!(rl as { closed?: boolean }).closed) void handleLine(prompt);
            });
          },
          pickModel:
            plain || !process.stdin.isTTY || !process.stdout.isTTY
              ? undefined
              : async (): Promise<string | null> => {
                  const recent = readRecentModelsSync();
                  const result = await runModelPickerDetached({
                    models: buildModelCatalogue(),
                    currentModel,
                    defaultModel: opts.config.model,
                    recentModels: recent,
                  });
                  return result.id;
                },
          compactHistory,
        });
        try {
          const result = await slash.dispatch(line, ctx);
          if (result.output) process.stdout.write(`${result.output}\n`);
        } catch (e: unknown) {
          process.stdout.write(
            `\n  slash error: ${e instanceof Error ? e.message : String(e)}\n`,
          );
        }
        promptIfOpen(rl);
        return;
      }

      const bangCommand = parseBangCommand(line);
      if (bangCommand !== null) {
        try {
          const result = await runBangCommand(bangCommand, { cwd: opts.cwd });
          if (result.output) process.stdout.write(result.output);
          if (result.exitCode !== 0) {
            process.stdout.write(`  (exit ${result.exitCode ?? "?"})\n`);
          }
        } catch (e: unknown) {
          process.stdout.write(`\n  shell error: ${e instanceof Error ? e.message : String(e)}\n`);
        }
        promptIfOpen(rl);
        return;
      }

      // Rebuild system prompt per turn so /mode changes apply immediately.
      // Pass the user's turn text so relevant KB articles can be injected.
      const system = await buildSystem(line);
      const turnHistory: Message[] = system
        ? [{ role: "system", content: system }, ...history]
        : [...history];
      // One object shared by the loop input and the REPL history so the
      // post-turn merge can locate it by identity after compaction.
      const userMessage: Message = { role: "user", content: line };
      turnHistory.push(userMessage);
      history.push(userMessage);
      try {
        await recordTurnCheckpoint(activeSession, {
          cwd: opts.cwd,
          label: line,
        });
      } catch (err) {
        process.stderr.write(
          `[checkpoint] skipped: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
      await activeSession.append({
        type: "message",
        ts: new Date().toISOString(),
        message: { role: "user", content: line },
      });

      // Set when the automatic 75 %-threshold compaction fires during this
      // turn. The transform also replaces `history` with the compacted view;
      // afterwards only the messages the model produced are appended, so the
      // next turn does not re-summarise the same prefix.
      const compactedThisTurn = { value: false };

      const permission = createRuntimePermissionEngine({
        cwd: opts.cwd,
        ...(opts.extraRoots !== undefined ? { extraRoots: opts.extraRoots } : {}),
        modules: opts.config.modules,
        executionMode: currentMode,
        guardLog,
        onAdvisory: (msg) => {
          process.stderr.write(`${msg}\n`);
        },
      });
      const executor = createToolExecutor({
        registry: opts.registry,
        cwd: opts.cwd,
        writableRoots: opts.writableRoots,
        sessionId: activeSessionId,
        permission,
        guardLog,
        executionMode: currentMode,
        approvalMode: isAutoApprove(currentMode) ? "yolo" : "ask",
        // Mode may have been toggled live via /sandbox; the network
        // opt-in stays at its config/CLI value for the session.
        sandboxPolicy: resolveSandboxPolicy({
          mode: currentSandboxMode,
          networkAllowed: opts.config.sandboxNetworkAllowed,
          env: {},
        }),
      });
      const sanitized = opts.registry.sanitize({ descriptionLimit: 200 });
      const provider = opts.providers.forModel(currentModel);
      const plannerResolution = resolveRoleModel(
        opts.config.roleModels,
        currentModel,
        "planner",
      );
      const plannerProvider =
        plannerResolution.source === "role"
          ? opts.providers.forModel(plannerResolution.model)
          : provider;

      const userHooks = buildAgentHooksFromConfig(opts.config);
      const composedHooks = composeHooks(enforceMode(currentMode), userHooks);
      const loopDetector = new LoopDetector();
      const abortController = new AbortController();
      abortRef.current = abortController;
      const sigintHandler = (): void => {
        abortController.abort();
        process.stdout.write(style(currentTheme.muted, "\n[Interrupted]\n"));
        // Re-register the out-of-turn graceful shutdown handler for the
        // next SIGINT (after the turn has been cancelled and control
        // returns to the prompt).
        process.once("SIGINT", gracefulShutdown);
      };
      // Remove gracefulShutdown before registering sigintHandler so only
      // ONE listener is active at a time. Without this removal, both fire
      // simultaneously on Ctrl+C: gracefulShutdown exits the process
      // immediately and sigintHandler (the abort) never has a chance to run.
      process.removeListener("SIGINT", gracefulShutdown);
      process.once("SIGINT", sigintHandler);
      // Per-turn usage meter: TPS and context-% are measured from the
      // same event stream the renderer consumes, with a real clock.
      const turnMeter = createUsageMeter({
        contextWindow: contextWindowFor(currentModel),
      });
      const unsubscribeMeter = events.subscribe((ev) => turnMeter.observe(ev));
      try {
        const result = await runAgentLoop({
          sessionId: activeSessionId,
          drainBackgroundShellNotifications: () =>
            drainBackgroundShellNotifications(activeSessionId),
          drainSubagentReports: () => drainSubagentReports(activeSessionId),
          model: currentModel,
          messages: turnHistory,
          tools: sanitized.definitions,
          maxTurns: opts.config.maxTurns,
          provider,
          toolExecutor: executor,
          approvalBus,
          autoApprove: isAutoApprove(currentMode),
          events,
          signal: abortController.signal,
          errorClassifier: createErrorClassifier(),
          loopDetector,
          session: activeSession,
          roleModels: opts.config.roleModels,
          role: "writer",
          providerFactory: (modelId: string) => opts.providers.forModel(modelId),
          progressLedger,
          ...(composedHooks !== undefined ? { hooks: composedHooks } : {}),
          // Per-model compaction trigger: the model's actual context window
          // minus the reserve its output budget needs beats a static 120k
          // cap (which over-compacts big-window models and under-compacts
          // 32k ones).
          contextTransform: async (msgs, callOpts) => {
            const result = await maybeCompact(
              msgs,
              {
                ...compactionBudgetFor(currentModel),
                ...compactionConfigFields(opts.config.compaction),
                preserveLastTurns: opts.config.compaction.preserveLastTurns,
                summarizer: plannerProvider,
                summaryModel: plannerResolution.model,
                ledger: progressLedger.snapshot(),
                tools: sanitized.definitions,
                // Post-400 overflow recovery: the provider rejected the
                // request, so compact regardless of our token estimate.
                ...(callOpts?.force
                  ? { force: true, mode: "overflow" as const }
                  : {}),
              },
              activeSession,
            );
            if (result.compacted) {
              compactedThisTurn.value = true;
              // Keep the REPL's mutable history on the compacted view so
              // the next turn starts from the summary, not the full prefix.
              // System messages are rebuilt per turn; never store them.
              history.length = 0;
              history.push(...compactedViewWithoutSystem(result.messages));
              process.stdout.write(
                style(
                  currentTheme.muted,
                  formatCompactionNotice(
                    result.tokensBefore,
                    result.tokensAfter,
                  ),
                ),
              );
              // Also report the replacement so the loop adopts it as its
              // working history for the remaining turns of this run.
              return { messages: result.messages, compacted: true };
            }
            return result.messages;
          },
        });
        if (result.stopReason !== "error") {
          try {
            await recordAutoMemory(
              { enabled: opts.config.autoMemory === true, cwd: opts.cwd },
              makeTurnMemoryNote(line, result.stopReason),
            );
          } catch {
            /* auto-memory write failures must not break the turn */
          }
        }
        // Persist only the non-system portion so /mode changes don't
        // calcify a stale preamble into the history.
        if (compactedThisTurn.value) {
          // `history` already holds the compacted view written by the
          // transform; merge back only what the model produced after the
          // pending user message.
          const merged = mergeCompactedTurnHistory({
            compactedView: history,
            loopMessages: result.messages,
            pendingUserMessage: userMessage,
          });
          history.length = 0;
          history.push(...merged);
        } else {
          history.length = 0;
          history.push(...result.messages.filter((m) => m.role !== "system"));
        }
        const turnUsage = turnMeter.lastTurn();
        if (turnUsage) {
          process.stdout.write(
            renderStatusBar(
              {
                model: currentModel,
                sessionId,
                turn: turnUsage.turn,
                usage: totals,
                turnMetrics: {
                  outputTokens: turnUsage.outputTokens,
                  tokensPerSecond: turnUsage.tokensPerSecond,
                  contextPercent: turnUsage.contextPercent,
                },
              },
              process.stdout.columns ?? 80,
            ) + "\n",
          );
        }
      } catch (err) {
        const { enrichProviderKeyError } = await import("./provider-defaults.js");
        const message = err instanceof Error ? err.message : String(err);
        process.stdout.write(
          style(
            currentTheme.danger,
            `\n[fatal] ${enrichProviderKeyError(message)}\n`,
          ),
        );
      } finally {
        unsubscribeMeter();
        // Remove sigintHandler if the turn finished before the user pressed
        // Ctrl+C (if SIGINT fired it already removed itself via `once`).
        process.removeListener("SIGINT", sigintHandler);
        // Ensure exactly one gracefulShutdown listener is active between
        // turns. Remove first to guard against the interrupted path (where
        // sigintHandler already re-registered it), then re-add unconditionally.
        process.removeListener("SIGINT", gracefulShutdown);
        process.once("SIGINT", gracefulShutdown);
        abortRef.current = null;
      }
      promptIfOpen(rl);
    } finally {
      isProcessing = false;
      const queued = pendingLoopPrompts.shift();
      if (queued !== undefined) void handleLine(queued);
    }
  };

  loopScheduler = new LoopScheduler({
    onFire: (entry) => {
      if (isProcessing) {
        pendingLoopPrompts.push(entry.prompt);
        emitStatus(`loop ${entry.id}: queued (session busy)`);
        return;
      }
      void handleLine(entry.prompt);
    },
  });
}

interface SlashCtxArgs {
  session: Session;
  opts: InteractiveOptions;
  approvalBus: ApprovalBus;
  modelRef: { model: string };
  totals: UsageTotal;
  clearHistory: () => void;
  exit: () => void;
  tokenRef: { token: Token | null };
  status: (message: string) => void;
  modeRef: { mode: Mode };
  themeRef: { name: ThemeName };
  sandboxRef: { mode: "off" | "auto" | "strict" };
  providerForCurrent: () => Provider;
  providerForModel: (model: string) => Provider;
  roleModels?: import("../intelligence/role-models.js").RoleModelMap;
  stepStats: { steps: number; unknownCostSteps: number };
  summaryModel: string;
  switchSession: (id: string) => Promise<string>;
  reloadHistory: (messages: Message[]) => void;
  loopScheduler: () => LoopScheduler | null;
  lastTurnDiff?: () => string | null;
  submit: (prompt: string) => void;
  compactHistory: () => Promise<string>;
  pickModel?: () => Promise<string | null>;
}

function buildSlashCtx(a: SlashCtxArgs): SlashContext {
  const apiBase = (): string =>
    process.env["DIRGHA_API_BASE"] ??
    process.env["DIRGHA_GATEWAY_URL"] ??
    "https://api.dirgha.ai";
  const upgradeUrl = (): string =>
    process.env["DIRGHA_UPGRADE_URL"] ?? "https://dirgha.ai/billing/upgrade";

  return {
    get model() {
      return a.modelRef.model;
    },
    get sessionId() {
      return a.session.id;
    },
    setModel(value: string) {
      const from = a.modelRef.model;
      a.modelRef.model = value;
      void persistModelSwitch(a.session, from, value).catch(() => undefined);
      void recordRecentModel(value).catch(() => undefined);
    },
    pickModel: a.pickModel,
    showHelp(): string {
      return renderCoreReplHelp();
    },
    async compact(): Promise<string> {
      return a.compactHistory();
    },
    clear(): void {
      a.clearHistory();
      process.stdout.write(
        style(
          a.themeRef.name === "none" ? "" : "\x1b[32m",
          "(transcript cleared)\n",
        ),
      );
    },
    async listSessions(): Promise<string> {
      const ids = await a.opts.sessions.list();
      if (ids.length === 0) return "(no saved sessions)";

      const { stat: fstat } = await import("node:fs/promises");
      const { join: pjoin } = await import("node:path");
      const { homedir: hd } = await import("node:os");
      const { listSessions: listIndexed } = await import("../state/index.js");
      const { buildSessionTree, flattenSessionTree, limitSessionTree, renderSessionTree } =
        await import("../state/session-tree.js");

      const sessDir = pjoin(hd(), ".dirgha", "sessions");
      const withMtime = await Promise.all(
        ids.map(async (id) => {
          try {
            const s = await fstat(pjoin(sessDir, `${id}.jsonl`));
            return { id, mtime: s.mtime };
          } catch {
            return { id, mtime: new Date(0) };
          }
        }),
      );

      // Start from the state index so parent/child links drive the tree,
      // then add JSONL sessions the index has never seen as roots so no
      // saved session disappears from the list.
      const indexed = await listIndexed(Number.MAX_SAFE_INTEGER);
      const known = new Set(indexed.map((e) => e.sessionId));
      const extras = withMtime
        .filter(({ id }) => !known.has(id))
        .map(({ id, mtime }) => ({
          sessionId: id,
          startedAt: mtime.toISOString(),
          checkpointIds: [],
          cronJobIds: [],
        }));

      const tree = limitSessionTree(
        buildSessionTree([...indexed, ...extras]),
        20,
      );
      const lines = renderSessionTree(tree);
      const shown = flattenSessionTree(tree).length;
      if (shown < ids.length) {
        lines.push(
          `  (showing ${shown} of ${ids.length} sessions as a tree — use /session load <full-id> to restore)`,
        );
      }
      return lines.join("\n");
    },
    async loadSession(id: string): Promise<string> {
      const next = await a.opts.sessions.open(id);
      if (!next) return `Session ${id} not found.`;
      return `Loaded ${id}. Previous messages: ${(await next.messages()).length}.`;
    },
    async listSkills(): Promise<string> {
      return "(skills system is wired; run `dirgha skills` for full detail.)";
    },
    showCost(): string {
      const unknown =
        a.stepStats.unknownCostSteps > 0
          ? ` unknownPricingSteps=${a.stepStats.unknownCostSteps}`
          : "";
      return `tokens in=${a.totals.inputTokens} out=${a.totals.outputTokens} cached=${a.totals.cachedTokens} cost=$${a.totals.costUsd.toFixed(4)} steps=${a.stepStats.steps}${unknown}`;
    },
    exit(code = 0): void {
      a.exit();
      process.exit(code);
    },
    getToken(): Token | null {
      return a.tokenRef.token;
    },
    setToken(value: Token | null): void {
      a.tokenRef.token = value;
    },
    apiBase,
    upgradeUrl,
    status: a.status,
    getMode(): Mode {
      return a.modeRef.mode;
    },
    setMode(value: Mode): void {
      a.modeRef.mode = value;
    },
    getTheme(): ThemeName {
      return a.themeRef.name;
    },
    setTheme(value: ThemeName): void {
      a.themeRef.name = value;
    },
    getSandbox(): "off" | "auto" | "strict" {
      return a.sandboxRef.mode;
    },
    setSandbox(mode: "off" | "auto" | "strict"): void {
      a.sandboxRef.mode = mode;
    },
    getSession(): Session {
      return a.session;
    },
    getSessionStore(): SessionStore {
      return a.opts.sessions;
    },
    getProvider(): Provider {
      return a.providerForCurrent();
    },
    getProviderForModel(model: string): Provider {
      return a.providerForModel(model);
    },
    getRoleModels() {
      return a.roleModels ?? {};
    },
    getSummaryModel(): string {
      return a.summaryModel;
    },
getLoopScheduler(): LoopScheduler | null {
      return a.loopScheduler();
    },
    getLastTurnDiff(): string | null {
      return a.lastTurnDiff?.() ?? null;
    },
    getCwd(): string {
      return a.opts.cwd;
    },
    getApprovalBus(): ApprovalBus {
      return a.approvalBus;
    },
    submitPrompt(prompt: string): void {
      a.submit(prompt);
    },
    requestKey(keyName: string): void {
      process.stdout.write(
        `\n  Run: dirgha keys set ${keyName} <your-key>\n\n`,
      );
    },
    cwd: a.opts.cwd,
    reloadHistory(messages: Message[]): void {
      a.reloadHistory(messages);
    },
    switchSession(id: string): Promise<string> {
      return a.switchSession(id);
    },
  };
}
