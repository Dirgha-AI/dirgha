import {
  ArrowUp,
  AudioLines,
  Check,
  ChevronDown,
  Mic,
  Paperclip,
  RotateCw,
  ShieldCheck,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
} from "react";

import type {
  ExecutionAccessPreset,
  Goal,
  GoalCheck,
  GoalOutcome,
  GoalReview,
  Project,
  SettingsSnapshot,
  Thread,
  Turn,
} from "../../generated/app-server";
import type { GoalDefinitionInput } from "../../app/useWorkspaceController";
import type { InteractiveDelivery } from "../../app/interactiveTurnRouter";
import { useComposerBehavior } from "../../app/composerBehavior";
import { useEscapeLayer } from "../../app/escapeLayer";
import { useTranslation } from "react-i18next";
import {
  ACCESS_PRESET_OPTIONS,
  settingsDefaultAccessLabel,
  settingsProductAccessPreset,
  turnExecutionAccessLabel,
  turnExecutionAccessState,
} from "../../app/accessPreset";
import type { ClientRuntime, SidecarStatus } from "../../rpc/contracts";
import type { TranscriptMode } from "../thread/transcriptMode";
import { RecommendationCards } from "../recommendations/RecommendationCards";
import type { Recommendation } from "../recommendations/types";
import { PresetPicker } from "../presets/PresetPicker";
import { usePresetCatalog } from "../presets/usePresetCatalog";
import { useSkillCatalog } from "../skills/useSkillCatalog";
import { GoalRail } from "../goal/GoalRail";
import { skillOriginLabel } from "../extensions/skillPresentation";
import {
  matchingCommands,
  parseComposerCommand,
  type CommandDefinition,
  type ComposerCommand,
} from "./commands";
import styles from "./Composer.module.css";
import { modKey, shiftKey } from "../../platform/modKey";
import { attachmentErrorText } from "./attachmentErrorText";
import {
  attachmentsFromDroppedPaths,
  attachmentsFromDropTransfer,
  fileName,
  isInsideWorkspace,
  transferHasFiles,
  withContextFiles,
  type DroppedAttachments,
} from "./droppedAttachments";
import { isTauriHost } from "../../app/window/platform";
import { useDictation } from "./useDictation";
import { usePromptDraft } from "./usePromptDraft";
import { ModelPicker } from "./ModelPicker";
import { TranscriptModePicker } from "./TranscriptModePicker";
import { PendingQueue } from "./queue/PendingQueue";
import { useComposerQueue } from "./queue/useComposerQueue";

interface ComposerProps {
  editable: boolean;
  canExecute: boolean;
  busy: boolean;
  /** True once this thread has any Turn — the agent preset is then fixed. */
  conversationStarted: boolean;
  executingTurn: Turn | null;
  queuedTurns: readonly Turn[];
  runtime: ClientRuntime;
  project: Project | null;
  thread: Thread | null;
  settings: SettingsSnapshot | null;
  goal: Goal | null;
  goalOutcome: GoalOutcome | null;
  goalReviews?: readonly GoalReview[];
  goalTurns: readonly Turn[];
  disabledReason: string | null;
  /** Current App Server lifecycle phase, surfaced as an inline reconnect strip when disconnected. */
  runtimePhase?: SidecarStatus["phase"];
  /** Restarts or reconnects the local App Server directly from the composer footer. */
  onRestartRuntime?: () => void;
  /** Label for the inline reconnect button (e.g. "Restart service" or "Reconnect"). */
  restartLabel?: string;
  transcriptMode: TranscriptMode;
  onTranscriptModeChange(mode: TranscriptMode): void;
  onModelChange(
    connectionId: string | null,
    model: string | null,
    reasoningEffort: string | null,
    contextWindow: number | null,
  ): void;
  /** Opens Settings → Agent config from the model picker's connect hint. */
  onConfigureModel?: () => void;
  onAccessPresetChange(preset: ExecutionAccessPreset | null): Promise<boolean>;
  onSetGoal(input: GoalDefinitionInput): Promise<boolean>;
  onPauseGoal(): Promise<void>;
  onResumeGoal(): Promise<void>;
  onContinueGoal(): Promise<void>;
  onClearGoal(): Promise<void>;
  onConfirmGoalChecks?(checks: GoalCheck[]): Promise<void>;
  onDismissGoalChecks?(): Promise<void>;
  onSelectGoalEvidence(itemId: string): void;
  onPickContextFiles(): Promise<string[]>;
  onCommand(command: ComposerCommand): Promise<boolean>;
  onSend(
    prompt: string,
    skillIds?: string[],
    messageId?: string,
  ): Promise<InteractiveDelivery | null>;
  /** The runtime advertises mid-Turn input (`turn/steer`). */
  steerSupported: boolean;
  onInterrupt(): void;
  launchIntent: ComposerLaunchIntent | null;
  onLaunchIntentConsumed(): void;
  /** Follow-up prompts for the finished Turn, if any (see useRecommendations). */
  recommendations?: readonly Recommendation[];
  onAcceptRecommendation?(recommendation: Recommendation): void;
  onDismissRecommendation?(recommendation: Recommendation): void;
}

export interface ComposerLaunchIntent {
  threadId: string;
  prompt: string;
  skillIds: string[];
}

export function Composer({
  editable,
  canExecute,
  busy,
  conversationStarted,
  executingTurn,
  queuedTurns,
  runtime,
  project,
  thread,
  settings,
  goal,
  goalOutcome,
  goalReviews,
  goalTurns,
  disabledReason,
  runtimePhase,
  onRestartRuntime,
  restartLabel,
  transcriptMode,
  onTranscriptModeChange,
  onModelChange,
  onConfigureModel,
  onAccessPresetChange,
  onSetGoal,
  onPauseGoal,
  onResumeGoal,
  onContinueGoal,
  onClearGoal,
  onConfirmGoalChecks,
  onDismissGoalChecks,
  onSelectGoalEvidence,
  onPickContextFiles,
  onCommand,
  onSend,
  steerSupported,
  onInterrupt,
  launchIntent,
  onLaunchIntentConsumed,
  recommendations,
  onAcceptRecommendation,
  onDismissRecommendation,
}: ComposerProps) {
  const active = executingTurn !== null;
  const { busyEnter } = useComposerBehavior();
  const { t } = useTranslation();
  const initialLaunch =
    launchIntent && launchIntent.threadId === thread?.id ? launchIntent : null;
  const {
    prompt,
    setPrompt,
    record,
    browse,
    browsingHistory,
    attachments,
    addAttachments,
    removeAttachment,
    clearAttachments,
  } = usePromptDraft(
    thread?.id ?? "unselected",
    initialLaunch?.prompt,
  );
  const regionRef = useRef<HTMLElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const caretRef = useRef<number | null>(null);
  const [contextError, setContextError] = useState<string | null>(null);
  const [dropActive, setDropActive] = useState(false);
  const [commandError, setCommandError] = useState<string | null>(null);
  // The slash menu is dismissed with Escape or by accepting a command; editing
  // the prompt again brings the matching suggestions back.
  const [dismissedCommandPrompt, setDismissedCommandPrompt] = useState<
    string | null
  >(null);
  const [activeCommandIndex, setActiveCommandIndex] = useState(0);
  const commandOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const commandMenuId = useId();
  const [skillPickerOpen, setSkillPickerOpen] = useState(false);
  const [skillQuery, setSkillQuery] = useState("");
  const [selectedSkillIds, setSelectedSkillIds] = useState<string[]>(() =>
    initialLaunch?.skillIds ?? [],
  );
  const [deliveryNotice, setDeliveryNotice] = useState<string | null>(null);
  // The Skill picker is a non-modal list beside the prompt (typing $name
  // still works while it is open), so it does not trap focus; Escape closes it.
  useEscapeLayer(() => setSkillPickerOpen(false), skillPickerOpen && !active);
  const dictation = useDictation({
    runtime,
    onTranscript: insertAtCaret,
    refreshKey: JSON.stringify(settings?.dictation ?? null),
  });
  const skillCatalog = useSkillCatalog(runtime, project?.id ?? null);
  const presetCatalog = usePresetCatalog(
    runtime,
    project?.id ?? null,
    thread?.id ?? null,
  );
  // Messages queued while this Turn runs. The queue is local to the
  // composer and per Session; a delivery the runtime accepts hands the
  // message over to the service and removes it from the pending list.
  const queue = useComposerQueue({
    threadId: thread?.id ?? "unselected",
    runningTurnId: executingTurn?.id ?? null,
    canExecute,
    busy,
    steerAdvertised: steerSupported,
    send: onSend,
  });
  const availableSkills = useMemo(() => {
    const query = skillQuery.trim().toLocaleLowerCase();
    return skillCatalog.activeSkills.filter(
      (skill) =>
        !query ||
        skill.name.toLocaleLowerCase().includes(query) ||
        skill.description.toLocaleLowerCase().includes(query) ||
        skill.displayName?.toLocaleLowerCase().includes(query) ||
        skill.shortDescription?.toLocaleLowerCase().includes(query),
    );
  }, [skillCatalog.activeSkills, skillQuery]);
  const selectedSkills = useMemo(() => {
    if (active) return [];
    const byId = new Map(skillCatalog.skills.map((skill) => [skill.id, skill]));
    return selectedSkillIds.flatMap((skillId) => {
      const skill = byId.get(skillId);
      return skill ? [skill] : [];
    });
  }, [active, selectedSkillIds, skillCatalog.skills]);
  const accessPresetOverride = thread?.accessPresetOverride ?? null;
  const effectiveProductAccess =
    accessPresetOverride ?? settingsProductAccessPreset(settings);
  const defaultAccessLabel = settingsDefaultAccessLabel(settings, t);
  const executingAccessLabel = executingTurn
    ? turnExecutionAccessLabel(executingTurn, t)
    : null;
  const executingAccessState = executingTurn
    ? turnExecutionAccessState(executingTurn)
    : null;
  const queuedAccessLabels = [
    ...new Set(queuedTurns.map((turn) => turnExecutionAccessLabel(turn, t))),
  ];
  const queuedAccessStates = queuedTurns.map(turnExecutionAccessState);
  const queuedAccessState = queuedAccessStates.includes("full_access")
    ? "full_access"
    : new Set(queuedAccessStates).size === 1
      ? queuedAccessStates[0]
      : "mixed";

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = "0px";
    textarea.style.height = `${Math.min(textarea.scrollHeight, 190)}px`;
    // A dictated transcript is inserted mid-text, so the caret has to be put
    // back where the text ended instead of jumping to the end of the draft.
    const caret = caretRef.current;
    if (caret !== null) {
      caretRef.current = null;
      textarea.setSelectionRange(caret, caret);
    }
  }, [prompt]);

  // The composer floats over the bottom of the conversation, and grows with
  // the Goal rail, the active Turn's controls and the draft. What sits just
  // above it (the Latest button, plan progress, the conversation's last
  // lines) reads its height from --composer-clearance.
  useLayoutEffect(() => {
    const region = regionRef.current;
    const host = region?.parentElement;
    if (!region || !host || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const top = (region.firstElementChild ?? region).getBoundingClientRect().top;
      const clearance = region.getBoundingClientRect().bottom - top;
      host.style.setProperty("--composer-clearance", `${Math.round(clearance)}px`);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(region);
    return () => {
      observer.disconnect();
      host.style.removeProperty("--composer-clearance");
    };
  }, []);

  useEffect(() => {
    if (!initialLaunch) return;
    textareaRef.current?.focus();
    onLaunchIntentConsumed();
  }, [initialLaunch, onLaunchIntentConsumed]);

  /**
   * Insert text at the caret: dictation, or an accepted follow-up prompt.
   *
   * Function declaration (not a const) because `useDictation` is constructed
   * above it and only calls back after the user speaks.
   */
  function insertAtCaret(text: string): void {
    const textarea = textareaRef.current;
    const start = textarea ? textarea.selectionStart : prompt.length;
    const end = textarea ? textarea.selectionEnd : prompt.length;
    const before = prompt.slice(0, start);
    const after = prompt.slice(end);
    const separator = before && !/\s$/.test(before) ? " " : "";
    const insertion = `${separator}${text}`;
    setPrompt(`${before}${insertion}${after}`);
    caretRef.current = start + insertion.length;
    setCommandError(null);
    setDeliveryNotice(null);
    textarea?.focus();
  }

  // Accepting a card is a prompt, not a send: the text lands in the draft and
  // the reader decides whether to submit it.
  const acceptRecommendation = (recommendation: Recommendation) => {
    insertAtCaret(recommendation.prompt);
    onAcceptRecommendation?.(recommendation);
  };

  const submit = async () => {
    const value = prompt.trim();
    if (!value || !canExecute || busy) return;
    const parsed = parseComposerCommand(value, t);
    if (parsed) {
      if (!parsed.ok) {
        setCommandError(parsed.message);
        return;
      }
      record(value);
      if (!(await onCommand(parsed.command))) return;
      setPrompt("");
      setCommandError(null);
      return;
    }
    record(value);
    const executionPrompt = withContextFiles(
      value,
      attachments,
      thread?.workspacePath,
    );
    const selectable = new Set(skillCatalog.activeSkills.map((skill) => skill.id));
    const selectedIds = selectedSkillIds.filter((skillId) =>
      selectable.has(skillId),
    );
    const delivery = await onSend(executionPrompt, selectedIds);
    if (!delivery) return;
    setDeliveryNotice(
      delivery === "steered"
        ? t("composer.notice.steered", "Update delivered to the active Turn.")
        : delivery === "queued"
          ? t("composer.notice.queued", "Queued for the next Turn.")
          : t("composer.notice.started", "Started a new Turn."),
    );
    setPrompt("");
    clearAttachments();
    if (delivery !== "steered") setSelectedSkillIds([]);
    setSkillPickerOpen(false);
  };

  const submitQueued = async () => {
    const value = prompt.trim();
    if (!value || !canExecute || busy) return;
    if (parseComposerCommand(value, t)) {
      await submit();
      return;
    }
    const executionPrompt = withContextFiles(
      value,
      attachments,
      thread?.workspacePath,
    );
    const selectable = new Set(skillCatalog.activeSkills.map((skill) => skill.id));
    const selectedIds = selectedSkillIds.filter((skillId) =>
      selectable.has(skillId),
    );
    // Queuing is optimistic and local: the message appears in the pending
    // list at once and is only handed to the service when its turn comes.
    record(value);
    if (!queue.enqueue(executionPrompt, selectedIds)) return;
    setPrompt("");
    clearAttachments();
    setSelectedSkillIds([]);
    setSkillPickerOpen(false);
  };
  const commandSuggestions = matchingCommands(prompt);
  const trimmedPrompt = prompt.trim();
  // Suggestions are for the command name only: once the user starts typing an
  // argument (`/rename Title`), the menu closes and Enter submits the command.
  const commandMenuOpen =
    commandSuggestions.length > 0 &&
    dismissedCommandPrompt !== prompt &&
    !/\s/.test(trimmedPrompt);
  const resolvedCommandIndex = commandMenuOpen
    ? Math.min(activeCommandIndex, commandSuggestions.length - 1)
    : 0;
  const activeCommand = commandMenuOpen
    ? commandSuggestions[resolvedCommandIndex]
    : undefined;
  const activeCommandId = activeCommand
    ? `${commandMenuId}-option-${activeCommand.name}`
    : undefined;
  useEffect(() => {
    setActiveCommandIndex(0);
  }, [prompt]);
  useEffect(() => {
    if (!commandMenuOpen) return;
    commandOptionRefs.current[resolvedCommandIndex]?.scrollIntoView?.({
      block: "nearest",
    });
  }, [commandMenuOpen, resolvedCommandIndex]);
  const selectCommand = (command: CommandDefinition) => {
    setPrompt(command.usage);
    setDismissedCommandPrompt(command.usage);
    setActiveCommandIndex(0);
    textareaRef.current?.focus();
  };
  const dictationLabel =
    dictation.state === "listening"
      ? t("composer.dictation.stop", "Stop and transcribe")
      : dictation.state === "transcribing"
        ? t("composer.dictation.transcribing", "Transcribing…")
        : t("composer.dictation.start", "Start voice input");
  const handsFreeLabel = t("composer.dictation.handsFree", "Hands-free listening");
  const dictationStatus = dictation.recording
    ? t("composer.dictation.recording", "Recording {{seconds}}s · stop to transcribe", {
        seconds: dictation.elapsedSeconds,
      })
    : dictation.transcribing
      ? t("composer.dictation.transcribing", "Transcribing…")
      : null;

  const pickContextFiles = async () => {
    setContextError(null);
    try {
      const selected = await onPickContextFiles();
      const workspace = thread?.workspacePath;
      const accepted = workspace
        ? selected.filter((path) => isInsideWorkspace(path, workspace))
        : [];
      if (accepted.length !== selected.length) {
        setContextError(
          t(
            "composer.attachOutsideWorkspace",
            "Only files inside this Session workspace can be attached.",
          ),
        );
      }
      addAttachments(accepted);
    } catch (error) {
      setContextError(attachmentErrorText(error, t));
    }
  };

  const workspacePath = thread?.workspacePath;
  const acceptDropped = (mapping: DroppedAttachments) => {
    if (mapping.accepted.length) addAttachments(mapping.accepted);
    if (mapping.rejected.length) {
      setContextError(
        t(
          "composer.attachOutsideWorkspace",
          "Only files inside this Session workspace can be attached.",
        ),
      );
    }
  };
  // The native Tauri shell reports OS drops on its own event channel, so the
  // listener reads the latest workspace through a ref instead of resubscribing.
  const droppedPathsRef = useRef<(paths: string[]) => void>(() => {});
  droppedPathsRef.current = (paths: string[]) => {
    if (!editable || busy) return;
    setContextError(null);
    acceptDropped(attachmentsFromDroppedPaths(paths, workspacePath));
  };
  useEffect(() => {
    if (!isTauriHost()) return;
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    void (async () => {
      try {
        const { getCurrentWebview } = await import("@tauri-apps/api/webview");
        const stop = await getCurrentWebview().onDragDropEvent((event) => {
          if (event.payload.type === "drop") {
            droppedPathsRef.current(event.payload.paths);
          }
        });
        if (cancelled) stop();
        else unlisten = stop;
      } catch {
        // Web builds and test hosts have no Tauri webview bridge.
      }
    })();
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);
  // File drags are always claimed so the browser never navigates to a dropped
  // file, even while the composer cannot take attachments; text and link drags
  // fall through to the browser's own drop handling.
  const onComposerDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!transferHasFiles(event.dataTransfer)) return;
    event.preventDefault();
    if (editable && !busy) setDropActive(true);
  };
  const onComposerDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!transferHasFiles(event.dataTransfer)) return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = editable && !busy ? "copy" : "none";
    }
  };
  const onComposerDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setDropActive(false);
  };
  const onComposerDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!transferHasFiles(event.dataTransfer)) return;
    event.preventDefault();
    setDropActive(false);
    if (!editable || busy) return;
    setContextError(null);
    acceptDropped(
      attachmentsFromDropTransfer(event.dataTransfer, workspacePath),
    );
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Escape" && dictation.recording) {
      event.preventDefault();
      dictation.cancel();
      return;
    }
    if (commandMenuOpen) {
      if (event.key === "Escape") {
        event.preventDefault();
        setDismissedCommandPrompt(prompt);
        return;
      }
      if (
        event.key === "ArrowDown" &&
        !event.shiftKey &&
        !event.metaKey &&
        !event.ctrlKey
      ) {
        event.preventDefault();
        setActiveCommandIndex(
          Math.min(resolvedCommandIndex + 1, commandSuggestions.length - 1),
        );
        return;
      }
      if (
        event.key === "ArrowUp" &&
        !event.shiftKey &&
        !event.metaKey &&
        !event.ctrlKey
      ) {
        event.preventDefault();
        setActiveCommandIndex(Math.max(resolvedCommandIndex - 1, 0));
        return;
      }
      if (event.key === "Tab") {
        if (event.shiftKey) {
          setDismissedCommandPrompt(prompt);
          return;
        }
        event.preventDefault();
        if (activeCommand) selectCommand(activeCommand);
        return;
      }
      if (
        event.key === "Enter" &&
        !event.shiftKey &&
        !event.nativeEvent.isComposing
      ) {
        // A fully typed command (`/review`, `/rename`) is meant to run (or
        // report its usage error), not to be re-completed. Only a partial
        // command name is accepted from the menu on Enter.
        const exactCommand = commandSuggestions.some(
          (command) => command.usage.trim() === trimmedPrompt,
        );
        if (!exactCommand) {
          event.preventDefault();
          if (activeCommand) selectCommand(activeCommand);
          return;
        }
      }
    }
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault();
      // While a Turn runs, plain Enter follows the busy-Enter preference
      // (steer or queue); Cmd/Ctrl+Enter always performs the other verb.
      const inverted = event.metaKey || event.ctrlKey;
      const queues = active && (busyEnter === "queue") !== inverted;
      if (queues) {
        void submitQueued();
      } else {
        void submit();
      }
      return;
    }
    if (
      event.key === "ArrowUp" &&
      (!prompt || browsingHistory) &&
      !event.shiftKey &&
      !event.metaKey &&
      !event.ctrlKey
    ) {
      event.preventDefault();
      browse("older");
    } else if (
      event.key === "ArrowDown" &&
      browsingHistory &&
      !event.shiftKey &&
      !event.metaKey &&
      !event.ctrlKey
    ) {
      browse("newer");
    }
  };

  return (
    <footer className={styles.region} ref={regionRef}>
      {recommendations && recommendations.length > 0 ? (
        <RecommendationCards
          recommendations={recommendations}
          busy={busy}
          onAccept={acceptRecommendation}
          onDismiss={(recommendation) =>
            onDismissRecommendation?.(recommendation)
          }
        />
      ) : null}
      <GoalRail
        goal={goal}
        outcome={goalOutcome}
        reviews={goalReviews}
        turns={goalTurns}
        enabled={canExecute}
        busy={busy}
        disabledReason={canExecute ? null : disabledReason}
        skills={skillCatalog.activeSkills}
        onSet={onSetGoal}
        onPause={onPauseGoal}
        onResume={onResumeGoal}
        onContinue={onContinueGoal}
        onClear={onClearGoal}
        onConfirmChecks={onConfirmGoalChecks}
        onDismissChecks={onDismissGoalChecks}
        onSelectEvidence={onSelectGoalEvidence}
      />
      <PendingQueue
        items={queue.items}
        running={active}
        availability={queue.availability}
        busy={busy}
        disabledReason={canExecute ? null : disabledReason}
        onEdit={queue.edit}
        onRemove={queue.remove}
        onMove={queue.move}
        onSteer={queue.steer}
        onSendNow={queue.sendNow}
        onRetry={queue.retry}
      />
      <div
        className={styles.composer}
        data-disabled={!editable || undefined}
        data-drop-active={dropActive || undefined}
        onDragEnter={onComposerDragEnter}
        onDragOver={onComposerDragOver}
        onDragLeave={onComposerDragLeave}
        onDrop={onComposerDrop}
      >
        <label className={styles.promptLabel} htmlFor="turn-prompt">
          {t("composer.taskInstruction", "Task instruction")}
        </label>
        <textarea
          ref={textareaRef}
          id="turn-prompt"
          value={prompt}
          onChange={(event) => {
            setPrompt(event.target.value);
            setCommandError(null);
            setDeliveryNotice(null);
          }}
          onKeyDown={onKeyDown}
          placeholder={
            !editable
              ? (disabledReason ?? t("composer.placeholder.disabled", "The composer is unavailable right now."))
              : active
                ? t(
                    "composer.placeholder.active",
                    "Send guidance or corrections to the active Turn… Type / for commands, @ to mention a file",
                  )
                : t(
                    "composer.placeholder.idle",
                    "Ask Dirgha to build, inspect, or verify… Type / for commands, @ to mention a file",
                  )
          }
          rows={1}
          disabled={!editable}
          aria-controls={commandMenuOpen ? commandMenuId : undefined}
          aria-activedescendant={activeCommandId}
        />
        {commandMenuOpen ? (
          <div
            id={commandMenuId}
            className={styles.commandMenu}
            role="listbox"
            aria-label={t("composer.commands", "Commands")}
          >
            {commandSuggestions.map((command, index) => (
              <button
                ref={(element) => {
                  commandOptionRefs.current[index] = element;
                }}
                id={`${commandMenuId}-option-${command.name}`}
                type="button"
                role="option"
                aria-selected={index === resolvedCommandIndex}
                key={command.name}
                onMouseEnter={() => setActiveCommandIndex(index)}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => selectCommand(command)}
              >
                <code>/{command.name}</code>
                <span>
                  {t(`composer.command.${command.name}`, command.description)}
                </span>
              </button>
            ))}
          </div>
        ) : null}
        {skillPickerOpen && !active ? (
          <section
            className={styles.skillMenu}
            aria-label={t("composer.skills.select", "Select Skills")}
          >
            <header>
              <div>
                <strong>{t("composer.skills.title", "Skills for this turn")}</strong>
                <span>
                  {t(
                    "composer.skills.hint",
                    "Choose up to 8. You can also type $name.",
                  )}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setSkillPickerOpen(false)}
                aria-label={t("composer.skills.close", "Close Skill picker")}
              >
                <X size={14} />
              </button>
            </header>
            <input
              value={skillQuery}
              onChange={(event) => setSkillQuery(event.target.value)}
              placeholder={t("composer.skills.filter", "Filter Skills")}
              aria-label={t("composer.skills.filter", "Filter Skills")}
              autoFocus
            />
            <div className={styles.skillOptions} role="listbox" aria-multiselectable>
              {availableSkills.length ? (
                availableSkills.map((skill) => {
                  const selected = selectedSkillIds.includes(skill.id);
                  return (
                    <button
                      type="button"
                      role="option"
                      aria-selected={selected}
                      key={skill.id}
                      onClick={() =>
                        setSelectedSkillIds((current) => {
                          const selectable = new Set(
                            skillCatalog.activeSkills.map((entry) => entry.id),
                          );
                          const valid = current.filter((skillId) =>
                            selectable.has(skillId),
                          );
                          return selected
                            ? valid.filter((skillId) => skillId !== skill.id)
                            : valid.length < 8
                              ? [...valid, skill.id]
                              : valid;
                        })
                      }
                    >
                      <span className={styles.skillCheck}>
                        {selected ? <Check size={12} /> : null}
                      </span>
                      <span>
                        <strong>{skill.displayName ?? skill.name}</strong>
                        <small>
                          {skill.shortDescription ?? skill.description}
                        </small>
                      </span>
                      <em>{skillOriginLabel(skill, t)}</em>
                    </button>
                  );
                })
              ) : (
                <p>
                  {skillCatalog.loading
                    ? t("composer.skills.loading", "Loading Skills…")
                    : skillCatalog.error ??
                      t("composer.skills.noMatches", "No matching Skills.")}
                </p>
              )}
            </div>
          </section>
        ) : null}
        {selectedSkills.length ? (
          <div
            className={styles.skills}
            aria-label={t("composer.skills.selected", "Selected Skills")}
          >
            {selectedSkills.map((skill) => (
              <span
                key={skill.id}
                title={skill.shortDescription ?? skill.description}
              >
                <Sparkles size={12} />
                {skill.displayName ?? skill.name}
                <button
                  type="button"
                  onClick={() =>
                    setSelectedSkillIds((current) =>
                      current.filter((skillId) => skillId !== skill.id),
                    )
                  }
                  aria-label={t("composer.remove", "Remove {{name}}", {
                    name: skill.name,
                  })}
                >
                  <X size={12} />
                </button>
              </span>
            ))}
          </div>
        ) : null}
        {attachments.length ? (
          <div
            className={styles.attachments}
            aria-label={t("composer.attachments", "Attached context files")}
          >
            {attachments.map((path) => (
              <span key={path} title={path}>
                <Paperclip size={12} />
                {fileName(path)}
                <button
                  type="button"
                  onClick={() => removeAttachment(path)}
                  aria-label={t("composer.remove", "Remove {{name}}", {
                    name: fileName(path),
                  })}
                >
                  <X size={12} />
                </button>
              </span>
            ))}
          </div>
        ) : null}
        {executingTurn || queuedTurns.length ? (
          <div
            className={styles.accessStatusRail}
            aria-label={t("composer.access.frozen", "Frozen Turn access")}
          >
            <div className={styles.accessStatuses}>
              {executingTurn && executingAccessLabel ? (
                <span
                  className={styles.accessStatus}
                  data-access={executingAccessState}
                  aria-label={t(
                    "composer.access.current",
                    "Current Turn access: {{access}}",
                    { access: executingAccessLabel },
                  )}
                >
                  <strong>{t("composer.access.currentTurn", "Current Turn")}</strong>
                  <i aria-hidden="true">·</i>
                  {executingAccessLabel}
                </span>
              ) : null}
              {queuedTurns.length ? (
                <span
                  className={styles.accessStatus}
                  data-access={queuedAccessState}
                  aria-label={t(
                    "composer.access.queued",
                    "Queued Turn access: {{access}}",
                    { access: queuedAccessLabels.join(", ") },
                  )}
                >
                  <strong>
                    {t("composer.access.queuedTurns", "Queued ({{number}})", {
                      number: queuedTurns.length,
                    })}
                  </strong>
                  <i aria-hidden="true">·</i>
                  {queuedAccessLabels.join(" · ")}
                </span>
              ) : null}
            </div>
            <p className={styles.accessFrozenNote}>
              {t(
                "composer.access.frozenNote",
                "Active and queued Turns keep their frozen model and access.",
              )}
            </p>
          </div>
        ) : null}
        <div className={styles.toolbar}>
          <div className={styles.context}>
            <button
              className={styles.attachButton}
              type="button"
              onClick={() => void pickContextFiles()}
              disabled={!editable || busy}
              aria-label={t("composer.attach", "Attach workspace files")}
              title={t("composer.attach", "Attach workspace files")}
            >
              <Paperclip size={14} />
            </button>
            <button
              className={styles.skillButton}
              type="button"
              onClick={() => setSkillPickerOpen((open) => !open)}
              disabled={
                !editable || busy || active || !skillCatalog.activeSkills.length
              }
              aria-expanded={skillPickerOpen}
              aria-label={t("composer.skills.open", "Select Skills for this turn")}
              title={
                skillCatalog.activeSkills.length
                  ? t("composer.skills.open", "Select Skills for this turn")
                  : t("composer.skills.none", "No selectable Skills")
              }
            >
              <Sparkles size={14} />
              {selectedSkills.length ? <b>{selectedSkills.length}</b> : null}
            </button>
            {dictation.available ? (
              <>
                <button
                  className={styles.dictationButton}
                  data-state={dictation.state}
                  data-recording={dictation.recording}
                  type="button"
                  onClick={dictation.toggle}
                  disabled={
                    dictation.transcribing ||
                    (!editable && !dictation.recording)
                  }
                  aria-pressed={dictation.recording}
                  aria-label={dictationLabel}
                  title={dictationLabel}
                >
                  {dictation.state === "listening" ? <Square size={12} /> : <Mic size={14} />}
                </button>
                <button
                  className={styles.dictationButton}
                  data-hands-free={dictation.handsFree}
                  type="button"
                  onClick={() => dictation.setHandsFree(!dictation.handsFree)}
                  aria-pressed={dictation.handsFree}
                  aria-label={handsFreeLabel}
                  title={handsFreeLabel}
                >
                  <AudioLines size={14} />
                </button>
              </>
            ) : null}
            {dictation.recording ? (
              <button
                className={styles.dictationCancel}
                type="button"
                onClick={dictation.cancel}
                aria-label={t("composer.dictation.cancel", "Discard recording")}
                title={t("composer.dictation.cancel", "Discard recording")}
              >
                <X size={12} />
              </button>
            ) : null}
            <span title={thread?.workspacePath ?? project?.canonicalPath}>
              {thread?.mode === "paper"
                ? "Paper2Code"
                : t("composer.local", "Local")}
            </span>
            <ModelPicker
              runtime={runtime}
              project={project}
              thread={thread}
              settings={settings}
              disabled={!editable || busy}
              onConfigureModel={onConfigureModel}
              onChange={onModelChange}
            />
            <PresetPicker
              entries={presetCatalog.entries}
              current={presetCatalog.current}
              locked={conversationStarted}
              busy={!editable || busy || presetCatalog.busy}
              error={presetCatalog.error}
              onSelect={(presetId) => void presetCatalog.select(presetId)}
            />
            <TranscriptModePicker
              mode={transcriptMode}
              onChange={onTranscriptModeChange}
            />
            <label
              className={styles.selector}
              data-access={effectiveProductAccess ?? "inherit"}
              title={
                effectiveProductAccess === "full_access"
                  ? t(
                      "composer.access.newFullAccess",
                      "New submissions use Full access",
                    )
                  : t("composer.access.newTitle", "Tool access for new submissions")
              }
            >
              <ShieldCheck size={13} />
              <select
                aria-label={t("composer.access.newLabel", "New submissions access")}
                value={accessPresetOverride ?? ""}
                onChange={(event) => {
                  const value = event.target.value;
                  void onAccessPresetChange(
                    value ? (value as ExecutionAccessPreset) : null,
                  );
                }}
                disabled={!editable || busy || !thread}
              >
                <option value="">
                  {t("composer.access.default", "Default · {{access}}", {
                    access: defaultAccessLabel,
                  })}
                </option>
                {ACCESS_PRESET_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {t(`access.preset.${option.value}`, option.label)}
                  </option>
                ))}
              </select>
              <ChevronDown size={12} aria-hidden="true" />
            </label>
          </div>
          {active ? (
            <div className={styles.activeActions}>
              <button
                className={styles.steerButton}
                type="button"
                onClick={() => void submit()}
                disabled={!canExecute || busy || !prompt.trim()}
              >
                {t("composer.steer", "Steer")}
              </button>
              <button
                className={styles.queueButton}
                type="button"
                onClick={() => void submitQueued()}
                disabled={!canExecute || busy || !prompt.trim()}
              >
                {t("composer.queueNext", "Queue next")}
              </button>
              <button
                className={styles.stopButton}
                type="button"
                onClick={onInterrupt}
                aria-label={t("composer.stopTurn", "Stop turn")}
              >
                <Square size={14} fill="currentColor" />
                {t("composer.stop", "Stop")}
              </button>
            </div>
          ) : (
            <button
              className={styles.sendButton}
              type="button"
              onClick={() => void submit()}
              disabled={!canExecute || busy || !prompt.trim()}
              aria-label={t("composer.runTurn", "Run turn")}
            >
              <ArrowUp size={18} strokeWidth={2.2} />
            </button>
          )}
        </div>
      </div>
      {runtimePhase && runtimePhase !== "ready" ? (
        <div
          className={styles.runtimeBanner}
          role="status"
          data-runtime-phase={runtimePhase}
        >
          <span>
            {disabledReason ??
              (runtimePhase === "crashed" || runtimePhase === "stopped"
                ? t(
                    "app.disabled.offline",
                    "Local service is offline — restart it to continue.",
                  )
                : t("app.disabled.waiting", "Waiting for the local App Server."))}
          </span>
          {(runtimePhase === "crashed" || runtimePhase === "stopped") &&
          onRestartRuntime ? (
            <button
              className={styles.restartButton}
              type="button"
              onClick={onRestartRuntime}
              disabled={busy}
            >
              <RotateCw size={13} aria-hidden="true" />
              {restartLabel ?? t("runtime.restart", "Restart service")}
            </button>
          ) : null}
        </div>
      ) : null}
      <p className={styles.hint}>
        {commandError ??
          contextError ??
          dictation.error ??
          queue.notice?.text ??
          deliveryNotice ??
          dictationStatus ??
          (runtimePhase && runtimePhase !== "ready" ? null : disabledReason) ??
          t(
            "composer.hint.sensitive",
            "Dirgha may ask before sensitive tools run.",
          )}
        <span>
          {active
            ? busyEnter === "queue"
              ? t("composer.hint.queueSteer", "↵ queue · {{modKey}}↵ steer", {
                  modKey: modKey(),
                })
              : t("composer.hint.steerQueue", "↵ steer · {{modKey}}↵ queue", {
                  modKey: modKey(),
                })
            : t("composer.hint.send", "↵ send")}{" "}
          · {t("composer.hint.newline", `${shiftKey()}↵ newline`)}
        </span>
      </p>
    </footer>
  );
}
