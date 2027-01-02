/**
 * Ink root component for the dirgha TUI.
 *
 * Layout is a single vertical stack:
 *   1. Logo (emitted to stdout once before Ink mounts — see ./index.ts)
 *   2. Transcript (finalised user messages + completed turn blocks)
 *   3. LiveTurn (the currently streaming turn, if any)
 *   4. InputBox
 *   5. StatusBar
 *   6. Optional overlay (ModelPicker / HelpOverlay / AtFileComplete)
 *
 * Event → transcript projection lives in `use-event-projection.ts`;
 * overlay state lives in `use-overlays.ts`. This component stays
 * focused on layout and lifecycle.
 */

import * as React from "react";
import { drainBackgroundShellNotifications } from "../../tools/shell-bg.js";
import { Box, Text, useApp, useInput, useStdout } from "ink";
import { randomUUID } from "node:crypto";
import { Static } from "ink";
import type { Message } from "../../kernel/types.js";
import type { EventStream } from "../../kernel/event-stream.js";
import { TurnDiffTracker } from "../../diff/last-turn.js";
import { appendAudit } from "../../audit/writer.js";
import { maybeCompact } from "../../context/compaction.js";
import { compactionBudgetFor, contextWindowFor, resolveModelAlias } from "../../intelligence/prices.js";
import { resolveRoleModel } from "../../intelligence/role-models.js";
import { appendStepCost } from "../../intelligence/cost-ledger.js";
import { persistModelSwitch } from "../../context/model-switch.js";
import { buildModelCatalogue } from "../../intelligence/model-catalogue.js";
import {
  formatAmbiguousModelError,
  resolveModelSelection,
} from "../../intelligence/model-search.js";
import { readRecentModelsSync, recordRecentModel } from "../../intelligence/recent-models.js";
import { readFavouriteModelsSync } from "../../intelligence/model-favourites.js";
import { buildAgentHooksFromConfig } from "../../hooks/config-bridge.js";
import { enforceMode, composeHooks } from "../../context/mode-enforcement.js";
import {
  loadProjectPrimer,
  composeSystemPrompt,
} from "../../context/primer.js";
import {
  loadAutoMemoryContextSync,
  makeTurnMemoryNote,
  recordAutoMemory,
} from "../../context/auto-memory.js";
import { queryKb } from "../../context/kb-query.js";
import { probeGitState, renderGitState } from "../../context/git-state.js";
import { loadSoul } from "../../context/soul.js";
import { routeModel } from "../../providers/dispatch.js";
import { isAutoApprove, modePreamble } from "../../context/mode.js";
import { runAgentLoop } from "../../kernel/agent-loop.js";
import { createErrorClassifier } from "../../intelligence/error-classifier.js";
import { LoopDetector } from "../../subagents/loop-detector.js";
import type { ProviderRegistry } from "../../providers/index.js";
import type { ToolRegistry } from "../../tools/registry.js";
import { createToolExecutor } from "../../tools/exec.js";
import { createRuntimePermissionEngine } from "../../safety/lokahi-runtime.js";
import { createDefaultGuardDecisionLog } from "../../safety/guard/default-log.js";
import type { GuardDecisionLog } from "../../safety/guard/decision-log.js";
import { resolveSandboxPolicy } from "../../safety/sandbox/policy.js";
import {
  createInkApprovalBus,
  type InkApprovalBus,
} from "./ink-approval-bus.js";
import { createModeAwareApprovalBus } from "../../safety/permission-modes.js";
import { createNotificationSound } from "../notification-sound.js";
import { tuiApprovalsFromConfig } from "../approval-quorum-config.js";
import {
  ApprovalPrompt,
  type ApprovalDecision,
  type ApprovalRequest,
} from "./components/ApprovalPrompt.js";
import type { SessionStore, Session, SessionSummary } from "../../context/session.js";
import type { DirghaConfig } from "../../cli/config.js";
import type { SlashRegistry, SlashContext } from "../../cli/slash.js";
import type { Mode } from "../../context/mode.js";
import { StatusBar } from "./components/StatusBar.js";
import { StreamingText } from "./components/StreamingText.js";
import {
  ThinkingBlock,
  ThinkingBlockGroup,
} from "./components/ThinkingBlock.js";
import { ToolBox } from "./components/ToolBox.js";
import { ToolGroup, type ToolItem } from "./components/ToolGroup.js";
import { InputBox } from "./components/InputBox.js";
import { resolveKeymap } from "./input/keymap.js";
import { PromptQueueIndicator } from "./components/PromptQueueIndicator.js";
import { RecommendationCards } from "./components/RecommendationCards.js";
import {
  applyQueueCommand,
  drainForRun,
  enqueuePrompt,
  lastQueued,
  moveQueued,
  parseQueueCommand,
  removeQueued,
  type QueuedPrompt,
} from "../prompt-queue.js";
import {
  createHistorySteerTransport,
  createSteerBoundaryHook,
} from "../steer.js";
import {
  deriveTurnFacts,
  recommendNextSteps,
  type Recommendation,
} from "../recommendations.js";
// TaskIndicator removed from persistent UI — stale cross-session tasks cluttered bootup
import { SubagentPanel } from "./components/SubagentPanel.js";
import { SubagentDashboard } from "./components/SubagentDashboard.js";
import { GPUJobIndicator } from "./components/GPUJobIndicator.js";
import { ModelPicker, type ModelEntry } from "./components/ModelPicker.js";
import { ModelSwitchPrompt } from "./components/ModelSwitchPrompt.js";
import {
  ProviderPicker,
  type ProviderEntry as ProviderPickerEntry,
} from "./components/ProviderPicker.js";
import {
  OpenRouterCompanyPicker,
  type CompanyEntry,
} from "./components/OpenRouterCompanyPicker.js";
import {
  HelpOverlay,
  type HelpSlashCommand,
} from "./components/HelpOverlay.js";
import { KeySetOverlay } from "./components/KeySetOverlay.js";
import { TerminalPane } from "./components/TerminalPane.js";
import { saveKey } from "../../auth/keystore.js";
import {
  loadToken,
  migrateLegacyAuth,
  type Token,
} from "../../integrations/device-auth.js";
import { getUpdateBannerVersion } from "../../cli/update-check.js";
import { AtFileComplete } from "./components/AtFileComplete.js";
import { SlashComplete } from "./components/SlashComplete.js";
import { ThemePicker } from "./components/ThemePicker.js";
import { SessionSidebar } from "./components/SessionSidebar.js";
import { AgentPicker } from "./components/AgentPicker.js";
import {
  agentPromptFor,
  buildAgentChoices,
  cycleAgentChoice,
  type AgentChoice,
} from "../agent-picker.js";
import { loadAgentDefinitions } from "../../agents/definitions.js";
import { SandboxPicker } from "./components/SandboxPicker.js";
import { ThemeProvider, useTheme } from "./theme-context.js";
import { SpinnerContext } from "./spinner-context.js";
import { SpinnerGlyph } from "./components/SpinnerGlyph.js";
import { statusbarTickMs, minFlushMs } from "./is-small-terminal.js";
import type { ThemeName } from "../theme.js";
import { writeFile, mkdir, readFile } from "node:fs/promises";
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join as pathJoin } from "node:path";
import {
  useEventProjection,
  type TranscriptItem,
} from "./use-event-projection.js";
import { useOverlays } from "./use-overlays.js";
import { useToolProgress } from "./use-tool-progress.js";
import { useDeclinedVersions } from "./use-declined-versions.js";
import { useStartupHealth, type HealthResult } from "./use-startup-health.js";
import { useFlickerDetector } from "./use-flicker-detector.js";
import { useTranscriptScroll } from "./use-transcript-scroll.js";
import { useSessionTabs } from "./use-session-tabs.js";
import type { SessionTab } from "../session-tabs.js";
import { loadSessionPins, resolveQuickSlot } from "../../context/session-pins.js";
import { useResizeReplay } from "./use-resize-replay.js";
import { MotionProvider } from "./motion-context.js";
import { resolveAnimations } from "../motion.js";
import { formatTurnFooter } from "../turn-footer.js";
import {
  useRenderMetrics,
  type RenderMetricsGetters,
} from "./use-render-metrics.js";
import {
  getRemoteConfig,
  isVersionBelowMin,
  type RemoteConfig,
} from "../../intelligence/remote-config.js";

import { createRequire } from "node:module";

// Pulled from the installed package.json so the TUI title matches the
// shipped binary version. Falls back to '0.0.0-dev' if the file isn't
// reachable (e.g. an unusual deploy layout).
export const VERSION: string = (() => {
  try {
    const req = createRequire(import.meta.url);
    const pkg = req("../../../package.json") as { version?: string };
    return typeof pkg.version === "string" ? pkg.version : "0.0.0-dev";
  } catch {
    return "0.0.0-dev";
  }
})();

// Cache for initialHistory — avoids sync fs I/O in the render phase
// on re-calls (e.g. /clear). The underlying files rarely change within
// a session so a single snapshot is sufficient.
let _cachedInitialMessages: Message[] | null = null;

export interface AppProps {
  events: EventStream;
  registry: ToolRegistry;
  providers: ProviderRegistry;
  sessions: SessionStore;
  config: DirghaConfig;
  cwd: string;
  systemPrompt?: string;
  initialMessages?: Message[];
  /** Slash commands to render in the help overlay. Defaults to []. */
  slashCommands?: HelpSlashCommand[];
  /** Model catalogue. Defaults to the prices registry. */
  models?: ModelEntry[];
  /** Slash registry — built by runInkTUI, dispatched on submit. */
  slashRegistry: SlashRegistry;
  /** Cross-session memory/ledger context injected into system prompt. */
  ledgerContext?: string;
  /** Bounded LSP diagnostics context injected into system prompt. */
  lspContext?: string;
  /** Mutable ref — write the active session here so runInkTUI can flush on exit. */
  sessionHandle?: { session: Session | null };
  /** Shared Guard decision log; defaults to the product entry-point log. */
  guardLog?: GuardDecisionLog;
}

export function App(props: AppProps): React.JSX.Element {
  const { exit } = useApp();
  // Resolved once per config object: InputBox matches every key against it,
  // so a new `keymap` block must keep its identity stable across renders.
  const keymap = React.useMemo(
    () => resolveKeymap(props.config.keymap),
    [props.config.keymap],
  );
  const sessionIdRef = React.useRef<string>(randomUUID());
  const sessionTabs = useSessionTabs(sessionIdRef.current);
  const [sidebarSessions, setSidebarSessions] =
    React.useState<SessionSummary[] | null>(null);
  // Active agent for this TUI session (T-13): Shift+Tab cycles the primary
  // agents, leader-A opens the picker. `null` keeps the default `build` agent.
  const [activeAgent, setActiveAgent] = React.useState<string | null>(null);
  const [agentChoices, setAgentChoices] = React.useState<AgentChoice[]>(() =>
    buildAgentChoices(),
  );
  React.useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const loaded = await loadAgentDefinitions({ cwd: props.cwd });
        if (!cancelled) setAgentChoices(buildAgentChoices(loaded.agents));
      } catch {
        // Built-in agents only when the definitions fail to load.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [props.cwd]);
  const agentPrompt = agentPromptFor(activeAgent, agentChoices);
  const userSystemWithAgent = [props.systemPrompt, agentPrompt]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join("\n\n");
  const historyRef = React.useRef<Message[]>(initialHistory(props));
  const abortRef = React.useRef<AbortController | null>(null);
  // Stores the user-facing cancellation message so the finally block can
  // inject it via appendLiveSync (avoids the React state-updater race
  // where appendLive doesn't update liveItemsRef before commitLive reads it).
  const interruptMsgRef = React.useRef<string | null>(null);
  const pendingModelRef = React.useRef<string | null>(null);
  const sessionRef = React.useRef<Session | null>(null);
  const turnDiffTrackerRef = React.useRef(new TurnDiffTracker());
  const loopDetectorRef = React.useRef<LoopDetector>(new LoopDetector());
  // Tracks whether the model has produced its first response in this
  // session. The system prompt includes a one-line `[session-title]`
  // instruction only on the first turn; after the first agent_end the
  // instruction is stripped out so it does not appear on every turn.
  const firstTurnRef = React.useRef<boolean>(
    !(props.initialMessages ?? []).some(
      (m) => m.role === "user" || m.role === "assistant",
    ),
  );
  // Live sandbox mode — initialised from config, mutated by /sandbox.
  // Read by the executor wiring on every tool dispatch so the toggle
  // takes effect on the next tool call without re-mounting the App.
  const sandboxModeRef = React.useRef<"off" | "auto" | "strict">(
    props.config.sandbox ?? "off",
  );

  React.useEffect(() => {
    const id = sessionIdRef.current;
    // Resolves once the session is registered in the state index; the
    // cleanup waits on it before marking the entry ended so a fast exit
    // cannot leave a half-written "active" entry behind.
    let registration: Promise<void> = Promise.resolve();
    void props.sessions.create(id).then((s) => {
      sessionRef.current = s;
      if (props.sessionHandle) props.sessionHandle.session = s;
      // Register in the unified state index so the session list shows this
      // conversation and child (subagent/branch) sessions can link to it.
      registration = (async () => {
        try {
          const { registerSession } = await import("../../state/index.js");
          await registerSession(id, props.config.model);
        } catch {
          /* state index is best-effort */
        }
      })();
    });
    return () => {
      if (sessionRef.current) {
        try {
          sessionRef.current.close();
        } catch {
          /* swallow */
        }
        if (props.sessionHandle) props.sessionHandle.session = null;
      }
      void registration
        .then(() => import("../../state/index.js"))
        .then(({ closeSession }) => closeSession(id))
        .catch(() => {});
    };
  }, [props.sessions, props.sessionHandle, props.config.model]);

  const [transcript, setTranscript] = React.useState<TranscriptItem[]>([]);
  const [input, setInput] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [thinkingStreaming, setThinkingStreaming] = React.useState(false);
  // Prompt queue: while a turn is streaming the user can still type and
  // press Enter. Submissions land here instead of being dropped, then
  // drain FIFO when the turn finishes (see useEffect below). Items marked
  // steer are injected at the next step boundary instead (see steer.ts).
  const [promptQueue, setPromptQueue] = React.useState<QueuedPrompt[]>([]);
  // Mirror promptQueue in a ref so callbacks can read the latest value
  // without capturing stale closures and without causing dependency cycles.
  const promptQueueRef = React.useRef<QueuedPrompt[]>([]);
  promptQueueRef.current = promptQueue;
  // Draft delivery mode toggled with Ctrl+T: steer the running turn instead
  // of waiting for it to finish.
  const [steerMode, setSteerMode] = React.useState(false);
  // Deterministic next-step cards shown after a turn ends.
  const [recommendations, setRecommendations] = React.useState<Recommendation[]>([]);
  const [recommendationIndex, setRecommendationIndex] = React.useState(0);
  const activeTools = useToolProgress(props.events);
  const [currentModel, setCurrentModel] = React.useState(props.config.model);
  // Persist mid-session model switches as `model_change` entries; the
  // transcript/history is untouched so context carries across turns.
  const persistedModelRef = React.useRef(props.config.model);
  React.useEffect(() => {
    const from = persistedModelRef.current;
    if (from === currentModel) return;
    persistedModelRef.current = currentModel;
    const s = sessionRef.current;
    if (s) void persistModelSwitch(s, from, currentModel).catch(() => undefined);
    void recordRecentModel(currentModel).catch(() => undefined);
  }, [currentModel]);
  // Inline key entry: set when a provider throws "X_API_KEY is required"
  // (either at model-pick time or when a turn fires). Cleared on save/cancel.
  const [pendingKey, setPendingKey] = React.useState<{
    keyName: string;
    retryInput: string;
  } | null>(null);
  // Multi-step picker stage. Stage 1 = ProviderPicker (default when
  // overlays.active === 'models'); stage 2 = ModelPicker filtered to
  // the picked provider. Resets to 'provider' on every fresh open.
  const [pickerStage, setPickerStage] = React.useState<"provider" | "or-company" | "model">(
    "provider",
  );
  const [pickerProvider, setPickerProvider] = React.useState<string | null>(
    null,
  );
  // For OpenRouter 3-step flow: upstream company prefix (e.g. "deepseek", "google")
  const [pickerOrCompany, setPickerOrCompany] = React.useState<string | null>(null);

  // Pending model-switch prompt — set when the kernel emits an error
  // with a `failoverModel` hint. Cleared when the user answers
  // [y|n|p]. While set, an inline ModelSwitchPrompt renders below
  // the input box; submitting any other prompt also clears it.
  const [pendingFailover, setPendingFailover] = React.useState<{
    failedModel: string;
    failoverModel: string;
    /** The user prompt that triggered the failed turn — re-submit on accept. */
    lastPrompt: string;
  } | null>(null);
  const lastUserPromptRef = React.useRef<string>("");
  const [promptHistory, setPromptHistory] = React.useState<string[]>([]);
  // Dirgha Gateway token loaded from ~/.dirgha/credentials.json.
  // Required for billing, entitlements, deploy, and /account.
  const tokenRef = React.useRef<Token | null>(null);
  React.useEffect(() => {
    migrateLegacyAuth()
      .then(() => loadToken())
      .then((t) => {
        if (t) tokenRef.current = t;
      })
      .catch(() => {});
  }, []);
  // Approval bus — single instance per App so subscriptions persist across
  // turns. Replaces the legacy `createTuiApprovalBus` that wrote prompts
  // direct to stdout (overdrawn by Ink) and read stdin raw (hung on
  // Windows). See `ink-approval-bus.ts` for the full rationale.
  const approvalBusRef = React.useRef<InkApprovalBus | null>(null);
  if (!approvalBusRef.current) {
    const autoApproveSet = new Set(props.config.autoApproveTools);
    autoApproveSet.add("rtk"); // RTK is a safe shell wrapper, never needs approval
    const approvals = tuiApprovalsFromConfig(props.config, props.cwd);
    approvalBusRef.current = createInkApprovalBus(autoApproveSet, {
      sound: createNotificationSound({ enabled: props.config.soundAlerts === true }),
      ...(approvals ? { approvals } : {}),
    });
  }
  // Permission posture layered over the prompt bus. The getMode closure reads
  // the ref so /mode changes apply to the very next tool call.
  const modeRef = React.useRef<Mode>(
    (props.config.mode as Mode | undefined) ?? "act",
  );
  const modeApprovalBusRef = React.useRef<ReturnType<
    typeof createModeAwareApprovalBus
  > | null>(null);
  if (!modeApprovalBusRef.current) {
    modeApprovalBusRef.current = createModeAwareApprovalBus({
      getMode: () => modeRef.current,
      override: props.config.permissionMode,
      inner: approvalBusRef.current,
      onWarning: (msg) => process.stderr.write(`\n${msg}\n`),
    });
  }
  const [pendingApproval, setPendingApproval] =
    React.useState<ApprovalRequest | null>(null);
  React.useEffect(() => {
    const bus = approvalBusRef.current;
    if (!bus) return;
    return bus.subscribe((req) => setPendingApproval(req));
  }, []);
  // Mode state: SlashContext.setMode flips it live so /mode plan|act|verify|ask
  // takes effect on the next turn (system-prompt rebuild downstream picks it up).
  const [mode, setMode] = React.useState<Mode>(
    (props.config.mode as Mode | undefined) ?? "act",
  );
  // Keep the permission posture in sync with the live mode. Entering YOLO
  // confirms the session flag once and emits the warning.
  modeRef.current = mode;
  React.useEffect(() => {
    if (mode === "yolo") modeApprovalBusRef.current?.setMode("yolo");
  }, [mode]);

  // Adaptive backpressure ref: declared here (before useEventProjection) so
  // the projection can read it from the first render. Updated by the effect
  // below that watches render frame times from useRenderMetrics().
  const adaptiveFlushRef = React.useRef({ floorMs: minFlushMs() });
  const frameEmaRef = React.useRef(minFlushMs());
  // Streaming-active ref: set to true by the projection during
  // text_start→text_end / thinking_start→thinking_end. Used in the EMA
  // guard below so fast tool-update frames never pollute the streaming
  // frame-time EMA, which would cause the flush floor to oscillate and
  // produce visible jitter on tool→text transitions.
  const streamingRef = React.useRef({ active: false });

  const projection = useEventProjection(props.events, {
    // Gemini CLI parity: when streamed text exceeds 5000 chars, split it
    // at a safe markdown boundary and push the older portion to committed
    // history (in <Static>), keeping the trailing chunk dynamic.
    onCommitSplit: React.useCallback((item: TranscriptItem) => {
      setTranscript((prev) => [...prev, item]);
    }, []),
    adaptiveFlushRef,
    streamingRef,
    // First-turn `[session-title] X` marker support. The projection
    // strips the marker line from the transcript; here we surface the
    // captured title as: (a) the OSC 0 terminal title, (b) a persisted
    // session entry, (c) React state for any future `/sessions` UI.
    isFirstTurn: React.useCallback(() => firstTurnRef.current, []),
    onSessionTitle: React.useCallback((title: string) => {
      // Strip control characters from LLM-supplied title before
      // injecting into an OSC sequence — a raw 0x07/0x9c would close
      // the OSC string early and let the model inject arbitrary
      // terminal codes. Codepoint filter avoids eslint's
      // `no-control-regex` rule (which fires on both literal and
      // string-constructed regexes).
      const safe = Array.from(title)
        .filter((c) => {
          const cp = c.charCodeAt(0);
          return cp >= 0x20 && cp !== 0x7f;
        })
        .join("")
        .slice(0, 80)
        .trim();
      if (!safe) return;
      sessionTitleRef.current = safe;
      try {
        if (process.stdout.isTTY) {
          process.stdout.write(`\x1b]0;Dirgha · ${safe}\x07`);
        }
      } catch {
        /* OSC write best-effort */
      }
      const s = sessionRef.current;
      if (s) {
        void s
          .append({
            type: "title",
            ts: new Date().toISOString(),
            title: safe,
          })
          .catch(() => {
            /* persistence best-effort — non-blocking */
          });
        // Also update the state index so the session listing shows the title.
        const id = s.id;
        if (id) {
          import("../../state/index.js").then(({ renameSession }) =>
            renameSession(id, safe).catch(() => {}),
          );
        }
      }
    }, []),
  });
  // Holds the most recent session title (set by the projection's
  // `onSessionTitle` callback). Read by future surfaces (/sessions
  // list, status bar, etc) — not currently displayed in v1.20.40.
  const sessionTitleRef = React.useRef<string | null>(null);
  const overlays = useOverlays();
  // Live counters for the in-progress turn — drive the StatusBar
  // tok/s readout. Reset at agent_start, accumulate output deltas,
  // refresh tick at 250 ms so the rate updates visibly.
  const [liveOutputTokens, setLiveOutputTokens] = React.useState(0);
  const [liveDurationMs, setLiveDurationMs] = React.useState(0);
  const turnStartRef = React.useRef<number>(0);
  const liveOutputTokensAccRef = React.useRef<number>(0);
  const turnUsageRef = React.useRef<{
    inputTokens: number;
    outputTokens: number;
  } | null>(null);
  const lastRequestUsageRef = React.useRef<{
    inputTokens: number;
    outputTokens: number;
  } | null>(null);

  const [updateVersion, setUpdateVersion] = React.useState<string | null>(null);
  const updateShownRef = React.useRef(false);
  const declined = useDeclinedVersions();

  React.useEffect(() => {
    if (updateShownRef.current) return;
    updateShownRef.current = true;
    getUpdateBannerVersion(VERSION).then((v) => {
      if (v && !declined.isDeclined(v)) setUpdateVersion(v);
    });
  }, [declined]);

  // Startup health check — non-blocking, cached for 24h.
  const healthResult: HealthResult | null = useStartupHealth();

  // Flicker detector — compares estimated tree height to terminal rows.
  const estimatedLineCount =
    (transcript.length + projection.liveItems.length) * 2 + 15;
  const flicker = useFlickerDetector(estimatedLineCount);

  // Hoisted early: input is focused when no overlays (except @-file / slash
  // completions) are open and no pending approval/key prompts are showing.
  // Defined here so useTranscriptScroll below can reference it.
  const scrInputFocus =
    pendingKey === null &&
    pendingApproval === null &&
    (overlays.active === null ||
      overlays.active === "atfile" ||
      overlays.active === "slash");

  // Transcript scroll state — pinned-absolute-index virtual scrolling.
  // Uses terminal rows to determine the visible window size. Auto-scrolls
  // to follow new content only when the user is at the bottom.
  const { stdout: scrStdout } = useStdout();
  const resizeReplay = useResizeReplay(
    scrStdout as { columns?: number; rows?: number; on?: Function; off?: Function } | undefined,
    transcript,
    props.config.alternateBuffer !== false,
  );
  const animationsEnabled = React.useMemo(
    () => resolveAnimations(props.config),
    [props.config],
  );
  const _termRows = scrStdout?.rows ?? 24;
  const visibleCount = Math.max(4, Math.floor((_termRows - 6) / 1.5));
  const scroll = useTranscriptScroll(
    projection.liveItems.length,
    visibleCount,
    true,          // autoScroll — follow live tail when user has not scrolled up
    scrInputFocus, // only intercept Ctrl+PageUp/Down when input is focused
  );

  // Visible window into live items based on scroll position.
  // pinnedEndIdx is the absolute end index; we take up to `visibleCount`
  // items ending at that position.
  const scrollStart = Math.max(0, scroll.pinnedEndIdx - visibleCount);
  const _visibleLiveItems = projection.liveItems.slice(scrollStart, scroll.pinnedEndIdx);

  // Render performance metrics — track frame timing, expose for StatusBar.
  const renderMetrics: RenderMetricsGetters = useRenderMetrics();
  const [showRenderMetrics, setShowRenderMetrics] = React.useState(false);

  // Update adaptiveFlushRef on every render based on observed frame times.
  // EMA (alpha=0.3) smooths out single-frame spikes to avoid thrashing.
  // When frames are slow (> minFlushMs * 1.5): raise floor toward lastFrameMs * 1.2.
  // When frames recovered (< minFlushMs * 0.8): decay floor back toward minFlushMs.
  // Guarded on `streamingRef.current.active` so only active text/thinking
  // streaming frames update the EMA. Without this, fast tool-execution frames
  // (~5ms via queueMicrotask batching) pollute the EMA during tool→text
  // transitions, causing the flush floor to oscillate and produce visible
  // jitter. Keystroke renders (when not busy) are also excluded.
  React.useEffect(() => {
    if (!streamingRef.current.active) return;
    const lastMs = renderMetrics.lastFrameTimeMs();
    if (lastMs <= 0) return;
    frameEmaRef.current = 0.3 * lastMs + 0.7 * frameEmaRef.current;
    const ema = frameEmaRef.current;
    const floor = minFlushMs();
    if (ema > floor * 1.5) {
      adaptiveFlushRef.current.floorMs = Math.min(ema * 1.2, 200);
    } else if (ema < floor * 0.8) {
      const current = adaptiveFlushRef.current.floorMs;
      adaptiveFlushRef.current.floorMs = Math.max(
        floor,
        current - (current - floor) * 0.1,
      );
    }
  });


  // Alt+M toggles the render-metrics display in the StatusBar.
  useInput((ch, key) => {
    if (key.meta && ch === "m") {
      setShowRenderMetrics((v) => !v);
    }
  });

  // Remote config: fetch once on mount, set model default, show MOTD.
  const [remoteConfig, setRemoteConfig] = React.useState<RemoteConfig | null>(
    null,
  );
  const [motdShown, setMotdShown] = React.useState(false);
  const [remoteConfigFetched, setRemoteConfigFetched] = React.useState(false);

  React.useEffect(() => {
    if (remoteConfigFetched) return;
    setRemoteConfigFetched(true);
    void getRemoteConfig().then((cfg) => {
      if (cfg) setRemoteConfig(cfg);
    });
  }, [remoteConfigFetched]);

  // Apply remote config model default on first load if no explicit model set.
  const remoteModelAppliedRef = React.useRef(false);
  React.useEffect(() => {
    if (!remoteConfig || remoteModelAppliedRef.current) return;
    remoteModelAppliedRef.current = true;
    const explicit = props.config.model;
    const hasDefault =
      explicit !== undefined &&
      explicit !== "" &&
      explicit !== "accounts/fireworks/routers/kimi-k2p5-turbo";
    if (!hasDefault && remoteConfig.recommendedModel) {
      setCurrentModel(remoteConfig.recommendedModel);
    }
  }, [remoteConfig, props.config.model]);

  // Show MOTD once per session.
  React.useEffect(() => {
    if (!remoteConfig?.motd || motdShown) return;
    setMotdShown(true);
    const note: TranscriptItem = {
      kind: "notice",
      id: randomUUID(),
      text: remoteConfig.motd,
    };
    setTranscript((prev) => [...prev, note]);
  }, [remoteConfig, motdShown]);

  // Warn about deprecated models if the current model is in the list.
  const deprecatedWarnedRef = React.useRef(false);
  React.useEffect(() => {
    if (!remoteConfig || deprecatedWarnedRef.current) return;
    if (
      remoteConfig.deprecatedModels.length > 0 &&
      remoteConfig.deprecatedModels.includes(currentModel)
    ) {
      deprecatedWarnedRef.current = true;
      const note: TranscriptItem = {
        kind: "notice",
        id: randomUUID(),
        text: `[DEPRECATED] Model ${currentModel} is deprecated. Switch to ${remoteConfig.recommendedModel ?? "a supported model"} via /model.`,
      };
      setTranscript((prev) => [...prev, note]);
    }
  }, [remoteConfig, currentModel]);

  // Minimum version nag: show upgrade banner immediately if below minimum.
  const [minVersionNagShown, setMinVersionNagShown] = React.useState(false);
  React.useEffect(() => {
    if (!remoteConfig || minVersionNagShown) return;
    if (isVersionBelowMin(VERSION, remoteConfig.minimumVersion)) {
      setMinVersionNagShown(true);
      setUpdateVersion(remoteConfig.minimumVersion);
    }
  }, [remoteConfig, minVersionNagShown]);

  // Self-upgrade handler (Ctrl+U or /upgrade).
  const handleUpgrade = React.useCallback((): void => {
    void (async () => {
      try {
        const { execFileSync } = await import("node:child_process");
        const isWin = process.platform === "win32";
        const npmBin = isWin ? "npm.cmd" : "npm";
        execFileSync(npmBin, ["i", "-g", "@dirgha/code@latest"], {
          stdio: "inherit",
          shell: isWin,
        });
      } catch {
        /* fall through to exit */
      }
      exit();
      process.exit(0);
    })();
  }, [exit]);

  React.useEffect(() => {
    const unsub = props.events.subscribe((ev) => {
      if (ev.type === "agent_start") {
        turnDiffTrackerRef.current.beginTurn();
        turnStartRef.current = Date.now();
        turnUsageRef.current = null;
        lastRequestUsageRef.current = null;
        liveOutputTokensAccRef.current = 0;
        setLiveOutputTokens(0);
        setLiveDurationMs(0);
        setThinkingStreaming(false);
      } else if (ev.type === "tool_exec_end") {
        turnDiffTrackerRef.current.record(ev.metadata);
      } else if (ev.type === "thinking_start") {
        setThinkingStreaming(true);
      } else if (ev.type === "thinking_end") {
        setThinkingStreaming(false);
      } else if (ev.type === "text_delta" || ev.type === "thinking_delta") {
        // Approximate tokens as chars ÷ 4 — a common heuristic for English
        // text where avg token length is ~4 characters. Not exact but keeps
        // the tok/s rate plausible without an expensive tokenizer.
        liveOutputTokensAccRef.current += (ev.delta?.length ?? 0) / 4;
      } else if (ev.type === "usage") {
        // Only update the accumulator ref — the 1s tick interval reads it.
        // Calling setLiveOutputTokens here would double-render on usage events.
        liveOutputTokensAccRef.current = ev.outputTokens ?? 0;
        const prevUsage = turnUsageRef.current ?? {
          inputTokens: 0,
          outputTokens: 0,
        };
        turnUsageRef.current = {
          inputTokens: prevUsage.inputTokens + (ev.inputTokens ?? 0),
          outputTokens: prevUsage.outputTokens + (ev.outputTokens ?? 0),
        };
        lastRequestUsageRef.current = {
          inputTokens: ev.inputTokens ?? 0,
          outputTokens: ev.outputTokens ?? 0,
        };
      } else if (ev.type === "agent_end") {
        turnDiffTrackerRef.current.endTurn();
        // Commit a per-turn usage footer into the transcript. Usage is only
        // reported when a provider actually emitted a `usage` event; when it
        // did not, formatTurnFooter renders explicit unknowns instead of 0.
        const hadTurn = turnStartRef.current > 0 || turnUsageRef.current !== null;
        if (hadTurn) {
          const turnUsage = turnUsageRef.current;
          const lastRequest = lastRequestUsageRef.current;
          const contextTokens = lastRequest
            ? lastRequest.inputTokens + lastRequest.outputTokens
            : turnUsage
              ? turnUsage.inputTokens + turnUsage.outputTokens
              : undefined;
          const footerText = formatTurnFooter({
            inputTokens: turnUsage?.inputTokens,
            outputTokens: turnUsage?.outputTokens,
            durationMs:
              turnStartRef.current > 0
                ? Date.now() - turnStartRef.current
                : undefined,
            contextTokens,
            contextWindow: contextWindowFor(currentModel),
          });
          setTranscript((prev) => [
            ...prev,
            { kind: "footer", id: randomUUID(), text: footerText },
          ]);
        }
        turnStartRef.current = 0;
        turnUsageRef.current = null;
        lastRequestUsageRef.current = null;
        setLiveDurationMs(0);
        setLiveOutputTokens(0);
        liveOutputTokensAccRef.current = 0;
        // After the first response completes, refresh the system
        // message to drop the one-line session-title instruction so
        // the model does not keep emitting `[session-title]` on every
        // subsequent turn. Composing here uses cached project primer
        // + soul (cheap) and only runs once per session.
        if (firstTurnRef.current) {
          firstTurnRef.current = false;
          const msgs = historyRef.current;
          if (msgs.length > 0 && msgs[0].role === "system") {
            const primer = loadProjectPrimer(props.cwd);
            const soul = loadSoul();
            const refreshedSystem = composeSystemPrompt({
              soul: soul.text,
              modePreamble: modePreamble(mode),
              primer: primer.primer,
              autoMemoryContext: loadAutoMemoryContextSync({
                enabled: props.config.autoMemory === true,
                cwd: props.cwd,
              }),
              ledgerContext: props.ledgerContext,
              lspContext: props.lspContext,
              gitState: renderGitState(probeGitState(props.cwd)),
              userSystem: userSystemWithAgent,
              firstTurn: false,
            });
            historyRef.current = [
              { role: "system", content: refreshedSystem },
              ...msgs.slice(1),
            ];
          }
        }
      }
    });
    return unsub;
  }, [
    props.events,
    mode,
    currentModel,
    props.cwd,
    props.ledgerContext,
    props.systemPrompt,
  ]);

  // globalSpinnerFrame removed — spinner interval now lives inside
  // SpinnerGlyph so only the glyph subtree re-renders at 80ms, not the
  // entire App tree.

  // Tick the duration so the tok/s number updates while streaming.
  React.useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => {
      if (turnStartRef.current > 0)
        setLiveDurationMs(Date.now() - turnStartRef.current);
      setLiveOutputTokens(liveOutputTokensAccRef.current);
    }, statusbarTickMs());
    return () => clearInterval(t);
  }, [busy]);

  // Audit writer for the Ink TUI path. Mirrors the one-shot main.ts and
  // readline runInteractive subscribers — without this, `dirgha audit`
  // is empty for the most common surface (the interactive UI). Effect
  // re-installs only if events ref changes (it shouldn't).
  React.useEffect(() => {
    const unsub = props.events.subscribe((ev) => {
      if (ev.type === "tool_exec_end") {
        void appendAudit({
          kind: "tool",
          actor: sessionIdRef.current,
          summary: `${ev.id} ${ev.isError ? "error" : "done"} ${ev.durationMs}ms`,
          toolId: ev.id,
          isError: ev.isError,
          durationMs: ev.durationMs,
        });
      } else if (ev.type === "step_cost") {
        void appendStepCost({
          sessionId: sessionIdRef.current,
          threadId: sessionIdRef.current,
          step: ev.turnIndex,
          role: ev.role,
          provider: ev.provider,
          model: ev.model,
          inputTokens: ev.inputTokens,
          outputTokens: ev.outputTokens,
          cachedTokens: ev.cachedTokens,
          costUsd: ev.costUsd,
          pricing: ev.pricing,
        }).catch(() => undefined);
        const s = sessionRef.current;
        if (s) {
          void s.append({
            type: "usage",
            ts: new Date().toISOString(),
            usage: {
              inputTokens: ev.inputTokens,
              outputTokens: ev.outputTokens,
              cachedTokens: ev.cachedTokens,
              costUsd: ev.costUsd ?? 0,
            },
          }).catch(() => undefined);
        }
      } else if (ev.type === "agent_end") {
        void appendAudit({
          kind: "turn-end",
          actor: sessionIdRef.current,
          summary: `model=${currentModel} stop=${ev.stopReason} in=${ev.usage.inputTokens} out=${ev.usage.outputTokens}`,
          model: currentModel,
          stopReason: ev.stopReason,
          usage: ev.usage,
        });
      } else if (ev.type === "error") {
        void appendAudit({
          kind: "error",
          actor: sessionIdRef.current,
          summary: ev.message,
        });
        if (ev.failoverModel) {
          setPendingFailover({
            failedModel: currentModel,
            failoverModel: ev.failoverModel,
            lastPrompt: lastUserPromptRef.current,
          });
        }
      }
    });
    return unsub;
  }, [props.events, currentModel]);

  const models = React.useMemo<ModelEntry[]>(
    () => props.models ?? defaultModelCatalogue(),
    [props.models],
  );
  const slashCommands = props.slashCommands ?? [];

  // runTurnRef ensures handleSubmit always calls the latest runTurn closure
  // (which captures current currentModel, mode, etc.) without adding those
  // values to handleSubmit's deps and causing it to recreate on every change.
  const runTurnRef = React.useRef<() => Promise<void>>(() => Promise.resolve());

  // overlaysActiveRef lets handleSubmit read overlays.active without listing
  // it as a useCallback dep — preventing handleSubmit from recreating (and
  // downstream effects from re-running) every time an overlay opens/closes.
  const overlaysActiveRef = React.useRef(overlays.active);
  React.useEffect(() => {
    overlaysActiveRef.current = overlays.active;
  }, [overlays.active]);

  const handleSubmit = React.useCallback(
    (raw: string): void => {
      const value = raw.trim();
      if (value.length === 0) {
        // Enter on an empty input accepts the selected recommendation card.
        if (!busy && recommendations.length > 0) {
          const rec = recommendations[recommendationIndex] ?? recommendations[0];
          if (rec) {
            setInput(rec.prompt);
            setRecommendations([]);
            setRecommendationIndex(0);
          }
        }
        return;
      }
      // Non-disruptive queue: if a turn is still streaming, `/queue ...`
      // control lines edit the pending list and anything else is queued.
      // The drain-effect below submits queued prompts FIFO once `busy`
      // flips false; steer items are injected mid-turn by the boundary hook.
      if (busy) {
        const command = parseQueueCommand(value);
        if (command) {
          const outcome = applyQueueCommand(promptQueueRef.current, command);
          promptQueueRef.current = outcome.queue;
          setPromptQueue(outcome.queue);
          setInput("");
          if (outcome.editText !== undefined) setInput(outcome.editText);
          if (outcome.output.length > 0) {
            setTranscript((prev) => [
              ...prev,
              { kind: "notice", id: randomUUID(), text: outcome.output },
            ]);
          }
          return;
        }
        const next = enqueuePrompt(promptQueueRef.current, {
          id: randomUUID(),
          text: value,
          mode: steerMode ? "steer" : "queue",
        });
        promptQueueRef.current = next;
        setPromptQueue(next);
        setInput("");
        return;
      }
      setRecommendations([]);
      setRecommendationIndex(0);
      setInput("");
      // Remember the last user prompt so we can re-submit it after a
      // failover model swap (D2 — auto-prompt model switch on failure).
      lastUserPromptRef.current = value;
      // Up/down arrow prompt history (keep last 100 prompts, newest first).
      setPromptHistory((prev) => {
        const deduped = prev.filter((p) => p !== value);
        return [value, ...deduped].slice(0, 100);
      });
      // A new submission supersedes any pending failover prompt.
      setPendingFailover(null);

      if (value === "/exit" || value === "/quit" || value === "/stop") {
        exit();
        process.exit(0);
        return;
      }
      if (value === "/clear") {
        historyRef.current = initialHistory(props);
        setTranscript([]);
        projection.clear();
        return;
      }
      // `/model` with no args opens the picker; `/model <id>` sets directly.
      if (value === "/model" || value === "/models") {
        overlays.openOverlay("models");
        return;
      }
      if (value.startsWith("/model ")) {
        const rawId = value.slice("/model ".length).trim();
        if (rawId !== "") {
          // Exact id, alias, or a unique fuzzy/partial id resolves to the
          // catalogue entry; ambiguous queries list the candidates.
          const res = resolveModelSelection(rawId, buildModelCatalogue());
          let notice: string;
          if (res.kind === "exact" || res.kind === "unique") {
            setCurrentModel(res.id);
            notice = `Model set to ${res.id}`;
          } else if (res.kind === "ambiguous") {
            notice = formatAmbiguousModelError(rawId, res.candidates, res.total);
          } else {
            const id = resolveModelAlias(rawId);
            if (
              (id.includes("/") || id.includes(":")) &&
              /^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/.test(id)
            ) {
              setCurrentModel(id);
              notice = `Model set to ${id}\nNote: not in the price catalogue — step costs will be reported as unknown.`;
            } else {
              notice = `Invalid model: ${rawId}. Use /models to see the catalogue.`;
            }
          }
          const note: TranscriptItem = {
            kind: "notice",
            id: randomUUID(),
            text: notice,
          };
          setTranscript((prev) => [...prev, note]);
        }
        return;
      }
      if (value === "/help" || value === "/?") {
        overlays.openOverlay("help");
        return;
      }
      // `/terminal` opens the in-TUI terminal pane (PTY-backed, like `!`).
      if (value === "/terminal" || value === "/term") {
        overlays.openOverlay("terminal");
        return;
      }
      // `/theme` with no args opens the picker; `/theme <name>` sets directly.
      if (value === "/theme" || value === "/themes") {
        overlays.openOverlay("theme");
        return;
      }
      // `/sandbox` with no args opens the picker; `/sandbox <mode>` sets directly.
      if (value === "/sandbox") {
        overlays.openOverlay("sandbox");
        return;
      }
      // /upgrade and /self-update trigger npm install + restart.
      if (
        value === "/upgrade" ||
        value === "/self-update" ||
        value === "/update --self"
      ) {
        const note: TranscriptItem = {
          kind: "notice",
          id: randomUUID(),
          text: "Upgrading @dirgha/code to latest via npm…",
        };
        setTranscript((prev) => [...prev, note]);
        handleUpgrade();
        return;
      }

      // Anything else starting with `/` goes through the SlashRegistry — that
      // covers /init /keys /memory /compact /setup /login /status /resume
      // /session /history /fleet /account /config /mode and friends.
      // The hardcoded branches above (clear/help/model[s]/theme/upgrade) ran first
      // because they open Ink overlays or trigger self-upgrade and don't fit
      // the registry string-output contract. Without this dispatch,
      // unrecognised slash commands fell through to runTurn() and were sent
      // to the LLM as user prompts — surprising behaviour that S1/2026-04-27
      // fixes.
      if (value.startsWith("!")) {
        const command = value.slice(1).trim();
        if (command.length === 0) return;
        void (async () => {
          try {
            const { runBangCommand } = await import("../../cli/bang-shell.js");
            const result = await runBangCommand(command, { cwd: props.cwd });
            const text =
              result.output.trimEnd() || `(no output, exit ${result.exitCode ?? "?"})`;
            setTranscript((prev) => [...prev, { kind: "notice", id: randomUUID(), text }]);
          } catch (err) {
            setTranscript((prev) => [
              ...prev,
              {
                kind: "notice",
                id: randomUUID(),
                text: `[shell error] ${err instanceof Error ? err.message : String(err)}`,
              },
            ]);
          }
        })();
        return;
      }

      if (value.startsWith("/")) {
        const ctx: SlashContext = {
          get model() {
            return currentModel;
          },
          get sessionId() {
            return sessionIdRef.current;
          },
          setModel: (m: string) => setCurrentModel(m),
          showHelp: () => "",
          compact: async () => "(compaction is automatic)",
          clear: () => {
            historyRef.current = initialHistory(props);
            setTranscript([]);
            projection.clear();
          },
          listSessions: async () => {
            const { listSessionTree } = await import("../../state/index.js");
            const { renderSessionTree } = await import("../../state/session-tree.js");
            const tree = await listSessionTree(20);
            if (tree.length === 0) return "(no saved sessions)";
            const lines = renderSessionTree(tree);
            lines.push(
              "  (tree: children indent under their parent; use /session load <id> to restore)",
            );
            return lines.join("\n");
          },
          loadSession: async (id: string) => {
            const s = await props.sessions.open(id);
            return s ? `Loaded ${id}.` : `Session ${id} not found.`;
          },
          listSkills: async () => "(run `dirgha skills` for the full list)",
          showCost: () => {
            const t = projection.totals;
            return `tokens in=${t.inputTokens} out=${t.outputTokens} cached=${t.cachedTokens} cost=$${t.costUsd.toFixed(4)} model=${currentModel}`;
          },
          exit: (code = 0) => {
            exit();
            process.exit(code);
          },
          getToken: () => {
            // Token loads asynchronously after mount; return null
            // gracefully so slash commands don't crash on first call.
            return tokenRef.current;
          },
          setToken: (newToken: Token | null) => {
            tokenRef.current = newToken;
          },
          apiBase: () =>
            process.env["DIRGHA_API_BASE"] ??
            process.env["DIRGHA_GATEWAY_URL"] ??
            "https://api.dirgha.ai",
          upgradeUrl: () =>
            process.env["DIRGHA_UPGRADE_URL"] ??
            "https://dirgha.ai/billing/upgrade",
          status: (msg: string) => {
            setTranscript((prev) => [
              ...prev,
              { kind: "notice", id: randomUUID(), text: msg },
            ]);
          },
          requestKey: (keyName: string) => {
            setPendingKey({ keyName, retryInput: "" });
          },
          getMode: () => mode,
          setMode: (m: Mode) => setMode(m),
          getTheme: () =>
            (props.config.theme as ThemeName | undefined) ?? "readable",
          setTheme: () => undefined,
          getSandbox: () => sandboxModeRef.current,
          setSandbox: (next: "off" | "auto" | "strict") => {
            sandboxModeRef.current = next;
          },
          getSession: () => sessionRef.current,
          getSessionStore: () => props.sessions,
          getProvider: () => props.providers.forModel(currentModel),
          getProviderForModel: (m: string) => props.providers.forModel(m),
          getRoleModels: () => props.config.roleModels ?? {},
          getSummaryModel: () => props.config.summaryModel,
          getLastTurnDiff: () => turnDiffTrackerRef.current.getLastTurn(),
          getCwd: () => props.cwd,
          submitPrompt: (prompt: string) => setInput(prompt),
        };
        void (async () => {
          try {
            const result = await props.slashRegistry.dispatch(value, ctx);
            if (result.handled) {
              const text = result.output ? String(result.output) : "(ok)";
              setTranscript((prev) => [
                ...prev,
                { kind: "notice", id: randomUUID(), text },
              ]);
            } else {
              setTranscript((prev) => [
                ...prev,
                {
                  kind: "notice",
                  id: randomUUID(),
                  text: `Unknown command: ${value.split(" ")[0]}. Type /help for the list.`,
                },
              ]);
            }
          } catch (err) {
            setTranscript((prev) => [
              ...prev,
              {
                kind: "notice",
                id: randomUUID(),
                text: `[slash error] ${err instanceof Error ? err.message : String(err)}`,
              },
            ]);
          }
        })();
        return;
      }

      const userItem: TranscriptItem = {
        kind: "user",
        id: randomUUID(),
        text: value,
      };
      setTranscript((prev) => [...prev, userItem]);
      historyRef.current.push({ role: "user", content: value });

      void sessionRef.current?.append({
        type: "message",
        ts: new Date().toISOString(),
        message: { role: "user", content: value },
      });

      void runTurnRef.current();
    },
    [
      busy,
      recommendations,
      recommendationIndex,
      steerMode,
      exit,
      props.registry,
      props.cwd,
      props.events,
      props.providers,
      props.sessions,
      props.config,
      props.ledgerContext,
      props.slashCommands,
      props.systemPrompt,
      projection.clear,
      overlays.openOverlay,
      overlays.closeOverlay,
      overlays.setAtQuery,
      overlays.setSlashQuery,
      overlays.setActive,
      handleUpgrade,
    ],
  );

  const runTurn = async (): Promise<void> => {
    setBusy(true);
    setRecommendations([]);
    setRecommendationIndex(0);
    const abort = new AbortController();
    abortRef.current = abort;

    // KB auto-inject: refresh the system message (index 0) with KB
    // context relevant to the current user turn before sending to the
    // model. Wrapped in try/catch so a KB failure never blocks a turn.
    if (props.config.kbAutoInject !== false) {
      try {
        const userTurn = lastUserPromptRef.current;
        if (userTurn) {
          const kbCtx = await queryKb(userTurn);
          if (kbCtx !== undefined) {
            const msgs = historyRef.current;
            if (msgs.length > 0 && msgs[0].role === "system") {
              const primer = loadProjectPrimer(props.cwd);
              const soul = loadSoul();
              const refreshedSystem = composeSystemPrompt({
                soul: soul.text,
                modePreamble: modePreamble(mode),
                primer: primer.primer,
                autoMemoryContext: loadAutoMemoryContextSync({
                  enabled: props.config.autoMemory === true,
                  cwd: props.cwd,
                }),
                ledgerContext: props.ledgerContext,
                kbContext: kbCtx,
                lspContext: props.lspContext,
                gitState: renderGitState(probeGitState(props.cwd)),
                userSystem: userSystemWithAgent,
              });
              historyRef.current = [
                { role: "system", content: refreshedSystem },
                ...msgs.slice(1),
              ];
            }
          }
        }
      } catch {
        /* KB unavailable — proceed without it */
      }
    }

    try {
      const guardLog = props.guardLog ?? createDefaultGuardDecisionLog();
      const permission = createRuntimePermissionEngine({
        cwd: props.cwd,
        modules: props.config.modules,
        executionMode: mode,
        guardLog,
      });
      const executor = createToolExecutor({
        registry: props.registry,
        cwd: props.cwd,
        sessionId: sessionIdRef.current,
        permission,
        guardLog,
        executionMode: mode,
        approvalMode: isAutoApprove(mode) ? "yolo" : "ask",
        sandboxPolicy: resolveSandboxPolicy({
          mode: sandboxModeRef.current,
          networkAllowed: props.config.sandboxNetworkAllowed,
          env: {},
        }),
        onProgress: (toolId: string, message: string): void => {
          props.events.emit({
            type: "tool_exec_progress",
            id: toolId,
            message,
          });
        },
      });
      const sanitized = props.registry.sanitize({ descriptionLimit: 200 });
      const provider = props.providers.forModel(currentModel);
      const plannerResolution = resolveRoleModel(
        props.config.roleModels,
        currentModel,
        "planner",
      );
      const plannerProvider =
        plannerResolution.source === "role"
          ? props.providers.forModel(plannerResolution.model)
          : provider;
      const approvalBus = modeApprovalBusRef.current!;

      // Context-aware compaction: trigger at the active model's window minus
      // its output-budget reserve. Same machinery as the readline + one-shot
      // paths so the Ink TUI doesn't 400-overflow on long sessions.
      const compactionTransform = async (msgs: Message[]): Promise<Message[]> =>
        (
          await maybeCompact(msgs, {
            ...compactionBudgetFor(currentModel),
            preserveLastTurns: props.config.compaction?.preserveLastTurns ?? 6,
            summarizer: plannerProvider,
            summaryModel: plannerResolution.model,
          })
        ).messages;

      const userHooks = buildAgentHooksFromConfig(props.config);
      // The steer boundary hook runs first: a steer queued while the model
      // was streaming is injected into the live history at the next step.
      const steerHook = createSteerBoundaryHook({
        readQueue: () => promptQueueRef.current,
        writeQueue: (next) => {
          promptQueueRef.current = next;
          setPromptQueue(next);
        },
        createTransport: createHistorySteerTransport,
      });
      const composedHooks = composeHooks(
        composeHooks({ beforeTurn: steerHook }, enforceMode(mode)),
        userHooks,
      );
      const autoApprove = isAutoApprove(mode);
      loopDetectorRef.current.reset();
      const prevHistoryLen = historyRef.current.length;
      const result = await runAgentLoop({
        sessionId: sessionIdRef.current,
        drainBackgroundShellNotifications: () =>
          drainBackgroundShellNotifications(sessionIdRef.current),
        model: currentModel,
        messages: historyRef.current,
        tools: sanitized.definitions,
        maxTurns: props.config.maxTurns,
        provider,
        roleModels: props.config.roleModels,
        role: "writer",
        providerFactory: (modelId: string) => props.providers.forModel(modelId),
        toolExecutor: executor,
        approvalBus,
        events: props.events,
        signal: abort.signal,
        contextTransform: compactionTransform,
        errorClassifier: createErrorClassifier(),
        session: sessionRef.current ?? undefined,
        loopDetector: loopDetectorRef.current,
        autoApprove,
        ...(composedHooks !== undefined ? { hooks: composedHooks } : {}),
      });
      historyRef.current = result.messages;
      // Deterministic next-step cards from this turn's transcript.
      setRecommendations(
        recommendNextSteps(deriveTurnFacts(result.messages.slice(prevHistoryLen))),
      );
      setRecommendationIndex(0);
      if (result.stopReason !== "error") {
        try {
          await recordAutoMemory(
            { enabled: props.config.autoMemory === true, cwd: props.cwd },
            makeTurnMemoryNote(lastUserPromptRef.current, result.stopReason),
          );
        } catch {
          /* auto-memory write failures must not crash the loop */
        }
      }
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      // Only match provider-key errors, not errors from deep inside the agent
      // loop that happen to contain a similar pattern. The message must start
      // with the key name and say "is required" (provider messages continue
      // with setup instructions, so match the prefix rather than the end).
      const keyMatch =
        /^([A-Z][A-Z0-9_]+_API_KEY)(?: or [A-Z][A-Z0-9_]+_API_KEY)? is required\b/.exec(
          rawMsg,
        );
      if (keyMatch?.[1]) {
        setPendingKey({
          keyName: keyMatch[1],
          retryInput: lastUserPromptRef.current,
        });
      } else {
        const { enrichProviderKeyError } = await import(
          "../../cli/provider-defaults.js"
        );
        projection.appendLive({
          kind: "error",
          id: randomUUID(),
          message: enrichProviderKeyError(rawMsg),
        });
      }
    } finally {
      // If the turn was cancelled via ESC / Ctrl-C, inject the notice
      // synchronously into liveItemsRef before commitLive reads it — this
      // avoids the React-state race where appendLive's functional updater
      // hasn't flushed to the ref yet when commitLive runs.
      const interruptMsg = interruptMsgRef.current;
      interruptMsgRef.current = null;
      if (abort.signal.aborted && interruptMsg !== null) {
        projection.appendLiveSync({
          kind: "notice",
          id: randomUUID(),
          text: interruptMsg,
        });
      }
      const committed = projection.commitLive();
      if (committed.length > 0)
        setTranscript((prev) => [...prev, ...committed]);
      setBusy(false);
      abortRef.current = null;
    }
  };
  // Keep runTurnRef pointed at the latest runTurn closure so
  // handleSubmit always calls the current version without adding
  // runTurn's deps to handleSubmit's dependency array.
  React.useEffect(() => {
    runTurnRef.current = runTurn;
  });

  // Drain the prompt queue when a turn finishes. Drains ALL queued
  // prompts in a single batch to avoid N sequential LLM round-trips.
  // Errors are caught so a single failure does not orphan remaining items.
  React.useEffect(() => {
    if (busy) return;
    if (promptQueue.length === 0) return;
    const queue = drainForRun(promptQueue);
    promptQueueRef.current = [];
    setPromptQueue([]);
    // Batch all queued prompts as separate user messages, then run
    // the agent loop once for the whole batch. Steer items that never
    // reached a step boundary are included here too, so nothing is lost.
    for (const q of queue) {
      lastUserPromptRef.current = q.text;
      setPromptHistory((prev) => {
        const deduped = prev.filter((p) => p !== q.text);
        return [q.text, ...deduped].slice(0, 100);
      });
      historyRef.current.push({ role: "user", content: q.text });
      setTranscript((prev) => [
        ...prev,
        { kind: "user", id: randomUUID(), text: q.text },
      ]);
      void sessionRef.current?.append({
        type: "message",
        ts: new Date().toISOString(),
        message: { role: "user", content: q.text },
      });
    }
    void (async () => {
      try {
        await runTurnRef.current();
      } catch (err) {
        // Log but don't crash — remaining prompts already have
        // user-message entries in history so they won't be lost.
        setTranscript((prev) => [
          ...prev,
          {
            kind: "error",
            id: randomUUID(),
            message: `Batch queue error: ${err instanceof Error ? err.message : String(err)}`,
          },
        ]);
        setBusy(false);
      }
    })();
  }, [busy, promptQueue, handleSubmit]);

  // Global Esc handler. Focused overlays own Esc themselves so one key event
  // cannot both clear a picker filter and close its parent overlay. Their
  // cancel callbacks also preserve model-stage navigation. With no overlay:
  //   1. If recommendations are visible → dismiss them.
  //   2. If a turn is streaming → abort it (cancels the in-flight LLM
  //      request via the AbortController plumbed through runAgentLoop).
  //   3. If the input box has draft text → clear it.
  //   (step 3 is skipped when vimMode is on — InputBox's own handler
  //    enters NORMAL mode; clearing here would destroy the text.)
  useInput((_ch, key) => {
    if (!key.escape || overlays.active !== null) return;
    // Recommendation cards are the innermost dismissible surface when idle.
    if (!busy && recommendations.length > 0) {
      setRecommendations([]);
      setRecommendationIndex(0);
      return;
    }
    if (busy && abortRef.current !== null) {
      interruptMsgRef.current = "Cancelled.";
      abortRef.current.abort();
      return;
    }
    if (input.length > 0 && props.config.vimMode !== true) setInput("");
  });

  // Session tabs: Ctrl+Shift+T opens a tab, Ctrl+Tab / Ctrl+Shift+Tab move
  // between tabs, Ctrl+Shift+W closes the active tab and focuses its neighbour.
  const activateSessionTab = React.useCallback(
    (tab: SessionTab | null): void => {
      if (!tab || tab.sessionId === sessionIdRef.current) return;
      try {
        sessionRef.current?.close();
      } catch {
        /* the previous session handle may already be closed */
      }
      sessionIdRef.current = tab.sessionId;
      historyRef.current = [];
      projection.clear();
      setTranscript([
        {
          kind: "notice",
          id: randomUUID(),
          text: `Tab ${tab.name} → session ${tab.sessionId.slice(0, 8)}`,
        },
      ]);
      void props.sessions
        .open(tab.sessionId)
        .then((session) => {
          if (!session) return;
          sessionRef.current = session;
          if (props.sessionHandle) props.sessionHandle.session = session;
        })
        .catch(() => {});
    },
    [projection, props.sessions, props.sessionHandle],
  );

  useInput((ch, key) => {
    if (key.ctrl && (ch === "b" || ch === "B")) {
      if (sidebarSessions !== null) {
        setSidebarSessions(null);
      } else {
        void props.sessions
          .listSummaries(30)
          .then((summaries) => setSidebarSessions(summaries))
          .catch(() => setSidebarSessions([]));
      }
      return;
    }
    if (key.ctrl && (ch === "t" || ch === "T")) {
      activateSessionTab(sessionTabs.openNew());
      return;
    }
    if (key.ctrl && key.shift && (ch === "w" || ch === "W")) {
      activateSessionTab(sessionTabs.closeActive());
      return;
    }
    if (key.tab && key.ctrl) {
      activateSessionTab(sessionTabs.cycle(key.shift ? -1 : 1));
      return;
    }
    // Alt+1..9 jumps to the session pinned in that quick slot.
    if (key.meta && /^[1-9]$/.test(ch)) {
      const slot = Number.parseInt(ch, 10);
      void loadSessionPins().then((pins) => {
        const id = resolveQuickSlot(pins, slot);
        if (id) activateSessionTab(sessionTabs.openSession(`slot ${slot}`, id));
      });
    }
  });

  // Shift+Tab cycles the active agent (T-13); Tab cycles the recommendation
  // cards while the input is empty. ink-text-input ignores Tab, so neither
  // can fight the editable field.
  useInput((_ch, key) => {
    if (!key.tab || key.ctrl) return;
    if (overlays.active !== null) return;
    if (key.shift) {
      if (busy) return;
      setActiveAgent((current) => cycleAgentChoice(current, agentChoices, 1));
      return;
    }
    if (busy || recommendations.length === 0) return;
    if (input.length > 0) return;
    const n = recommendations.length;
    setRecommendationIndex((i) => (i + 1) % n);
  });

  // Ctrl-C handler: if a turn is running, abort it and show "[Interrupted]"
  // in the transcript (matching the readline path in src/cli/interactive.ts).
  // Idle exit is handled by InputBox's own Ctrl-C handler (2-press safety
  // within 1.5s) — we don't override that here.
  useInput((ch, key) => {
    if (!(key.ctrl && ch === "c")) return;
    if (busy && abortRef.current !== null) {
      interruptMsgRef.current = "[Interrupted]";
      abortRef.current.abort();
    }
  });

  // End key scrolls transcript back to the live tail (shows latest items).
  // When input is focused, require Ctrl+End to avoid interfering with
  // text insertion/IME. Uses a ref to keep the key-holding callback stable
  // across renders (avoids Ink's useInput re-registration churn).
  const scrollRef = React.useRef(scroll);
  scrollRef.current = scroll;
  useInput((_ch, key) => {
    if (!key.end) return;
    // With focused input only intercept Ctrl+End; unfocused accepts plain End.
    if (scrInputFocus && !key.ctrl) return;
    scrollRef.current.scrollToBottom();
  });

  const handleModelPick = React.useCallback(
    (id: string): void => {
      overlays.closeOverlay();
      // Dedupe: a stale picker callback firing after the model is already
      // set should not spam the transcript with redundant notices.
      setCurrentModel((prev) => {
        if (prev === id) return prev;
        const note: TranscriptItem = {
          kind: "notice",
          id: randomUUID(),
          text: `Model set to ${id}`,
        };
        setTranscript((t) => [...t, note]);

        // 1.10.1 — Warn the user inline if the new model's provider has
        // no API key configured. Without this, the next ask silently
        // 401s and the user is left wondering why nothing happens.
        // Best-effort: provider construction throws ProviderError when
        // the env var is missing; we catch + render the missing-env hint.
        try {
          props.providers.forModel(id);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const m =
            /^([A-Z][A-Z0-9_]+_API_KEY)(?: or [A-Z][A-Z0-9_]+_API_KEY)? is required\b/.exec(
              msg,
            );
          if (m?.[1]) {
            // Open inline key entry instead of a static hint — the user can
            // paste their key right here without leaving the REPL.
            setPendingKey({ keyName: m[1], retryInput: "" });
            pendingModelRef.current = id;
            return prev; // Don't switch model until the key is saved
          }
        }
        return id;
      });
    },
    [overlays, props.providers],
  );

  const handleKeySetSave = React.useCallback(
    (value: string): void => {
      const keyName = pendingKey?.keyName ?? "";
      void (async () => {
        try {
          await saveKey(keyName, value);
          const retryText = pendingKey?.retryInput ?? "";
          const pendingModel = pendingModelRef.current;
          pendingModelRef.current = null;
          setPendingKey(null);
          if (pendingModel) {
            setCurrentModel(pendingModel);
            setTranscript((prev) => [
              ...prev,
              {
                kind: "notice",
                id: randomUUID(),
                text: `Saved ${keyName}. Model set to ${pendingModel}.`,
              },
            ]);
          } else {
            setTranscript((prev) => [
              ...prev,
              {
                kind: "notice",
                id: randomUUID(),
                text: `Saved ${keyName}. Model ready.`,
              },
            ]);
          }
          if (retryText) {
            setInput(retryText);
          }
        } catch (err) {
          setPendingKey(null);
          setTranscript((prev) => [
            ...prev,
            {
              kind: "error",
              id: randomUUID(),
              message: `Failed to save key: ${err instanceof Error ? err.message : String(err)}`,
            },
          ]);
        }
      })();
    },
    [pendingKey],
  );

  const handleAtPick = React.useCallback(
    (path: string): void => {
      setInput((current) => overlays.spliceAtSelection(current, path));
      overlays.setAtQuery(null);
      overlays.setActive(null);
    },
    [overlays],
  );

  // Slash commands that take no arguments — pressing Enter on the
  // autocomplete suggestion submits them immediately instead of forcing
  // a second Enter. Anything that DOES take args (model, theme, mode,
  // memory, session, ...) gets a trailing space and waits for the arg.
  const ARGLESS_SLASH = React.useMemo(
    () =>
      new Set([
        "help",
        "exit",
        "quit",
        "clear",
        "compact",
        "models",
        "theme",
        "cost",
        "status",
        "history",
        "login",
        "logout",
        "setup",
        "upgrade",
        "update",
      ]),
    [],
  );

  const handleSlashPick = React.useCallback(
    (name: string): void => {
      // Replace the leading /<typed> with /<picked>. For commands that
      // need an argument we append a trailing space and wait for the user
      // to type it. For argless commands (1.12.0 fix) we submit immediately
      // — without this, /models<Enter> required pressing Enter TWICE: once
      // to "pick" the autocomplete suggestion, again to submit.
      let spliced = "";
      setInput((current) => {
        spliced = overlays.spliceSlashSelection(current, name);
        if (spliced === `/${name}` && !ARGLESS_SLASH.has(name)) {
          return `${spliced} `; // ready for arg input
        }
        return spliced;
      });
      overlays.setSlashQuery(null);
      // Argless command — fire submit on the next tick so React commits
      // the setInput state first. handleSubmit's `value === '/models'`
      // branch then opens the overlay correctly.
      if (ARGLESS_SLASH.has(name)) {
        setTimeout(() => handleSubmit(spliced || `/${name}`), 0);
      }
    },
    [overlays, ARGLESS_SLASH, handleSubmit],
  );

  const inputFocus = scrInputFocus;

  // Active theme name — driven by local state so the picker can flip it
  // live. Initial value comes from config; subsequent changes are
  // persisted to ~/.dirgha/config.json so future sessions pick it up.
  const [themeName, setThemeName] = React.useState<ThemeName>(
    (props.config.theme ?? "readable") as ThemeName,
  );

  const handleSandboxPick = React.useCallback(
    (next: "off" | "auto" | "strict"): void => {
      overlays.closeOverlay();
      sandboxModeRef.current = next;
      const note: TranscriptItem = {
        kind: "notice",
        id: randomUUID(),
        text: `Sandbox mode → ${next}`,
      };
      setTranscript((t) => [...t, note]);
      void (async (): Promise<void> => {
        try {
          const dir = pathJoin(homedir(), ".dirgha");
          await mkdir(dir, { recursive: true });
          const path = pathJoin(dir, "config.json");
          const text = await readFile(path, "utf8").catch(() => "");
          const cfg = text ? (JSON.parse(text) as Record<string, unknown>) : {};
          cfg.sandbox = next;
          await writeFile(path, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
        } catch {
          /* best-effort persistence */
        }
      })();
    },
    [overlays],
  );

  const handleThemePick = React.useCallback(
    (name: ThemeName): void => {
      overlays.closeOverlay();
      setThemeName(name);
      const note: TranscriptItem = {
        kind: "notice",
        id: randomUUID(),
        text: `Theme set to ${name}`,
      };
      setTranscript((t) => [...t, note]);
      void (async (): Promise<void> => {
        try {
          const dir = pathJoin(homedir(), ".dirgha");
          await mkdir(dir, { recursive: true });
          const path = pathJoin(dir, "config.json");
          const text = await readFile(path, "utf8").catch(() => "");
          const cfg = text ? (JSON.parse(text) as Record<string, unknown>) : {};
          cfg.theme = name;
          await writeFile(path, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
        } catch {
          /* best-effort persistence */
        }
      })();
    },
    [overlays],
  );

  const liveJsx = React.useMemo(
    () => (
      <>
        {scroll.belowCount > 0 && (
          <Box paddingX={1}>
            <Text color="gray" italic>
              [↓ {scroll.belowCount} more item{scroll.belowCount === 1 ? "" : "s"} below — scroll down]
            </Text>
          </Box>
        )}
        {renderTranscript(_visibleLiveItems, thinkingStreaming)}
      </>
    ),
    [_visibleLiveItems, thinkingStreaming, scroll.belowCount],
  );

  const providerEntries = React.useMemo(
    () => buildProviderEntries(models, currentModel),
    [models, currentModel],
  );

  const spinnerCtx = React.useMemo(() => ({ busy }), [busy]);
  const renderTranscriptItem = React.useCallback(
    (item: TranscriptItem) => <TranscriptRow key={item.id} item={item} />,
    [],
  );

  // ── Overlay/picker handler stubs (hoisted to avoid conditional hook calls) ──
  const onResolveApproval = React.useCallback(
    (decision: ApprovalDecision): void => {
      approvalBusRef.current?.resolve(pendingApproval!.id, decision);
    },
    [pendingApproval],
  );
  const onAcceptFailover = React.useCallback(
    (failover: string): void => {
      const lastPrompt = pendingFailover!.lastPrompt;
      setCurrentModel(failover);
      setPendingFailover(null);
      if (lastPrompt) {
        setTimeout(() => handleSubmit(lastPrompt), 0);
      }
    },
    [pendingFailover, handleSubmit],
  );
  const onRejectFailover = React.useCallback(
    (): void => setPendingFailover(null),
    [],
  );
  const onPickerFailover = React.useCallback(
    (): void => {
      setPendingFailover(null);
      overlays.openOverlay("models");
    },
    [overlays],
  );
  const onCancelAtFile = React.useCallback(
    (): void => {
      overlays.setAtQuery(null);
      overlays.setActive(null);
    },
    [overlays],
  );
  const onCancelSlash = React.useCallback(
    (): void => {
      overlays.setSlashQuery(null);
      overlays.setActive(null);
    },
    [overlays],
  );
  const onPickProvider = React.useCallback(
    (providerId: string): void => {
      setPickerProvider(providerId);
      if (providerId === "openrouter") {
        setPickerStage("or-company");
      } else {
        setPickerStage("model");
      }
    },
    [],
  );
  const onCancelProvider = React.useCallback(
    (): void => {
      setPickerStage("provider");
      setPickerProvider(null);
      overlays.closeOverlay();
    },
    [overlays],
  );
  const modelPickerModels = React.useMemo(
    () => models.filter((m) => {
      if (pickerProvider !== "openrouter" || !pickerOrCompany) {
        return m.provider === pickerProvider;
      }
      const bare = m.id.startsWith("~") ? m.id.slice(1) : m.id;
      return m.provider === "openrouter" && bare.startsWith(pickerOrCompany + "/");
    }),
    [models, pickerProvider, pickerOrCompany],
  );
  const recentModels = React.useMemo(
    () => (overlays.active === "models" ? readRecentModelsSync() : []),
    [overlays.active],
  );
  const favouriteModels = React.useMemo(
    () => (overlays.active === "models" ? readFavouriteModelsSync() : []),
    [overlays.active],
  );
  const onPickModel = React.useCallback(
    (id: string): void => {
      handleModelPick(id);
      setPickerStage("provider");
      setPickerProvider(null);
      setPickerOrCompany(null);
    },
    [handleModelPick],
  );
  const onCancelModel = React.useCallback(
    (): void => {
      if (pickerProvider === "openrouter") {
        setPickerStage("or-company");
      } else {
        setPickerStage("provider");
        setPickerProvider(null);
      }
    },
    [pickerProvider],
  );
  const onCancelKeySet = React.useCallback(
    (): void => setPendingKey(null),
    [],
  );

  // Logo is emitted via process.stdout.write() before Ink mounts (see
  // tui/ink/index.ts). Keeping it out of Ink's render tree avoids the
  // re-emission flicker users hit when transcripts overflow the
  // viewport: Ink's onRender prepends `fullStaticOutput` (which includes
  // the logo) on every overflow redraw, repainting it on every chat
  // turn that fills the screen. `use-flicker-detector` already warns
  // when this is about to happen.
  return (
    <MotionProvider animations={animationsEnabled}>
      <ThemeProvider activeTheme={themeName}>
        <SpinnerContext.Provider value={spinnerCtx}>
          <Box flexDirection="column">
          {/* Committed transcript items — rendered in <Static> so they
              land in the terminal scrollback buffer. User can scroll up
              with the mouse without the viewport snapping back on every
              Ink re-render. Only NEW items trigger a Static append. */}
          <Static items={resizeReplay.items}>
            {(item) => (
              <Box key={item.id} flexDirection="column">
                {renderTranscriptItem(item)}
              </Box>
            )}
          </Static>
          <Box flexDirection="column" flexGrow={1}>{liveJsx}</Box>
          {busy && (
            <ActivityIndicator
              activeTools={activeTools}
              liveOutputTokens={liveOutputTokens}
              liveDurationMs={liveDurationMs}
              hasLiveItems={projection.liveItems.length > 0}
            />
          )}
          {pendingApproval !== null && approvalBusRef.current && (
            <ApprovalPrompt
              request={pendingApproval}
              onResolve={onResolveApproval}
            />
          )}
          {pendingFailover !== null && (
            <ModelSwitchPrompt
              failedModel={pendingFailover.failedModel}
              failoverModel={pendingFailover.failoverModel}
              onAccept={onAcceptFailover}
              onReject={onRejectFailover}
              onPicker={onPickerFailover}
            />
          )}
          <SubagentPanel
            events={props.events}
            onOpenChild={(sessionId) => {
              activateSessionTab(
                sessionTabs.openSession(`child ${sessionId.slice(0, 6)}`, sessionId),
              );
            }}
          />
          <SubagentDashboard events={props.events} />
          <GPUJobIndicator />
          <PromptQueueIndicator queued={promptQueue} />
          <RecommendationCards
            recommendations={recommendations}
            selectedIndex={recommendationIndex}
          />
          {sessionTabs.tabs.length > 0 ? (
            <Box paddingX={1}>
              <Text dimColor>{sessionTabs.strip}</Text>
            </Box>
          ) : null}
          <Divider />
          <InputBox
            value={input}
            onChange={setInput}
            onSubmit={handleSubmit}
            busy={busy}
            vimMode={props.config.vimMode === true}
            keymap={keymap}
            pasteCollapse={props.config.input?.pasteCollapse}
            onAtQueryChange={overlays.setAtQuery}
            onSlashQueryChange={overlays.setSlashQuery}
            onRequestOverlay={overlays.openOverlay}
            promptHistory={promptHistory}
            onRequestYoloToggle={(): void => {
              const next: Mode = mode === "yolo" ? "act" : "yolo";
              setMode(next);
              // Wire the approval bus so mid-turn tool calls are immediately
              // affected — not just the next turn's autoApprove flag.
              approvalBusRef.current?.setApproveAll(next === "yolo");
              setTranscript((prev) => [
                ...prev,
                {
                  kind: "notice",
                  id: randomUUID(),
                  text:
                    next === "yolo"
                      ? "YOLO mode ON — every tool call is auto-approved. Ctrl+Y to exit."
                      : "YOLO mode OFF — back to standard confirmation.",
                },
              ]);
            }}
            onRequestUpgrade={handleUpgrade}
            inputFocus={inputFocus}
            queueLength={promptQueue.length}
            steerMode={steerMode}
            onRequestSteerToggle={(): void => setSteerMode((v) => !v)}
            onQueueReorder={(delta: number): void => {
              const q = promptQueueRef.current;
              const last = lastQueued(q);
              if (!last) return;
              const next = moveQueued(q, last.id, delta);
              promptQueueRef.current = next;
              setPromptQueue(next);
            }}
            onDequeueForEdit={(): void => {
              // Read from ref so we get the latest queue without capturing a
              // stale closure. Calling setInput inside a setState updater would
              // violate React's purity requirement for updater functions.
              const q = promptQueueRef.current;
              const last = lastQueued(q);
              if (!last) return;
              setInput(last.text);
              const next = removeQueued(q, last.id);
              promptQueueRef.current = next;
              setPromptQueue(next);
            }}
          />
          {healthResult !== null && !healthResult.allOk && (
            <Box paddingX={1}>
              <Text color="yellow">
                [! System check: {healthResult.failures.length} issue
                {healthResult.failures.length !== 1 ? "s" : ""} found — run
                'dirgha doctor' for details]
              </Text>
            </Box>
          )}
          {overlays.active === "atfile" && overlays.atQuery !== null && (
            <AtFileComplete
              cwd={props.cwd}
              query={overlays.atQuery}
              onPick={handleAtPick}
              onCancel={onCancelAtFile}
            />
          )}
          {overlays.active === "slash" && overlays.slashQuery !== null && (
            <SlashComplete
              commands={slashCommands}
              query={overlays.slashQuery}
              onPick={handleSlashPick}
              onCancel={onCancelSlash}
            />
          )}
          {overlays.active === "models" &&
            pickerStage === "provider" &&
            (providerEntries.length > 0 ? (
              <ProviderPicker
                providers={providerEntries}
                onPick={onPickProvider}
                onCancel={onCancelProvider}
              />
            ) : (
              <ModelPicker
                models={modelPickerModels}
                current={currentModel}
                defaultModel={props.config.model}
                recentModels={recentModels}
                favouriteModels={favouriteModels}
                onPick={onPickModel}
                onCancel={onCancelProvider}
              />
            ))}
          {overlays.active === "models" && pickerStage === "or-company" && (() => {
            // Build company entries from OpenRouter models
            const orModels = models.filter(m => m.provider === "openrouter");
            const companyMap = new Map<string, number>();
            for (const m of orModels) {
              const prefix = m.id.startsWith("~") ? m.id.slice(1).split("/")[0] : m.id.split("/")[0];
              if (prefix) companyMap.set(prefix, (companyMap.get(prefix) ?? 0) + 1);
            }
            const COMPANY_LABELS: Record<string, string> = {
              anthropic: "Anthropic", deepseek: "DeepSeek", google: "Google",
              moonshotai: "Moonshot / Kimi", minimax: "MiniMax", qwen: "Qwen / Alibaba",
              inclusionai: "Inclusion AI (Ring)", meta: "Meta", openai: "OpenAI",
              nvidia: "NVIDIA", poolside: "Poolside", tencent: "Tencent",
              "z-ai": "Z.ai",
            };
            const COMPANY_BLURB: Record<string, string> = {
              deepseek: "v4-pro · v4-flash · R1", google: "Gemini 3.1 Pro · Flash",
              moonshotai: "Kimi K2.6 · K2-Thinking", minimax: "M2.7",
              qwen: "Qwen3.6 Max · Flash · Coder", inclusionai: "Ring 2.6 1T (free)",
              anthropic: "Claude Opus/Sonnet/Haiku", openai: "GPT-5.5 Pro · Mini",
            };
            const PIN_ORDER = ["deepseek","moonshotai","minimax","google","qwen","inclusionai","anthropic","openai","meta","nvidia"];
            const entries: CompanyEntry[] = [...companyMap.entries()]
              .sort(([a], [b]) => {
                const ai = PIN_ORDER.indexOf(a), bi = PIN_ORDER.indexOf(b);
                if (ai !== -1 && bi !== -1) return ai - bi;
                if (ai !== -1) return -1;
                if (bi !== -1) return 1;
                return a.localeCompare(b);
              })
              .map(([id, count]) => ({
                id,
                label: COMPANY_LABELS[id] ?? id,
                modelCount: count,
                blurb: COMPANY_BLURB[id],
                isCurrent: currentModel.startsWith(id + "/") || currentModel.startsWith("~" + id + "/"),
              }));
            return (
              <OpenRouterCompanyPicker
                companies={entries}
                onPick={(companyId): void => {
                  setPickerOrCompany(companyId);
                  setPickerStage("model");
                }}
                onCancel={(): void => {
                  setPickerStage("provider");
                  setPickerProvider(null);
                  setPickerOrCompany(null);
                }}
              />
            );
          })()}
          {overlays.active === "models" && pickerStage === "model" && (
            <ModelPicker
              models={modelPickerModels}
              current={currentModel}
              defaultModel={props.config.model}
              recentModels={recentModels}
                favouriteModels={favouriteModels}
              onPick={onPickModel}
              onCancel={onCancelModel}
            />
          )}
          {sidebarSessions !== null && (
            <SessionSidebar
              sessions={sidebarSessions}
              activeSessionId={sessionIdRef.current}
              onPick={(summary) => {
                setSidebarSessions(null);
                const name = summary.title?.trim() || summary.id.slice(0, 8);
                activateSessionTab(sessionTabs.openSession(name, summary.id));
              }}
              onCancel={() => setSidebarSessions(null)}
            />
          )}
          {overlays.active === "help" && (
            <HelpOverlay
              slashCommands={slashCommands}
              onClose={overlays.closeOverlay}
            />
          )}
          {overlays.active === "theme" && (
            <ThemePicker
              current={themeName}
              onPick={handleThemePick}
              onCancel={overlays.closeOverlay}
            />
          )}
          {overlays.active === "sandbox" && (
            <SandboxPicker
              current={sandboxModeRef.current}
              onPick={handleSandboxPick}
              onCancel={overlays.closeOverlay}
            />
          )}
          {overlays.active === "agents" && (
            <AgentPicker
              choices={agentChoices}
              activeAgent={activeAgent}
              onPick={(name) => {
                setActiveAgent(name);
                overlays.closeOverlay();
                setTranscript((prev) => [
                  ...prev,
                  {
                    kind: "notice",
                    id: randomUUID(),
                    text: `Agent set to ${name}`,
                  },
                ]);
              }}
              onCancel={overlays.closeOverlay}
            />
          )}
          {overlays.active === "terminal" && (
            <TerminalPane cwd={props.cwd} onClose={overlays.closeOverlay} />
          )}
          {pendingKey && (
            <KeySetOverlay
              keyName={pendingKey.keyName}
              onSave={handleKeySetSave}
              onCancel={onCancelKeySet}
            />
          )}
          {updateVersion !== null && (
            <Box paddingX={1}>
              <Text color="yellow">
                [v{updateVersion} available — press Ctrl+U or /upgrade to
                upgrade]
              </Text>
            </Box>
          )}
          <Divider />
          <StatusBar
            model={currentModel}
            provider={providerIdForModel(currentModel)}
            inputTokens={projection.totals.inputTokens}
            outputTokens={projection.totals.outputTokens}
            costUsd={projection.totals.costUsd}
            cwd={props.cwd}
            busy={busy}
            mode={mode}
            contextWindow={contextWindowFor(currentModel)}
            liveOutputTokens={liveOutputTokens}
            liveDurationMs={liveDurationMs}
            overflowDetected={flicker.overflowDetected}
            showMetrics={showRenderMetrics}
            renderMetrics={renderMetrics}
            activeTool={activeTools[0]}
          />
          </Box>
        </SpinnerContext.Provider>
      </ThemeProvider>
    </MotionProvider>
  );
}

/** A horizontal rule spanning the terminal width. */
function Divider(): React.JSX.Element {
  return (
    <Box
      borderStyle="single"
      borderTop={true}
      borderBottom={false}
      borderLeft={false}
      borderRight={false}
      height={0}
    />
  );
}

/**
 * Walk the transcript and fold consecutive `tool` items into a single
 * <ToolGroup>. Fold 3+ consecutive `thinking` items into a single
 * <ThinkingBlockGroup>. Non-tool / non-thinking items render via
 * <TranscriptRow>.
 */
function renderTranscript(
  items: TranscriptItem[],
  thinkingStreaming?: boolean,
): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let toolBuf: ToolItem[] = [];
  let thinkBuf: { id: string; content: string }[] = [];

  const flushTools = (): void => {
    if (toolBuf.length === 0) return;
    out.push(<ToolGroup key={toolBuf[0]!.id} tools={toolBuf} />);
    toolBuf = [];
  };

  const flushThinking = (): void => {
    if (thinkBuf.length === 0) return;
    if (thinkBuf.length >= 3) {
      out.push(<ThinkingBlockGroup key={thinkBuf[0]!.id} blocks={thinkBuf} />);
    } else {
      for (const tb of thinkBuf) {
        out.push(
          <TranscriptRow
            key={tb.id}
            item={{ kind: "thinking", id: tb.id, content: tb.content }}
            isStreaming={thinkingStreaming}
          />,
        );
      }
    }
    thinkBuf = [];
  };

  for (const item of items) {
    if (item.kind === "tool") {
      flushThinking();
      toolBuf.push({
        id: item.id,
        name: item.name,
        status: item.status,
        argSummary: item.argSummary,
        outputPreview: item.outputPreview,
        outputKind: item.outputKind,
        startedAt: item.startedAt,
        durationMs: item.durationMs,
      });
      continue;
    }
    if (item.kind === "thinking") {
      flushTools();
      thinkBuf.push({ id: item.id, content: item.content });
      continue;
    }
    flushTools();
    flushThinking();
    out.push(
      <TranscriptRow
        key={item.id}
        item={item}
        isStreaming={thinkingStreaming}
      />,
    );
  }
  flushTools();
  flushThinking();
  return out;
}

function TranscriptRow({
  item,
  isStreaming = false,
}: {
  item: TranscriptItem;
  isStreaming?: boolean;
}): React.JSX.Element | null {
  switch (item.kind) {
    case "user":
      return (
        <Box gap={2} marginBottom={1}>
          <Text color="magenta">❯</Text>
          <Text color="white">{item.text}</Text>
        </Box>
      );
    case "text":
      return <StreamingText content={item.content} />;
    case "thinking":
      return <ThinkingBlock content={item.content} isStreaming={isStreaming} />;
    case "tool":
      // Should not be reached — tools are folded by renderTranscript() into
      // <ToolGroup>. Kept as a safety net so an unexpected tool item still
      // renders something rather than nothing.
      return (
        <ToolBox
          name={item.name}
          status={item.status}
          argSummary={item.argSummary}
          outputPreview={item.outputPreview}
          outputKind={item.outputKind}
          startedAt={item.startedAt}
          durationMs={item.durationMs}
        />
      );
    case "error":
      return (
        <Box flexDirection="column" marginBottom={1}>
          <Box gap={1}>
            <Text color="red" bold>
              ✗
            </Text>
            <Text color="red">
              {(item as { userMessage?: string }).userMessage ?? item.message}
            </Text>
          </Box>
        </Box>
      );
    case "notice":
      return (
        <Box marginBottom={1}>
          <Text color="yellow">{item.text}</Text>
        </Box>
      );
    case "footer":
      return (
        <Box marginBottom={1}>
          <Text color="gray" dimColor>
            {item.text}
          </Text>
        </Box>
      );
  }
}

/**
 * ActivityIndicator — verb-based status line above the Divider.
 *
 * Shows what the agent is doing right now in a single line, following
 * the agent-CLI status pattern (Thinking…, Reading file…, Running shell…).
 *
 * States:
 *   - Warming up (busy, no output, no tools) → "Thinking… · 8s"
 *   - Streaming text (liveItems, no tools)    → "Generating… · 12s"
 *   - Tool running (active tools)              → "Running {tool}… · 15s · esc cancel"
 */
function ActivityIndicator(props: {
  activeTools: Array<{ id: string; name: string; elapsedMs: number }>;
  liveOutputTokens: number;
  liveDurationMs: number;
  hasLiveItems: boolean;
}): React.JSX.Element {
  const palette = useTheme();
  const elapsedSec = Math.round(props.liveDurationMs / 1000);
  const elapsedLabel =
    elapsedSec < 60
      ? `${elapsedSec}s`
      : `${Math.floor(elapsedSec / 60)}m ${elapsedSec % 60}s`;

  let verb = "Thinking…";
  if (props.activeTools.length > 0) {
    const t = props.activeTools[0]!;
    verb = `Running ${t.name}…`;
  } else if (props.hasLiveItems) {
    verb = "Generating…";
  } else if (elapsedSec >= 5 && props.liveOutputTokens === 0) {
    verb = "Warming up…";
  }

  const escHint = props.activeTools.length > 0 ? " · esc cancel" : "";

  return (
    <Box gap={1} marginBottom={1}>
      {(props.activeTools.length > 0 || (!props.hasLiveItems && props.liveOutputTokens === 0)) && (
        <SpinnerGlyph isActive={true} color={palette.text.secondary} />
      )}
      <Text color={palette.text.secondary} dimColor>
        {verb} · {elapsedLabel}{escHint}
      </Text>
    </Box>
  );
}

function initialHistory(props: AppProps): Message[] {
  if (_cachedInitialMessages !== null) return _cachedInitialMessages;
  const base = props.initialMessages ? [...props.initialMessages] : [];
  // Detect resumed sessions — if the caller passed user/assistant
  // messages, the session already has history and the LLM should NOT
  // emit a session-title marker (we'd be retrofitting one onto an
  // already-named conversation).
  const isFreshSession = !base.some(
    (m) => m.role === "user" || m.role === "assistant",
  );
  // Boot context: mode preamble + project primer (DIRGHA.md) +
  // caller's --system. Without this, the Ink TUI starts with zero
  // project awareness — same parity-matrix #1 fix as the one-shot
  // path in cli/main.ts.
  const primer = loadProjectPrimer(props.cwd);
  const soul = loadSoul();
  const composedSystem = composeSystemPrompt({
    soul: soul.text,
    modePreamble: modePreamble(props.config.mode ?? "act"),
    primer: primer.primer,
    autoMemoryContext: loadAutoMemoryContextSync({
      enabled: props.config.autoMemory === true,
      cwd: props.cwd,
    }),
    ledgerContext: props.ledgerContext,
    lspContext: props.lspContext,
    gitState: renderGitState(probeGitState(props.cwd)),
    userSystem: props.systemPrompt,
    firstTurn: isFreshSession,
  });
  base.unshift({ role: "system", content: composedSystem });
  _cachedInitialMessages = base;
  return base;
}

function providerIdForModel(model: string): string {
  // Delegate to providers/dispatch.ts so the StatusBar readout
  // matches the actual runtime routing at all times.
  try {
    return routeModel(model);
  } catch {
    return "local";
  }
}

const PROVIDER_BLURB: Record<string, string> = {
  anthropic: "Claude — Opus, Sonnet, Haiku",
  openai: "GPT family — gpt-5.5, o1/o3",
  gemini: "Google — Gemini Pro, Flash",
  openrouter: "Aggregator — 370+ models, free tier",
  nvidia: "NIM — Kimi K2.5, DeepSeek V4, Qwen 3",
  ollama: "Local Ollama models",
  llamacpp: "Local llama.cpp models",
  fireworks: "Hosted open models",
  deepseek: "DeepSeek native — V3.2, reasoner",
  mistral: "Mistral — Codestral, Magistral",
  cohere: "Cohere — Command R / Command A",
  cerebras: "Wafer-scale — Qwen3, Llama 4",
  together: "Open-source hub — Llama, Qwen",
  perplexity: "Sonar — search-grounded",
  xai: "Grok 4 family — code + reasoning",
  groq: "LPU — very low latency",
  zai: "GLM-4.6 — long-context",
  local: "Local models",
};

const PROVIDER_ENV: Record<string, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  gemini: "GEMINI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  nvidia: "NVIDIA_API_KEY",
  fireworks: "FIREWORKS_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  mistral: "MISTRAL_API_KEY",
  cohere: "COHERE_API_KEY",
  cerebras: "CEREBRAS_API_KEY",
  together: "TOGETHER_API_KEY",
  perplexity: "PERPLEXITY_API_KEY",
  xai: "XAI_API_KEY",
  groq: "GROQ_API_KEY",
  zai: "ZAI_API_KEY",
};

const PROVIDER_LABEL: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  gemini: "Google AI",
  openrouter: "OpenRouter",
  nvidia: "NVIDIA NIM",
  ollama: "Ollama (local)",
  llamacpp: "llama.cpp (local)",
  fireworks: "Fireworks",
  deepseek: "DeepSeek",
  mistral: "Mistral",
  cohere: "Cohere",
  cerebras: "Cerebras",
  together: "Together AI",
  perplexity: "Perplexity",
  xai: "xAI (Grok)",
  groq: "Groq",
  zai: "Z.AI / GLM",
  local: "Local",
};

/**
 * Synchronously check whether an env var exists in ~/.dirgha/keys.json.
 * Used by buildProviderEntries as a fallback when process.env doesn't
 * contain the key yet (race with startup hydration).
 */
function tryReadKeyFromStore(envVar: string): boolean {
  try {
    const path = pathJoin(homedir(), ".dirgha", "keys.json");
    if (!existsSync(path)) return false;
    const raw = readFileSync(path, "utf8");
    const store = JSON.parse(raw) as Record<string, unknown>;
    return typeof store[envVar] === "string" && store[envVar]!.length > 0;
  } catch {
    return false;
  }
}

/**
 * Group the flat model catalogue into per-provider entries for stage 1
 * of the picker. Skips providers with zero models in the catalogue.
 */
function buildProviderEntries(
  models: ModelEntry[],
  currentModel: string,
): ProviderPickerEntry[] {
  const buckets = new Map<string, ModelEntry[]>();
  for (const m of models) {
    const list = buckets.get(m.provider) ?? [];
    list.push(m);
    buckets.set(m.provider, list);
  }
  const currentProvider = models.find((m) => m.id === currentModel)?.provider;
  const out: ProviderPickerEntry[] = [];
  for (const [id, items] of buckets) {
    const env = PROVIDER_ENV[id];
    // Check env vars AND keys.json (env vars win). keys.json is hydrated
    // into process.env by hydrateEnvFromKeyStore at startup, but this
    // synchronous fallback handles the edge case where hydration hasn't
    // run yet (e.g. TUI mounts before startup hydration completes).
    const hasKey = env
      ? !!process.env[env] || !!tryReadKeyFromStore(env)
      : true; // local providers don't need keys
    out.push({
      id,
      label: PROVIDER_LABEL[id] ?? id,
      modelCount: items.length,
      hasKey,
      blurb: PROVIDER_BLURB[id],
      isCurrent: id === currentProvider,
    });
  }
  // Sort by hasKey desc (configured first), then by name.
  out.sort(
    (a, b) =>
      Number(b.hasKey) - Number(a.hasKey) || a.label.localeCompare(b.label),
  );
  return out;
}

function defaultModelCatalogue(): ModelEntry[] {
  return buildModelCatalogue().map((m) => ({
    id: m.id,
    provider: m.provider,
    label: m.label,
    tier: tierFromPrice(m.inputPerM),
    inputPerM: m.inputPerM,
    outputPerM: m.outputPerM,
    free: m.free,
  }));
}

function tierFromPrice(inputPerM: number): ModelEntry["tier"] {
  if (inputPerM === 0) return "free";
  if (inputPerM < 0.5) return "basic";
  if (inputPerM < 5) return "pro";
  return "premium";
}
