import type { Dispatch, RefObject } from "react";
import type { TFunction } from "i18next";

import type {
  ApprovalDecision,
  ConfigScope,
  Event,
  ExecutionAccessPreset,
  GoalCheck,
  JsonObject,
  Project,
  Thread,
  ThreadMode,
  WorkflowStartParams,
} from "../../generated/app-server";
import type {
  BridgeError,
  ClientRuntime,
} from "../../rpc/contracts";
import type { ThreadEventStream } from "../threadEventStream";
import type { InteractiveDelivery } from "../interactiveTurnRouter";
import type { WorkspaceState, WorkspaceAction } from "../workspaceState";

export interface GoalDefinitionInput {
  objective: string;
  tokenBudget: number | null;
  /** Active time the Goal may use; left out to keep the current limit. */
  timeBudgetSeconds?: number | null;
  skillIds: string[];
  resume?: boolean;
}

export interface WorkspaceController {
  state: WorkspaceState;
  selectedProject: Project | null;
  selectedThread: Thread | null;
  openProject(): Promise<void>;
  selectProject(projectId: string): Promise<void>;
  trustProject(): Promise<void>;
  createThread(mode?: ThreadMode, title?: string): Promise<Thread | undefined>;
  forkThread(): Promise<void>;
  selectThread(threadId: string): Promise<void>;
  renameThread(threadId: string, title: string): Promise<void>;
  archiveThread(threadId: string): Promise<void>;
  deleteThread(threadId: string): Promise<void>;
  registerThread(thread: Thread): void;
  setThreadModel(model: string | null): Promise<void>;
  setThreadExecution(
    connectionId: string | null,
    model: string | null,
    reasoningEffort: string | null,
    contextWindow: number | null,
  ): Promise<void>;
  setAccessPreset(preset: ExecutionAccessPreset | null): Promise<boolean>;
  refreshSettings(): Promise<void>;
  /** False when the write failed (the error is already shown). */
  updateSettings(
    patch: JsonObject,
    scope?: ConfigScope,
    riskAcknowledged?: boolean,
  ): Promise<boolean>;
  /** False when the Goal was not set (the error is already shown). */
  setGoal(input: GoalDefinitionInput): Promise<boolean>;
  pauseGoal(): Promise<void>;
  resumeGoal(): Promise<void>;
  continueGoal(): Promise<void>;
  clearGoal(): Promise<void>;
  /** Use these checks for the Goal; an empty list removes them. */
  confirmGoalChecks(checks: GoalCheck[]): Promise<void>;
  dismissGoalChecks(): Promise<void>;
  sendTurn(
    prompt: string,
    skillIds?: string[],
    messageId?: string,
  ): Promise<InteractiveDelivery | null>;
  queueTurn(prompt: string, skillIds?: string[]): Promise<boolean>;
  retryTurn(turnId: string): Promise<void>;
  interruptTurn(turnId: string): Promise<void>;
  pickContextFiles(): Promise<string[]>;
  pickWorkflowFile(): Promise<string | null>;
  startWorkflow(
    sourceType: WorkflowStartParams["sourceType"],
    source: string,
    options: NonNullable<WorkflowStartParams["options"]>,
  ): Promise<void>;
  retryWorkflow(workflowRunId: string): Promise<void>;
  respondToWorkflow(
    workflowRunId: string,
    interactionId: string,
    action: "approve" | "modify" | "cancel",
    feedback?: string,
  ): Promise<void>;
  interrupt(): Promise<void>;
  respondToApproval(approvalId: string, decision: ApprovalDecision): Promise<void>;
  selectItem(itemId: string | null): void;
  /** Live runtime events (all threads), for shell notification subscribers. */
  subscribeEvents(listener: (event: Event) => void): () => void;
  restartRuntime(): Promise<void>;
  dismissError(): void;
}

export type WorkspaceDispatch = Dispatch<WorkspaceAction>;
export type ReportError = (error: unknown) => void;
export type WithBusy = <Result>(
  operation: () => Promise<Result>,
) => Promise<Result | undefined>;
export type WorkspaceTranslator = TFunction<"translation", undefined>;

export interface SelectionStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface WorkspaceDomainContext {
  runtime: ClientRuntime;
  dispatch: WorkspaceDispatch;
  selectedThreadRef: RefObject<string | null>;
  eventStreamRef: RefObject<ThreadEventStream | null>;
  reportError: ReportError;
  withBusy: WithBusy;
}

export type LoadSettings = (projectId?: string | null) => Promise<void>;
export type LoadGoal = (threadId: string) => Promise<void>;
export type ReplayThread = (threadId: string) => Promise<void>;
export type LoadThreads = (
  projectId: string,
  preferredThreadId?: string | null,
  allowCrossProjectPreferred?: boolean,
) => Promise<Thread | null>;

export const PROJECT_KEY = "dirgha.desktop.selectedProject";
export const THREAD_KEY = "dirgha.desktop.selectedThread";
export const LEGACY_PROJECT_KEY = "deepcode.desktop.selectedProject";
export const LEGACY_THREAD_KEY = "deepcode.desktop.selectedThread";

/** Accessed lazily so render itself never touches browser storage. */
export const browserSelectionStorage: SelectionStorage = {
  getItem: (key) => localStorage.getItem(key),
  setItem: (key, value) => localStorage.setItem(key, value),
  removeItem: (key) => localStorage.removeItem(key),
};

export function readMigratedSelection(
  storage: SelectionStorage,
  key: string,
  legacyKey: string,
): string | null {
  const current = storage.getItem(key);
  if (current !== null) return current;
  const legacy = storage.getItem(legacyKey);
  if (legacy !== null) {
    storage.setItem(key, legacy);
    storage.removeItem(legacyKey);
  }
  return legacy;
}

export function normalizeError(error: unknown): BridgeError {
  if (typeof error === "object" && error !== null && "message" in error) {
    const candidate = error as Partial<BridgeError>;
    return {
      code: candidate.code ?? "DESKTOP_ERROR",
      message: String(candidate.message),
      retryable: candidate.retryable === true,
      data: candidate.data,
    };
  }
  return {
    code: "DESKTOP_ERROR",
    message: error instanceof Error ? error.message : String(error),
    retryable: false,
  };
}

export async function runWithBusy<Result>(
  dependencies: Pick<WorkspaceDomainContext, "dispatch" | "reportError">,
  operation: () => Promise<Result>,
): Promise<Result | undefined> {
  dependencies.dispatch({ type: "busy", busy: true });
  dependencies.dispatch({ type: "error", error: null });
  try {
    return await operation();
  } catch (error) {
    dependencies.reportError(error);
    return undefined;
  } finally {
    dependencies.dispatch({ type: "busy", busy: false });
  }
}
