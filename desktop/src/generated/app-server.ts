/* AUTO-GENERATED from protocol/app-server.schema.json. DO NOT EDIT. */

export type ClientSurface = "app_server" | "automation" | "cli" | "desktop" | "headless" | "internal" | "web";
export type TrustState = "trusted" | "untrusted";
export type JsonValue =
  | JsonValue[]
  | {
      [k: string]: JsonValue;
    }
  | (null | string | number | boolean);
export type ConfigScope = "project" | "user";
export type Tokenlimitfield = ("max_completion_tokens" | "max_tokens") | null;
export type Temperature = null | boolean;
export type Systemrole = ("developer" | "system" | "user") | null;
export type Reasoningfield = ("omit" | "reasoning" | "reasoning_effort") | null;
export type Reasoningcontent = ("empty" | "omit" | "preserve") | null;
export type Toolmessagename = null | boolean;
export type Paralleltoolcalls = null | boolean;
export type ProviderProtocol = "anthropic_messages" | "auto" | "openai_chat" | "openai_responses";
export type SkillReadParams =
  | ({
      skillId: string;
      [k: string]: unknown;
    } & {
      projectId: string;
      skillId?: string;
      /**
       * Deprecated compatibility selector; use skillId.
       */
      name?: string;
    })
  | ({
      name: string;
      [k: string]: unknown;
    } & {
      projectId: string;
      skillId?: string;
      /**
       * Deprecated compatibility selector; use skillId.
       */
      name?: string;
    });
export type AutomationScheduleKind = "interval" | "manual";
/**
 * Controls interval scheduling. Manual Automations are always enabled.
 */
export type AutomationActivationStatus = "enabled" | "paused";
export type ThreadMode = "brief" | "code" | "goal" | "paper" | "review";
/**
 * User-facing tool access preset shared by Desktop and CLI.
 */
export type ExecutionAccessPreset = "ask" | "full_access" | "read_only";
export type ApprovalDecision = "approved_once" | "approved_session" | "denied";
export type ExecutionPermissionMode = "default" | "full_auto" | "plan";
export type AutomationStatus = "enabled" | "paused" | "retired";
export type AutomationTrigger = "manual" | "scheduled";
export type AutomationRunStatus =
  "blocked" | "completed" | "failed" | "interrupted" | "queued" | "running" | "skipped" | "waiting";
export type ThreadStatus = "archived" | "failed" | "idle" | "running" | "waiting";
export type TurnStatus = "completed" | "failed" | "interrupted" | "queued" | "running" | "waiting_approval";
export type GoalStatus = "active" | "blocked" | "budget_limited" | "complete" | "paused";
export type ItemKind =
  | "approval_request"
  | "artifact"
  | "assistant_message"
  | "command_execution"
  | "completion"
  | "diff"
  | "error"
  | "file_change"
  | "plan"
  | "reasoning_summary"
  | "test_result"
  | "tool_call"
  | "user_message"
  | "workflow_stage";
export type ItemStatus = "completed" | "declined" | "failed" | "in_progress" | "pending";
export type ApprovalStatus = "approved_once" | "approved_session" | "cancelled" | "denied" | "expired" | "pending";
export type WorkflowStatus = "cancelled" | "completed" | "failed" | "queued" | "running" | "waiting";
export type TurnPlanUpdatedEvent = Event & {
  payload: {
    plan: TurnPlan;
  };
  [k: string]: unknown;
};
export type PlanStepStatus = "completed" | "in_progress" | "pending";

/**
 * Canonical JSON-RPC data contracts for the DeepCode desktop client.
 */
export interface AppServer {
  methodParams: MethodParams;
  methodResults: MethodResults;
  notifications: Notifications;
}
export interface MethodParams {
  initialize: InitializeParams;
  shutdown: EmptyParams;
  "project/list": ProjectListParams;
  "project/add": ProjectAddParams;
  "project/read": ProjectReadParams;
  "project/update": ProjectUpdateParams;
  "project/remove": ProjectReadParams;
  "directory/list": DirectoryListParams;
  "settings/read": OptionalProjectParams;
  "settings/update": SettingsUpdateParams;
  "provider/list": OptionalProjectParams;
  "provider/upsert": ProviderUpsertParams;
  "provider/remove": ConnectionIdentityParams;
  "provider/test": ProviderTestParams;
  "provider/discover": ProviderDiscoverParams;
  "model/list": ModelListParams;
  "preset/list": PresetListParams;
  "preset/current": PresetCurrentParams;
  "preset/select": PresetSelectParams;
  "skills/list": SkillListParams;
  "skill/read": SkillReadParams;
  "skills/import": SkillImportParams;
  "skills/set-enabled": SkillSetEnabledParams;
  "skills/delete": SkillIdentityParams;
  "skills/reload": ProjectReadParams;
  "plugins/list": EmptyParams;
  "plugins/add": PluginAddParams;
  "plugins/set-enabled": PluginSetEnabledParams;
  "plugins/remove": PluginIdentityParams;
  "hooks/list": ProjectReadParams;
  "hooks/approve": HookApproveParams;
  "mcp/list": OptionalProjectParams;
  "mcp/upsert": McpUpsertParams;
  "mcp/remove": McpRemoveParams;
  "mcp/presets": OptionalProjectParams;
  "mcp/preset/add": McpPresetAddParams;
  "mcp/set-enabled": McpSetEnabledParams;
  "mcp/probe": McpIdentityParams;
  "mcp/oauth/start": McpOAuthStartParams;
  "mcp/oauth/cancel": McpIdentityParams;
  "mcp/oauth/logout": McpIdentityParams;
  "diagnostics/read": OptionalProjectParams;
  "automation/list": AutomationListParams;
  "automation/create": AutomationCreateParams;
  "automation/update": AutomationUpdateParams;
  "automation/remove": AutomationIdentityParams;
  "automation/run": AutomationRunParams;
  "automation/runs": AutomationRunsParams;
  "thread/start": ThreadStartParams;
  "thread/list": ThreadListParams;
  "thread/read": ThreadReadParams;
  "thread/rename": ThreadRenameParams;
  "thread/model": ThreadModelParams;
  "thread/execution/update": ThreadExecutionParams;
  "thread/permission/update": ThreadPermissionUpdateParams;
  "thread/archive": ThreadReadParams;
  "thread/delete": ThreadReadParams;
  "thread/fork": ThreadForkParams;
  "thread/goal/get": ThreadReadParams;
  "thread/goal/set": GoalSetParams;
  "thread/goal/pause": GoalIdentityParams;
  "thread/goal/resume": GoalContinuationParams;
  "thread/goal/continue": GoalContinuationParams;
  "thread/goal/clear": GoalIdentityParams;
  "thread/goal/checks/confirm": GoalChecksConfirmParams;
  "thread/goal/checks/dismiss": GoalIdentityParams;
  "turn/start": TurnStartParams;
  "turn/enqueue": TurnStartParams;
  "turn/steer": TurnSteerParams;
  "turn/read": TurnReadParams;
  "turn/interrupt": TurnInterruptParams;
  "turn/retry": TurnRetryParams;
  "gate/check": GateCheckParams;
  "workflow/start": WorkflowStartParams;
  "workflow/read": WorkflowRunParams;
  "workflow/list": ThreadReadParams;
  "workflow/interrupt": WorkflowRunParams;
  "workflow/retry": WorkflowRunParams;
  "workflow/respond": WorkflowRespondParams;
  "artifact/list": ThreadReadParams;
  "artifact/read": ArtifactReadParams;
  "checkpoint/list": CheckpointListParams;
  "checkpoint/read": CheckpointReadParams;
  "checkpoint/restore": CheckpointRestoreParams;
  "checkpoint/delete": CheckpointDeleteParams;
  "browser/proof/list": BrowserProofListParams;
  "browser/proof/read": BrowserProofReadParams;
  "approval/respond": ApprovalRespondParams;
  "event/replay": EventReplayParams;
  "file/list": FileListParams;
  "file/read": FileReadParams;
  "file/write": FileWriteParams;
  "git/status": ThreadReadParams;
  "git/diff": GitDiffParams;
  "git/discard": GitDiscardParams;
  "git/apply-hunk": GitApplyHunkParams;
  "git/branch/list": ThreadReadParams;
  "git/branch/checkout": GitBranchCheckoutParams;
  "git/pull-request/list": ThreadReadParams;
  "git/pull-request/diff": GitPullRequestDiffParams;
  "git/pull-request/files": GitPullRequestFilesParams;
  "git/worktree/create": ThreadReadParams;
  "git/worktree/remove": WorktreeRemoveParams;
  "git/worktree/list": GitWorktreeListParams;
  "terminal/list": TerminalListParams;
  "terminal/read": TerminalReadParams;
  "terminal/create": TerminalCreateParams;
  "terminal/write": TerminalWriteParams;
  "terminal/resize": TerminalResizeParams;
  "terminal/close": TerminalIdentityParams;
  "test/discover": ThreadReadParams;
  "test/run": TestRunParams;
  "thread/resume": ThreadResumeParams;
  "turn/input/read": TurnInputReadParams;
  "thread/execution/read": ThreadReadParams;
  "thread/context/clear": ThreadReadParams;
  "thread/context/compact": ThreadReadParams;
  "turn/list": TurnListParams;
  "model/reasoning": ModelReasoningParams;
  "provider/login/start": ProviderLoginStartParams;
  "provider/login/poll": ProviderLoginFlowParams;
  "provider/login/cancel": ProviderLoginFlowParams;
  "provider/logout": ProviderLogoutParams;
  "dictation/status": OptionalProjectParams;
  "dictation/transcribe": DictationTranscribeParams;
  "editor/complete": EditorCompleteParams;
  "savvy/status": EmptyParams;
  "savvy/set-enabled": SavvySetEnabledParams;
  "savvy/setup": SavvySetupParams;
  "telemetry/consent/get": EmptyParams;
  "telemetry/consent/set": TelemetryConsentSetParams;
  "marketplace/status": EmptyParams;
  "marketplace/wallet": MarketplaceWalletParams;
  "marketplace/jobs": MarketplaceJobsParams;
  "marketplace/job": MarketplaceJobParams;
  "marketplace/workers": MarketplaceWorkersParams;
  "marketplace/receipts": MarketplaceReceiptsParams;
  "marketplace/disputes": MarketplaceDisputesParams;
  "marketplace/reputation": MarketplaceReputationParams;
  "marketplace/command": MarketplaceCommandParams;
}
export interface InitializeParams {
  protocolVersion: "1.0";
  clientInfo: ClientInfo;
}
export interface ClientInfo {
  name: string;
  version: string;
  surface?: ClientSurface;
}
export interface EmptyParams {}
export interface ProjectListParams {
  limit?: number;
  offset?: number;
}
export interface ProjectAddParams {
  path: string;
  displayName?: string;
  trustState?: TrustState;
}
export interface ProjectReadParams {
  projectId: string;
}
export interface ProjectUpdateParams {
  projectId: string;
  displayName?: string;
  trustState?: TrustState;
  settings?: JsonObject;
}
export interface JsonObject {
  [k: string]: JsonValue;
}
export interface DirectoryListParams {
  path?: string;
}
export interface OptionalProjectParams {
  projectId?: string;
}
export interface SettingsUpdateParams {
  patch: JsonObject;
  scope?: ConfigScope;
  projectId?: string;
  riskAcknowledged?: boolean;
  expectedRevision?: string;
}
export interface ProviderUpsertParams {
  expectedRevision?: string;
  connection: ConnectionMutation;
}
export interface ConnectionMutation {
  id: string;
  label?: string;
  template?: string;
  adapter?: ("anthropic" | "openai_compat") | null;
  apiBase?: null | string;
  apiKeyEnv?: null | string;
  apiKey?: string;
  clearApiKey?: boolean;
  extraHeaders?: JsonObject;
  modelCatalog?: "anthropic" | "auto" | "manual" | "openai" | "openrouter";
  manualModels?: (ManualModelEntry | string)[];
  enabled?: boolean;
  protocol?: ProviderProtocol;
  auth?: "api_key" | "none" | "oauth";
  compat?: ProviderCompat;
}
export interface ManualModelEntry {
  id: string;
  label?: null | string;
  contextWindow?: null | number;
  maxOutputTokens?: null | number;
  reasoningEfforts?: string[] | false | null;
  compat?: ProviderCompat;
  inputModalities?: ["image" | "text", ...("image" | "text")[]] | null;
  toolCalling?: null | boolean;
}
export interface ProviderCompat {
  tokenLimitField?: Tokenlimitfield;
  temperature?: Temperature;
  systemRole?: Systemrole;
  reasoningField?: Reasoningfield;
  reasoningContent?: Reasoningcontent;
  toolMessageName?: Toolmessagename;
  parallelToolCalls?: Paralleltoolcalls;
}
export interface ConnectionIdentityParams {
  connectionId: string;
  expectedRevision?: string;
}
export interface ProviderTestParams {
  connectionId: string;
  projectId?: string;
  model?: string;
  connection?: ConnectionMutation;
  mode?: "agent" | "quick";
}
export interface ProviderDiscoverParams {
  connectionId?: string;
  template?: string;
  apiBase?: string;
  apiKey?: string;
  projectId?: string;
  connection?: ConnectionMutation;
}
export interface ModelListParams {
  connectionId: string;
  projectId?: string;
  refresh?: boolean;
}
export interface PresetListParams {
  projectId: string;
}
export interface PresetCurrentParams {
  threadId: string;
}
export interface PresetSelectParams {
  threadId: string;
  agentPreset: null | string;
}
export interface SkillListParams {
  projectId: string;
  refresh?: boolean;
}
export interface SkillImportParams {
  projectId: string;
  path: string;
  scope: ConfigScope;
}
export interface SkillSetEnabledParams {
  projectId: string;
  skillId: string;
  enabled: boolean;
  scope: ConfigScope;
}
export interface SkillIdentityParams {
  projectId: string;
  skillId: string;
}
export interface PluginAddParams {
  path: string;
}
export interface PluginSetEnabledParams {
  pluginId: string;
  enabled: boolean;
}
export interface PluginIdentityParams {
  pluginId: string;
}
export interface HookApproveParams {
  projectId: string;
  digest: string;
}
export interface McpUpsertParams {
  projectId?: string;
  scope: ConfigScope;
  name: string;
  server: JsonObject;
}
export interface McpRemoveParams {
  projectId?: string;
  scope: ConfigScope;
  name: string;
}
export interface McpPresetAddParams {
  projectId?: string;
  presetId: string;
  enabled?: boolean;
}
export interface McpSetEnabledParams {
  projectId?: string;
  name: string;
  enabled: boolean;
}
export interface McpIdentityParams {
  projectId?: string;
  name: string;
}
export interface McpOAuthStartParams {
  projectId?: string;
  name: string;
  openBrowser?: boolean;
  resetCredentials?: boolean;
}
export interface AutomationListParams {
  projectId?: string;
  limit?: number;
  offset?: number;
}
export interface AutomationCreateParams {
  projectId: string;
  name: string;
  prompt: string;
  scheduleKind: AutomationScheduleKind;
  intervalSeconds?: number;
  /**
   * Controls interval scheduling. Manual Automations must omit this field or set it to true.
   */
  enabled?: boolean;
}
export interface AutomationUpdateParams {
  automationId: string;
  name?: string;
  prompt?: string;
  status?: AutomationActivationStatus;
  scheduleKind?: AutomationScheduleKind;
  intervalSeconds?: number;
}
export interface AutomationIdentityParams {
  automationId: string;
}
export interface AutomationRunParams {
  automationId: string;
  requestId?: string;
}
export interface AutomationRunsParams {
  automationId: string;
  limit?: number;
  offset?: number;
}
export interface ThreadStartParams {
  projectId: string;
  title: string;
  mode?: ThreadMode;
  connectionId?: string;
  model?: string;
  reasoningEffort?: string;
  /**
   * Optional Session cap for future Turns. Omit or pass null to follow the model's published window.
   */
  contextWindow?: null | number;
  workspacePath?: string;
  parentThreadId?: string;
  agentPreset?: string;
}
export interface ThreadListParams {
  projectId?: string;
  includeArchived?: boolean;
  limit?: number;
  offset?: number;
  cwd?: string;
}
export interface ThreadReadParams {
  threadId: string;
}
export interface ThreadRenameParams {
  threadId: string;
  title: string;
}
export interface ThreadModelParams {
  threadId: string;
  model: null | string;
  connectionId?: null | string;
}
export interface ThreadExecutionParams {
  threadId: string;
  connectionId: null | string;
  model: null | string;
  reasoningEffort: null | string;
  /**
   * Null clears the Session cap and follows the model's published context window.
   */
  contextWindow?: null | number;
}
export interface ThreadPermissionUpdateParams {
  threadId: string;
  /**
   * Null clears the Session override and inherits Settings.
   */
  accessPreset: ExecutionAccessPreset | null;
  /**
   * Required true when selecting full_access.
   */
  riskAcknowledged?: boolean;
}
export interface ThreadForkParams {
  threadId: string;
  title?: string;
}
export interface GoalSetParams {
  threadId: string;
  objective?: string;
  tokenBudget?: null | number;
  /**
   * Active time the Goal may use, in seconds; null for no limit. Left out when editing, the current limit stays.
   */
  timeBudgetSeconds?: null | number;
  skills?:
    | []
    | [string]
    | [string, string]
    | [string, string, string]
    | [string, string, string, string]
    | [string, string, string, string, string]
    | [string, string, string, string, string, string]
    | [string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string];
  expectedGoalId?: null | string;
  start?: boolean;
  /**
   * Confirmed checks for a new Goal; only when creating one.
   */
  checks?:
    | []
    | [GoalCheckInput]
    | [GoalCheckInput, GoalCheckInput]
    | [GoalCheckInput, GoalCheckInput, GoalCheckInput]
    | [GoalCheckInput, GoalCheckInput, GoalCheckInput, GoalCheckInput]
    | [GoalCheckInput, GoalCheckInput, GoalCheckInput, GoalCheckInput, GoalCheckInput]
    | [GoalCheckInput, GoalCheckInput, GoalCheckInput, GoalCheckInput, GoalCheckInput, GoalCheckInput]
    | [GoalCheckInput, GoalCheckInput, GoalCheckInput, GoalCheckInput, GoalCheckInput, GoalCheckInput, GoalCheckInput]
    | [
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput
      ]
    | [
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput
      ]
    | [
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput
      ]
    | [
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput
      ]
    | [
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput
      ];
}
export interface GoalCheckInput {
  requirement: string;
  /**
   * An argument list DeepCode runs in the workspace without a shell when the Goal is claimed complete; empty when the requirement is left to the reviewer.
   *
   * @maxItems 64
   */
  command?: string[];
}
export interface GoalIdentityParams {
  threadId: string;
  expectedGoalId: string;
}
export interface GoalContinuationParams {
  threadId: string;
  expectedGoalId: string;
  connectionId?: string;
  model?: string;
  reasoningEffort?: string;
}
export interface GoalChecksConfirmParams {
  threadId: string;
  expectedGoalId: string;
  checks:
    | []
    | [GoalCheckInput]
    | [GoalCheckInput, GoalCheckInput]
    | [GoalCheckInput, GoalCheckInput, GoalCheckInput]
    | [GoalCheckInput, GoalCheckInput, GoalCheckInput, GoalCheckInput]
    | [GoalCheckInput, GoalCheckInput, GoalCheckInput, GoalCheckInput, GoalCheckInput]
    | [GoalCheckInput, GoalCheckInput, GoalCheckInput, GoalCheckInput, GoalCheckInput, GoalCheckInput]
    | [GoalCheckInput, GoalCheckInput, GoalCheckInput, GoalCheckInput, GoalCheckInput, GoalCheckInput, GoalCheckInput]
    | [
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput
      ]
    | [
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput
      ]
    | [
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput
      ]
    | [
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput
      ]
    | [
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput,
        GoalCheckInput
      ];
}
export interface TurnStartParams {
  threadId: string;
  prompt: string;
  messageId: string;
  skills?:
    | []
    | [string]
    | [string, string]
    | [string, string, string]
    | [string, string, string, string]
    | [string, string, string, string, string]
    | [string, string, string, string, string, string]
    | [string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string];
  connectionId?: string;
  model?: string;
  reasoningEffort?: string;
}
export interface TurnSteerParams {
  threadId: string;
  expectedTurnId: string;
  prompt: string;
  messageId: string;
}
export interface TurnReadParams {
  turnId: string;
}
export interface TurnInterruptParams {
  threadId: string;
  turnId: string;
}
export interface TurnRetryParams {
  turnId: string;
  useCurrentSelection?: boolean;
}
export interface GateCheckParams {
  tool_name: string;
  payload?: JsonValue;
  safety_class?: "S0ReadOnly" | "S1Simulation" | "S2HardwareOrCritical";
  human_signature_verified?: boolean;
  approval_wait_ms?: number;
}
export interface WorkflowStartParams {
  threadId: string;
  kind: "paper2code";
  sourceType: "local" | "repository" | "requirement" | "url";
  source: string;
  options?: {
    enableIndexing?: boolean;
    planReview?: boolean;
  };
}
export interface WorkflowRunParams {
  workflowRunId: string;
}
export interface WorkflowRespondParams {
  workflowRunId: string;
  interactionId: string;
  response: JsonObject;
}
export interface ArtifactReadParams {
  artifactId: string;
  maxBytes?: number;
  /**
   * Resume position for progressive reads; omitted starts a fresh read.
   */
  offset?: number;
}
export interface CheckpointListParams {
  sessionId?: string;
  all?: boolean;
}
export interface CheckpointReadParams {
  id: string;
}
export interface CheckpointRestoreParams {
  id: string;
  sessionId: string;
}
export interface CheckpointDeleteParams {
  id: string;
}
export interface BrowserProofListParams {
  limit?: number;
}
export interface BrowserProofReadParams {
  id: string;
}
export interface ApprovalRespondParams {
  approvalId: string;
  decision: ApprovalDecision;
  message?: string;
}
export interface EventReplayParams {
  through?: number;
  threadId: string;
  after?: number;
  limit?: number;
}
export interface FileListParams {
  threadId: string;
  path?: string;
  depth?: number;
  limit?: number;
}
export interface FileReadParams {
  threadId: string;
  path: string;
  maxBytes?: number;
}
export interface FileWriteParams {
  threadId: string;
  path: string;
  content: string;
  expectedSha256: null | string;
}
export interface GitDiffParams {
  threadId: string;
  scope?: "all" | "staged" | "working";
  path?: string;
}
export interface GitDiscardParams {
  threadId: string;
  path: string;
  expectedRevision: string;
}
export interface GitApplyHunkParams {
  threadId: string;
  path: string;
  expectedRevision: string;
  hunkIndex: number;
  action: "accept" | "reject";
}
export interface GitBranchCheckoutParams {
  threadId: string;
  branch: string;
}
/**
 * Read one PR's remote changed files. Thread selection only resolves its repository.
 */
export interface GitPullRequestDiffParams {
  threadId: string;
  number: number;
}
export interface GitPullRequestFilesParams {
  threadId: string;
  number: number;
}
export interface WorktreeRemoveParams {
  threadId: string;
  disposition: "clean" | "keep";
  force?: boolean;
  deleteBranch?: boolean;
}
export interface GitWorktreeListParams {
  workspacePath?: string;
  workspaceRoot?: string;
  root?: string;
  path?: string;
  threadId?: string;
  projectId?: string;
  baseBranch?: string;
}
export interface TerminalListParams {
  threadId: string;
}
export interface TerminalReadParams {
  threadId: string;
  terminalId: string;
  offset?: number;
  limit?: number;
  through?: number;
}
export interface TerminalCreateParams {
  threadId: string;
  columns?: number;
  rows?: number;
}
export interface TerminalWriteParams {
  threadId: string;
  terminalId: string;
  data: string;
}
export interface TerminalResizeParams {
  threadId: string;
  terminalId: string;
  columns: number;
  rows: number;
}
export interface TerminalIdentityParams {
  threadId: string;
  terminalId: string;
}
export interface TestRunParams {
  threadId: string;
  turnId: string;
  commandId: string;
  timeoutSeconds?: number;
}
export interface ThreadResumeParams {
  sessionId: string;
  workspacePath?: string;
}
export interface TurnInputReadParams {
  threadId: string;
  messageId: string;
}
export interface TurnListParams {
  threadId: string;
  limit?: number;
  offset?: number;
  state?: "active" | "all" | "executing";
}
export interface ModelReasoningParams {
  projectId?: string;
  connectionId: string;
  model: string;
}
export interface ProviderLoginStartParams {
  connectionId: string;
  openBrowser?: boolean;
}
export interface ProviderLoginFlowParams {
  flowId: string;
}
export interface ProviderLogoutParams {
  connectionId: string;
}
export interface DictationTranscribeParams {
  audio: string;
  mimeType: string;
  language?: null | string;
  projectId?: string;
}
export interface EditorCompleteParams {
  path?: string;
  language?: string;
  prefix: string;
  suffix: string;
  workspacePath?: string;
  maxTokens?: number;
  timeoutMs?: number;
}
export interface SavvySetEnabledParams {
  enabled: boolean;
}
export interface SavvySetupParams {
  model?: string;
  baseUrl?: string;
  apiKeyEnv?: string;
  dryRun?: boolean;
}
export interface TelemetryConsentSetParams {
  enabled: boolean;
  payloadVersion?: string;
}
export interface MarketplaceWalletParams {
  walletId?: string;
}
export interface MarketplaceJobsParams {
  tab?: "buying" | "selling" | "public";
  state?: string;
  partyKind?: string;
  capability?: string;
  currency?: string;
  region?: string;
  query?: string;
  limit?: number;
  cursor?: string;
}
export interface MarketplaceJobParams {
  jobId: string;
}
export interface MarketplaceWorkersParams {
  partyType?: string;
  capability?: string;
  jurisdiction?: string;
  query?: string;
  limit?: number;
  cursor?: string;
}
export interface MarketplaceReceiptsParams {
  jobId?: string;
  workerId?: string;
  status?: string;
  kind?: string;
  limit?: number;
  cursor?: string;
}
export interface MarketplaceDisputesParams {
  status?: string;
  limit?: number;
  cursor?: string;
}
export interface MarketplaceReputationParams {
  principalId?: string;
}
export interface MarketplaceCommandParams {
  command:
    | "fund"
    | "verify"
    | "release"
    | "dispute"
    | "refund"
    | "approve"
    | "reject"
    | "deliver"
    | "accept-bid"
    | "publish"
    | "cancel";
  jobId: string;
  milestoneId?: string;
  bidId?: string;
  approvalId?: string;
  expectedRevision: number;
  idempotencyKey: string;
  reason?: string;
  decision?: "accepted" | "rejected" | "changes-requested";
  evidenceRefs?: string[];
  amountMinor?: string;
  currency?: string;
}
export interface MethodResults {
  initialize: InitializeResult;
  shutdown: {
    accepted: boolean;
  };
  "provider/list": ConnectionCatalogResult;
  "provider/upsert": ConnectionCatalogResult;
  "provider/remove": ConnectionRemoveResult;
  "provider/test": ProviderTestResult;
  "provider/discover": ProviderDiscoverResult;
  "model/list": ModelCatalogResult;
  "project/list": {
    projects: Project[];
  };
  "project/add": {
    project: Project;
  };
  "project/read": {
    project: Project;
  };
  "project/update": {
    project: Project;
  };
  "project/remove": {
    removed: boolean;
  };
  "directory/list": {
    path: string;
    parent: null | string;
    home: string;
    folders: {
      name: string;
      path: string;
    }[];
    truncated: boolean;
  };
  "settings/read": {
    settings: SettingsSnapshot;
  };
  "settings/update": {
    settings: SettingsSnapshot;
  };
  "preset/list": PresetListResult;
  "preset/current": PresetCurrentResult;
  "preset/select": PresetSelectResult;
  "skills/list": SkillCatalogResult;
  "skill/read": {
    skill: SkillDetail;
  };
  "skills/import": {
    skill: SkillDetail;
  };
  "skills/set-enabled": SkillCatalogResult;
  "skills/delete": {
    removed: boolean;
  };
  "skills/reload": SkillCatalogResult;
  "plugins/list": PluginCatalogResult;
  "plugins/add": PluginCatalogResult;
  "plugins/set-enabled": PluginCatalogResult;
  "plugins/remove": {
    removed: boolean;
    plugin: PluginInfo;
  };
  "hooks/list": HookCatalogResult;
  "hooks/approve": HookCatalogResult;
  "mcp/list": McpInventory;
  "mcp/upsert": McpInventory;
  "mcp/remove": McpInventory;
  "mcp/presets": McpPresetInventory;
  "mcp/preset/add": McpInventory;
  "mcp/set-enabled": McpInventory;
  "mcp/probe": McpProbeResult;
  "mcp/oauth/start": McpOAuthFlow;
  "mcp/oauth/cancel": {
    cancelled: boolean;
  };
  "mcp/oauth/logout": {
    removed: boolean;
  };
  "diagnostics/read": {
    diagnostics: DiagnosticsSnapshot;
  };
  "automation/list": {
    automations: Automation[];
    latestRuns: AutomationRun[];
    schedulerActive: boolean;
    executionMode: "requires_live_runtime";
    hasMore: boolean;
    nextOffset: null | number;
  };
  "automation/create": {
    automation: Automation;
    thread: Thread;
  };
  "automation/update": {
    automation: Automation;
  };
  "automation/remove": {
    removed: boolean;
  };
  "automation/run": {
    run: AutomationRun;
    turn: Turn | null;
  };
  "automation/runs": {
    runs: AutomationRun[];
    hasMore: boolean;
    nextOffset: null | number;
  };
  "thread/start": {
    thread: Thread;
  };
  "thread/list": {
    threads: Thread[];
  };
  "thread/read": {
    thread: Thread;
  };
  "thread/rename": {
    thread: Thread;
  };
  "thread/model": {
    thread: Thread;
  };
  "thread/execution/update": {
    thread: Thread;
  };
  "thread/permission/update": {
    thread: Thread;
  };
  "thread/archive": {
    thread: Thread;
  };
  "thread/delete": {
    threadId: string;
    cleanupPending: boolean;
  };
  "thread/fork": {
    thread: Thread;
  };
  "thread/goal/get": GoalResult;
  "thread/goal/set": GoalResult;
  "thread/goal/pause": GoalResult;
  "thread/goal/resume": GoalResult;
  "thread/goal/continue": GoalContinueResult;
  "thread/goal/clear": GoalResult;
  "thread/goal/checks/confirm": GoalResult;
  "thread/goal/checks/dismiss": GoalResult;
  "turn/start": TurnSnapshotResult;
  "turn/enqueue": TurnSnapshotResult;
  "turn/steer": TurnSteerResult;
  "turn/read": TurnSnapshotResult;
  "turn/interrupt": {
    accepted: boolean;
    turn: Turn;
  };
  "turn/retry": TurnSnapshotResult;
  "gate/check": GateCheckResult;
  "workflow/start": WorkflowSnapshotResult;
  "workflow/read": WorkflowSnapshotResult;
  "workflow/list": {
    workflows: WorkflowRun[];
  };
  "workflow/interrupt": {
    accepted: boolean;
    workflow: WorkflowRun;
  };
  "workflow/retry": WorkflowSnapshotResult;
  "workflow/respond": {
    workflow: WorkflowRun;
  };
  "artifact/list": {
    artifacts: Artifact[];
  };
  "artifact/read": {
    artifact: Artifact;
    content: null | string;
    truncated: boolean;
    directory: boolean;
    nextOffset?: null | number;
  };
  "checkpoint/list": {
    checkpoints: CheckpointSummary[];
  };
  "checkpoint/read": {
    checkpoint: CheckpointFile;
  };
  "checkpoint/restore": {
    checkpoint: CheckpointSummary;
    restoredCount: number;
  };
  "checkpoint/delete": {
    deletedId: string;
  };
  "browser/proof/list": {
    proofs: BrowserProofSummary[];
  };
  "browser/proof/read": BrowserProofDetail;
  "approval/respond": {
    approval: Approval;
  };
  "event/replay": {
    headSequence?: number;
    events: Event[];
    nextAfter: null | number;
    hasMore: boolean;
  };
  "file/list": {
    entries: FileEntry[];
    truncated: boolean;
  };
  "file/read": {
    file: FileContent;
  };
  "file/write": {
    file: FileContent;
  };
  "git/status": {
    status: GitStatus;
  };
  "git/diff": {
    files: FileDiff[];
  };
  "git/discard": {
    discarded: boolean;
    path: string;
  };
  "git/apply-hunk": GitApplyHunkResult;
  "git/branch/list": {
    branches: GitBranch[];
  };
  "git/branch/checkout": GitBranchCheckoutResult;
  "git/pull-request/list": GitPullRequestListResult;
  "git/pull-request/diff": GitPullRequestDiff;
  "git/pull-request/files": {
    files: GitPullRequestFile[];
  };
  "git/worktree/create": WorktreeResult;
  "git/worktree/remove": WorktreeResult;
  "git/worktree/list": GitWorktreeListResult;
  "terminal/list": TerminalListResult;
  "terminal/read": TerminalReadResult;
  "terminal/create": {
    terminal: TerminalInfo;
  };
  "terminal/write": {
    written: number;
  };
  "terminal/resize": {
    terminal: TerminalInfo;
  };
  "terminal/close": {
    accepted: boolean;
  };
  "test/discover": {
    commands: TestCommand[];
  };
  "test/run": {
    item: Item;
    command: TestCommand;
    exitCode: null | number;
    timedOut: boolean;
    durationMs: number;
    stdout: string;
    stderr: string;
    outputTruncated: boolean;
  };
  "thread/resume": {
    thread: Thread;
  };
  "turn/input/read": TurnInputReadResult;
  "thread/execution/read": ThreadExecutionReadResult;
  "thread/context/clear": EmptyParams;
  "thread/context/compact": JsonObject;
  "turn/list": TurnListResult;
  "model/reasoning": ModelReasoningResult;
  "provider/login/start": ProviderLoginFlow;
  "provider/login/poll": ProviderLoginFlow;
  "provider/login/cancel": ProviderLoginFlow;
  "provider/logout": ProviderLogoutResult;
  "dictation/status": DictationStatusResult;
  "dictation/transcribe": DictationTranscribeResult;
  "editor/complete": EditorCompleteResult;
  "savvy/status": SavvyStatusResult;
  "savvy/set-enabled": SavvyStatusResult;
  "savvy/setup": SavvySetupResult;
  "telemetry/consent/get": TelemetryConsentResult;
  "telemetry/consent/set": TelemetryConsentResult;
  "marketplace/status": MarketplaceStatusResult;
  "marketplace/wallet": MarketplaceWalletResult;
  "marketplace/jobs": MarketplaceJobListResult;
  "marketplace/job": MarketplaceJobDetailResult;
  "marketplace/workers": MarketplaceWorkersResult;
  "marketplace/receipts": MarketplaceReceiptsResult;
  "marketplace/disputes": MarketplaceDisputesResult;
  "marketplace/reputation": MarketplaceReputationResult;
  "marketplace/command": MarketplaceCommandResult;
}
export interface InitializeResult {
  protocolVersion: "1.0";
  serverInfo: ClientInfo;
  clientInfo: ClientInfo;
  capabilities: {
    methods: string[];
    eventReplay: boolean;
    liveEvents: boolean;
    maxMessageBytes: number;
    requestTimeouts?: {
      defaultSeconds: number;
      methodSeconds: {
        [k: string]: number;
      };
    };
    requestRetry?: {
      default: "never";
      readMethods: string[];
      keyedMethods: {
        [k: string]: string;
      };
    };
  };
  serviceInfo?: {
    frontendBuildId?: null | string;
    instanceId: string;
    schemaVersion: number;
    transport: "websocket";
    shutdownScope: "connection";
  };
}
export interface ConnectionCatalogResult {
  connections: ConnectionInfo[];
  templates: ConnectionTemplate[];
  configPath: string;
  credentialPath: string;
}
export interface ConnectionInfo {
  id: string;
  label: string;
  providerName: string;
  adapter: "anthropic" | "openai_compat";
  apiBase: null | string;
  apiKeyEnv: null | string;
  modelCatalog: "anthropic" | "auto" | "manual" | "openai" | "openrouter";
  manualModels: string[];
  manualModelEntries: ManualModelEntry[];
  configured: boolean;
  credentialSource: "credential_store" | "environment" | "legacy_config" | "missing" | "not_required" | "oauth";
  local: boolean;
  enabled: boolean;
  explicit: boolean;
  protocol?: ProviderProtocol;
  auth?: "api_key" | "none" | "oauth";
  compat?: ProviderCompat;
  accountId?: null | string;
}
export interface ConnectionTemplate {
  name: string;
  label: string;
  adapter: string;
  defaultApiBase: null | string;
  apiKeyEnv: null | string;
  requiresApiBase: boolean;
  local: boolean;
}
export interface ConnectionRemoveResult {
  removed: boolean;
  connections: ConnectionInfo[];
  templates: ConnectionTemplate[];
  configPath: string;
  credentialPath: string;
}
export interface ProviderTestResult {
  connectionId: string;
  status: "connected" | "error" | "limited" | "ready";
  ok: boolean;
  latencyMs: number;
  modelCount: number;
  error: null | string;
  stages:
    | [ProviderVerificationStage, ProviderVerificationStage, ProviderVerificationStage]
    | [ProviderVerificationStage, ProviderVerificationStage, ProviderVerificationStage, ProviderVerificationStage]
    | [
        ProviderVerificationStage,
        ProviderVerificationStage,
        ProviderVerificationStage,
        ProviderVerificationStage,
        ProviderVerificationStage
      ]
    | [
        ProviderVerificationStage,
        ProviderVerificationStage,
        ProviderVerificationStage,
        ProviderVerificationStage,
        ProviderVerificationStage,
        ProviderVerificationStage
      ]
    | [
        ProviderVerificationStage,
        ProviderVerificationStage,
        ProviderVerificationStage,
        ProviderVerificationStage,
        ProviderVerificationStage,
        ProviderVerificationStage,
        ProviderVerificationStage
      ];
}
export interface ProviderVerificationStage {
  id: "catalog" | "continuation" | "credential" | "image" | "model" | "reasoning" | "stream" | "tool";
  status: "failed" | "not_run" | "passed" | "skipped";
  detail: string;
  latencyMs: null | number;
  modelCount: null | number;
  modelId: null | string;
}
export interface ProviderDiscoverResult {
  models: CatalogModel[];
  error: null | string;
}
export interface CatalogModel {
  id: string;
  name: string;
  contextWindow: number;
  maxOutputTokens: number;
  supportedParameters: string[];
  reasoning: ReasoningCapabilities | null;
  inputModalities?: ["image" | "text"] | ["image" | "text", "image" | "text"] | null;
  toolCalling?: null | boolean;
}
export interface ReasoningCapabilities {
  supportedEfforts: string[];
  defaultEffort: null | string;
  defaultEnabled: boolean;
  mandatory: boolean;
  supportsSummary: boolean;
}
export interface ModelCatalogResult {
  connectionId: string;
  models: CatalogModel[];
  source: string;
  stale: boolean;
  error: null | string;
  refreshedAt: null | number;
}
export interface Project {
  id: string;
  canonicalPath: string;
  displayName: string;
  trustState: TrustState;
  settings: JsonObject;
  createdAt: string;
  updatedAt: string;
  lastOpenedAt: string;
}
export interface SettingsSnapshot {
  configPath: string;
  configRevision: string;
  agents: JsonObject;
  security: JsonObject;
  /**
   * Goal completion checking: goal.completionVerifier and goal.maxRejections.
   */
  goal?: {
    completionVerifier: "off" | "reviewer" | "rule";
    maxRejections: number;
  };
  permissionModeExplicit: boolean;
  userAccessPreset: ExecutionAccessPreset | null;
  projectAccessPreset: ExecutionAccessPreset | null;
  resolvedDefaultSecurityProfile: ExecutionSecurityProfile;
  resolvedDefaultSecuritySource: "built_in" | "environment" | "project" | "project_legacy" | "user" | "user_legacy";
  /**
   * Security settings the project's config file asks for but cannot set: Full access, or the sandbox off.
   */
  ignoredProjectSecurity: ("accessPreset" | "sandbox")[];
  editor?: {
    inlineCompletions: {
      enabled: boolean;
      debounceMs: number;
      latencyBudgetMs: number;
      maxTokens: number;
    };
  };
  /**
   * Voice input for the prompt box: the user-level dictation block, or null when dictation is off.
   */
  dictation?: DictationSettings | null;
  providers: SettingsProvider[];
  models: SettingsModel[];
}
/**
 * Immutable, resolved tool-security snapshot used by one Turn.
 */
export interface ExecutionSecurityProfile {
  accessPreset: ExecutionAccessPreset | null;
  permissionMode: ExecutionPermissionMode;
  commandSandbox: boolean;
  filesystemScope: "unrestricted" | "workspace";
  approvalPolicy: "never" | "on_request";
  /**
   * Ordered, immutable rules evaluated within the preset safety boundary.
   */
  permissionRules: ExecutionPermissionRule[];
}
/**
 * One immutable tool-permission rule captured for a Turn.
 */
export interface ExecutionPermissionRule {
  permission: string;
  pattern: string;
  action: "allow" | "ask" | "deny";
}
/**
 * Voice input for the prompt box: the user-level dictation block.
 */
export interface DictationSettings {
  endpoint: string;
  model: string;
  language: null | string;
  apiKeyEnv: null | string;
  timeoutSeconds: number;
  maxAudioSeconds: number;
}
export interface SettingsProvider {
  id: string;
  name: string;
  label: string;
  configured: boolean;
  credentialSource: "config" | "environment" | "missing" | "not_required";
  apiBase: null | string;
  local: boolean;
}
export interface SettingsModel {
  id: string;
  contextWindow: number;
  maxOutputTokens: number;
  source: string;
}
export interface PresetListResult {
  presets: AgentPresetEntry[];
}
export interface AgentPresetEntry {
  id: string;
  trust: "project" | "system" | "user";
  name: string;
  description: string;
  tools: string[] | null;
  disallowedTools: string[] | null;
  broken: null | string;
}
export interface PresetCurrentResult {
  agentPreset: null | string;
}
export interface PresetSelectResult {
  agentPreset: null | string;
}
export interface SkillCatalogResult {
  skills: SkillInfo[];
  warnings: string[];
  catalogRevision: string;
  authoringSkillId: null | string;
}
export interface SkillInfo {
  id: string;
  name: string;
  description: string;
  allowedTools: string[];
  scope: "project" | "system" | "user";
  sourceRoot: "agents" | "claude" | "deepcode" | "system";
  source: string;
  location: string;
  originKind: "bundled" | "local" | "provider";
  originLabel: string;
  providerKind: "custom" | "executor" | "local" | "orchestrator";
  providerId: string;
  packageId: string;
  status: "active" | "disabled" | "invalid" | "shadowed";
  enabled: boolean;
  selectable: boolean;
  revision: string;
  byteSize: number;
  shadowedBy: null | string;
  error: null | string;
  displayName: null | string;
  shortDescription: null | string;
  iconSmall: null | string;
  iconLarge: null | string;
  brandColor: null | string;
  defaultPrompt: null | string;
  allowImplicitInvocation: boolean;
  configurableScopes: ConfigScope[];
  deletable: boolean;
}
export interface SkillDetail {
  id: string;
  name: string;
  description: string;
  allowedTools: string[];
  scope: "project" | "system" | "user";
  sourceRoot: "agents" | "claude" | "deepcode" | "system";
  source: string;
  location: string;
  originKind: "bundled" | "local" | "provider";
  originLabel: string;
  providerKind: "custom" | "executor" | "local" | "orchestrator";
  providerId: string;
  packageId: string;
  status: "active" | "disabled" | "invalid" | "shadowed";
  enabled: boolean;
  selectable: boolean;
  revision: string;
  byteSize: number;
  shadowedBy: null | string;
  error: null | string;
  displayName: null | string;
  shortDescription: null | string;
  iconSmall: null | string;
  iconLarge: null | string;
  brandColor: null | string;
  defaultPrompt: null | string;
  allowImplicitInvocation: boolean;
  configurableScopes: ConfigScope[];
  deletable: boolean;
  instructions: string;
  truncated: boolean;
}
export interface PluginCatalogResult {
  plugins: PluginInfo[];
  diagnostics: PluginDiagnostic[];
  revision: string;
}
export interface PluginInfo {
  id: string;
  name: string;
  version: null | string;
  description: string;
  status: "active" | "disabled" | "invalid";
  enabled: boolean;
  source: "linked-directory";
  path: string;
  schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json" | null;
  manifestPath: string;
  manifestRevision: null | string;
  components: PluginComponent[];
  diagnostics: PluginDiagnostic[];
  error: null | string;
}
export interface PluginComponent {
  kind: "mcp" | "skills";
  status: "invalid" | "ready" | "unsupported";
  resource: null | string;
  itemCount: null | number;
  diagnostics: PluginDiagnostic[];
}
export interface PluginDiagnostic {
  code: string;
  severity: "error" | "warning";
  message: string;
  component: ("mcp" | "skills") | null;
  resource: null | string;
}
export interface HookCatalogResult {
  hooks: HookInfo[];
  warnings: string[];
  truncated: boolean;
  projectHooks: ProjectHooksApproval;
}
export interface HookInfo {
  eventName: string;
  matcher: null | string;
  command: string;
  timeoutSeconds: number;
  source: "project" | "user";
  sourcePath: string;
  displayOrder: number;
  statusMessage: null | string;
}
/**
 * Whether the project's own hooks run on the next Turn. status is none when the project declares no runnable hooks, approved when digest is the approved one, else unapproved (new or changed since approval).
 */
export interface ProjectHooksApproval {
  digest: string;
  approvedDigest: null | string;
  status: "approved" | "none" | "unapproved";
}
export interface McpInventory {
  servers: McpServerInfo[];
  userConfigPath: string;
  projectConfigPath: null | string;
}
export interface McpServerInfo {
  id: string;
  name: string;
  pluginId: null | string;
  policyKey: null | string;
  transport: "sse" | "stdio" | "streamableHttp";
  command: null | string;
  args: string[];
  cwd: null | string;
  url: null | string;
  auth: "oauth" | null;
  enabled: boolean;
  required: boolean;
  enabledTools: string[] | null;
  disabledTools: string[];
  startupTimeoutSeconds: number;
  toolTimeoutSeconds: number;
  approvalMode: "approve" | "auto" | "prompt" | "writes";
  description: null | string;
  envKeys: string[];
  forwardedEnvKeys: string[];
  requiredEnvKeys: string[];
  missingEnvKeys: string[];
  credentialEnvKeys: string[];
  credentialEnv: {
    [k: string]: string;
  };
  headerKeys: string[];
  envHttpHeaders: {
    [k: string]: string;
  };
  envUrlParams: {
    [k: string]: string;
  };
  source: "plugin" | "project" | "user";
  configurationState: "blocked" | "configured" | "disabled" | "invalid" | "missing_credentials";
  configurationMessage: string;
  authState: "authenticated" | "authorizing" | "login_required" | "not_required";
  runtimeState: "connected" | "connecting" | "deferred" | "failed" | "stopped" | "tested";
  runtimeMessage: string;
  toolCount: number;
  resourceCount: number;
  promptCount: number;
}
export interface McpPresetInventory {
  presets: McpPresetInfo[];
  source: string;
  sourceRevision: string;
}
export interface McpPresetInfo {
  id: string;
  displayName: string;
  category: string;
  description: string;
  docsUrl: string;
  transport: "sse" | "stdio" | "streamableHttp";
  auth: "oauth" | null;
  requires: string;
  note: string;
  requiredEnvironment: string[];
  missingEnvironment: string[];
  configured: boolean;
}
export interface McpProbeResult {
  serverId: string;
  name: string;
  ok: boolean;
  transport: "sse" | "stdio" | "streamableHttp";
  toolCount: number;
  resourceCount: number;
  promptCount: number;
  elapsedSeconds: number;
  error: null | string;
}
export interface McpOAuthFlow {
  flowId: string;
  serverId: string;
  name: string;
  status:
    "authenticated" | "authorization_required" | "cancelled" | "connecting" | "failed" | "logged_out" | "starting";
  authorizationUrl: null | string;
  expiresInSeconds: number;
  error: null | string;
}
export interface DiagnosticsSnapshot {
  appVersion: string;
  pythonVersion: string;
  pythonExecutable: string;
  platform: string;
  architecture: string;
  processId: number;
  databasePath: string;
  databaseSchemaVersion: number;
  databaseBytes: number;
  sessionStorePath: string;
  sessionCount: number;
  projectCount: number;
  threadCount: number;
  workflowCount: number;
  automationCount: number;
  userConfigPath: string;
  projectConfigPath: null | string;
  projectPath: null | string;
  projectTrust: ("trusted" | "untrusted") | null;
  configError: null | string;
  checks: DiagnosticsCheck[];
}
export interface DiagnosticsCheck {
  id: string;
  label: string;
  status: "error" | "ok" | "warning";
  detail: string;
}
export interface Automation {
  id: string;
  projectId: string;
  threadId: string;
  name: string;
  currentRevisionId: string;
  prompt: string;
  status: AutomationStatus;
  scheduleKind: AutomationScheduleKind;
  intervalSeconds: null | number;
  nextRunAt: null | string;
  lastRunAt: null | string;
  createdAt: string;
  updatedAt: string;
}
export interface AutomationRun {
  id: string;
  automationId: string;
  revisionId: string;
  occurrenceId: string;
  threadId: string;
  goalId: null | string;
  turnId: null | string;
  trigger: AutomationTrigger;
  status: AutomationRunStatus;
  scheduledFor: string;
  detail: string;
  createdAt: string;
  updatedAt: string;
  startedAt: null | string;
  completedAt: null | string;
}
export interface Thread {
  id: string;
  projectId: string;
  parentThreadId: null | string;
  title: string;
  mode: ThreadMode;
  status: ThreadStatus;
  model: null | string;
  connectionId: null | string;
  reasoningEffort: null | string;
  /**
   * Optional Session cap for future Turns. Null uses the model's published window.
   */
  contextWindow: null | number;
  /**
   * Session override. Null inherits the effective Settings default.
   */
  accessPresetOverride: ExecutionAccessPreset | null;
  workspacePath: string;
  worktreePath: null | string;
  createdAt: string;
  updatedAt: string;
  archivedAt: null | string;
}
export interface Turn {
  id: string;
  threadId: string;
  ordinal: number;
  prompt: string;
  skillIds?:
    | []
    | [string]
    | [string, string]
    | [string, string, string]
    | [string, string, string, string]
    | [string, string, string, string, string]
    | [string, string, string, string, string, string]
    | [string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string];
  executionProfile?: ExecutionProfile | null;
  executionPermissionMode?: ("default" | "full_auto" | "plan") | null;
  executionSecurityProfile?: ExecutionSecurityProfile | null;
  goalId?: null | string;
  status: TurnStatus;
  stopReason: null | string;
  errorCode: null | string;
  errorMessage: null | string;
  startedAt: null | string;
  completedAt: null | string;
}
export interface ExecutionProfile {
  connectionId: string;
  providerName: string;
  adapter: "anthropic" | "openai_compat";
  modelId: string;
  contextWindow: number;
  maxOutputTokens: number;
  maxTokens: number;
  temperature: number;
  reasoningEffort: null | string;
  configRevision: string;
  protocol?: ProviderProtocol;
  providerRevision?: string;
  inputModalities?: ["image" | "text"] | ["image" | "text", "image" | "text"];
  toolCalling?: boolean;
  reasoningSupported?: boolean;
}
export interface GoalResult {
  goal: Goal | null;
  outcome: GoalOutcome | null;
  /**
   * Whether the terminal Goal deciding Turn has finished and its usage is durably accounted.
   */
  executionSettled?: boolean;
  /**
   * The Goal's latest completion reviews, oldest first.
   */
  reviews?:
    | []
    | [GoalReview]
    | [GoalReview, GoalReview]
    | [GoalReview, GoalReview, GoalReview]
    | [GoalReview, GoalReview, GoalReview, GoalReview]
    | [GoalReview, GoalReview, GoalReview, GoalReview, GoalReview]
    | [GoalReview, GoalReview, GoalReview, GoalReview, GoalReview, GoalReview]
    | [GoalReview, GoalReview, GoalReview, GoalReview, GoalReview, GoalReview, GoalReview]
    | [GoalReview, GoalReview, GoalReview, GoalReview, GoalReview, GoalReview, GoalReview, GoalReview]
    | [GoalReview, GoalReview, GoalReview, GoalReview, GoalReview, GoalReview, GoalReview, GoalReview, GoalReview]
    | [
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview
      ]
    | [
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview
      ]
    | [
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview
      ]
    | [
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview
      ]
    | [
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview
      ]
    | [
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview
      ]
    | [
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview
      ]
    | [
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview
      ]
    | [
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview
      ]
    | [
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview
      ]
    | [
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview
      ];
}
export interface Goal {
  id: string;
  threadId: string;
  objective: string;
  status: GoalStatus;
  tokenBudget: null | number;
  /**
   * Active time the Goal may use; null for no limit.
   */
  timeBudgetSeconds?: null | number;
  tokensUsed: number;
  timeUsedSeconds: number;
  skillIds:
    | []
    | [string]
    | [string, string]
    | [string, string, string]
    | [string, string, string, string]
    | [string, string, string, string, string]
    | [string, string, string, string, string, string]
    | [string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string];
  /**
   * The checklist the user confirmed.
   */
  checks:
    | []
    | [GoalCheck]
    | [GoalCheck, GoalCheck]
    | [GoalCheck, GoalCheck, GoalCheck]
    | [GoalCheck, GoalCheck, GoalCheck, GoalCheck]
    | [GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck]
    | [GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck]
    | [GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck]
    | [GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck]
    | [GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck]
    | [GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck]
    | [
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck
      ]
    | [
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck
      ];
  /**
   * A checklist the agent proposed; never run until the user confirms it.
   */
  proposedChecks:
    | []
    | [GoalCheck]
    | [GoalCheck, GoalCheck]
    | [GoalCheck, GoalCheck, GoalCheck]
    | [GoalCheck, GoalCheck, GoalCheck, GoalCheck]
    | [GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck]
    | [GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck]
    | [GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck]
    | [GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck]
    | [GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck]
    | [GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck, GoalCheck]
    | [
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck
      ]
    | [
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck,
        GoalCheck
      ];
  createdAt: string;
  updatedAt: string;
}
export interface GoalCheck {
  requirement: string;
  /**
   * An argument list DeepCode runs in the workspace without a shell when the Goal is claimed complete; empty when the requirement is left to the reviewer.
   *
   * @maxItems 64
   */
  command: string[];
}
export interface GoalOutcome {
  status: "blocked" | "complete";
  reason: string;
  source: "agent" | "migration" | "runtime" | "user";
  decidedByTurnId: null | string;
  decidedAt: string;
  evidenceRefs:
    | []
    | [GoalEvidenceRef]
    | [GoalEvidenceRef, GoalEvidenceRef]
    | [GoalEvidenceRef, GoalEvidenceRef, GoalEvidenceRef]
    | [GoalEvidenceRef, GoalEvidenceRef, GoalEvidenceRef, GoalEvidenceRef]
    | [GoalEvidenceRef, GoalEvidenceRef, GoalEvidenceRef, GoalEvidenceRef, GoalEvidenceRef]
    | [GoalEvidenceRef, GoalEvidenceRef, GoalEvidenceRef, GoalEvidenceRef, GoalEvidenceRef, GoalEvidenceRef]
    | [
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef
      ]
    | [
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef
      ]
    | [
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef
      ]
    | [
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef
      ]
    | [
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef
      ]
    | [
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef,
        GoalEvidenceRef
      ];
}
export interface GoalEvidenceRef {
  itemId: string;
  turnId: string;
  kind: ItemKind;
  status: ItemStatus;
  summary: string;
}
/**
 * One check of a completion claim, kept in the Goal's history.
 */
export interface GoalReview {
  goalId: string;
  turnId: string;
  recordedAt: string;
  /**
   * The step that reached the result.
   */
  stage: "checks" | "error" | "other" | "reviewer" | "rule";
  result: "impossible" | "passed" | "rejected" | "unavailable";
  justification: string;
  summary: string;
  requirements: GoalReviewRequirement[];
  checks: GoalReviewCheck[];
  checked: string[];
  tokens: number;
}
export interface GoalReviewRequirement {
  requirement: string;
  finding: "contradicted" | "incomplete" | "missing" | "proved" | "weak";
  evidence: string;
}
export interface GoalReviewCheck {
  requirement: string;
  command: string[];
  exitCode: null | number;
  problem: string;
  seconds: number;
  output: string;
}
export interface GoalContinueResult {
  goal: Goal;
  disposition: "alreadyRunning" | "started";
  turnId: string;
  outcome: GoalOutcome | null;
  /**
   * The Goal's latest completion reviews, oldest first.
   */
  reviews?:
    | []
    | [GoalReview]
    | [GoalReview, GoalReview]
    | [GoalReview, GoalReview, GoalReview]
    | [GoalReview, GoalReview, GoalReview, GoalReview]
    | [GoalReview, GoalReview, GoalReview, GoalReview, GoalReview]
    | [GoalReview, GoalReview, GoalReview, GoalReview, GoalReview, GoalReview]
    | [GoalReview, GoalReview, GoalReview, GoalReview, GoalReview, GoalReview, GoalReview]
    | [GoalReview, GoalReview, GoalReview, GoalReview, GoalReview, GoalReview, GoalReview, GoalReview]
    | [GoalReview, GoalReview, GoalReview, GoalReview, GoalReview, GoalReview, GoalReview, GoalReview, GoalReview]
    | [
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview
      ]
    | [
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview
      ]
    | [
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview
      ]
    | [
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview
      ]
    | [
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview
      ]
    | [
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview
      ]
    | [
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview
      ]
    | [
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview
      ]
    | [
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview
      ]
    | [
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview
      ]
    | [
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview,
        GoalReview
      ];
}
export interface TurnSnapshotResult {
  turn: Turn;
  items: Item[];
  approvals: Approval[];
}
export interface Item {
  id: string;
  threadId: string;
  turnId: string;
  ordinal: number;
  kind: ItemKind;
  status: ItemStatus;
  summary: string;
  payload: JsonObject;
  createdAt: string;
  updatedAt: string;
}
export interface Approval {
  id: string;
  threadId: string;
  turnId: string;
  itemId: string;
  category: "command" | "destructive" | "external_tool" | "file_write" | "network";
  status: ApprovalStatus;
  request: JsonObject;
  decision: JsonObject | null;
  requestedAt: string;
  resolvedAt: null | string;
}
export interface TurnSteerResult {
  deliveryState?: "accepted";
  messageId: string;
  delivery: "current_turn";
  duplicate: boolean;
  turn: Turn;
}
export interface GateCheckResult {
  allowed: boolean;
  decision: "allow" | "deny" | "escalate" | "kernel_unavailable";
  reason: string | null;
  verdict: JsonValue;
  auditEntry?: JsonValue;
  kernel: string;
}
export interface WorkflowSnapshotResult {
  workflow: WorkflowRun;
  turn: Turn;
  items: Item[];
  artifacts: Artifact[];
}
export interface WorkflowRun {
  id: string;
  threadId: string;
  turnId: string;
  kind: "paper2code";
  status: WorkflowStatus;
  input: JsonObject;
  result: JsonObject;
  attempt: number;
  retryOf: null | string;
  currentStage: null | string;
  progressCurrent: number;
  progressTotal: null | number;
  checkpoint: JsonObject;
  createdAt: string;
  updatedAt: string;
  startedAt: null | string;
  completedAt: null | string;
  errorCode: null | string;
  errorMessage: null | string;
}
export interface Artifact {
  id: string;
  threadId: string;
  turnId: null | string;
  workflowRunId: null | string;
  kind: string;
  name: string;
  mediaType: string;
  storagePath: string;
  byteSize: null | number;
  metadata: JsonObject;
  createdAt: string;
}
export interface CheckpointSummary {
  id: string;
  sessionId: string;
  createdAt: string;
  label?: null | string;
  cwd: string;
  messageCount: number;
  bytes: number;
}
export interface CheckpointFile {
  id: string;
  sessionId: string;
  createdAt: string;
  label?: null | string;
  cwd: string;
  messageCount: number;
  messages: JsonValue[];
}
export interface BrowserProofSummary {
  id: string;
  sessionId: string;
  action: string;
  url: string;
  title: string;
  /**
   * Basename of the screenshot file, or "" when none was recorded.
   */
  path: string;
  createdAt: string;
  contentPreview?: string;
}
export interface BrowserProofDetail {
  proof: BrowserProofSummary;
  /**
   * Base64 screenshot data, or null when unavailable (see reason).
   */
  screenshot: null | string;
  reason: null | string;
}
export interface Event {
  eventId: string;
  sequence: number;
  type: string;
  threadId: string;
  turnId: null | string;
  itemId: null | string;
  timestamp: string;
  payload: JsonObject;
}
export interface FileEntry {
  path: string;
  name: string;
  kind: "directory" | "file" | "symlink";
  size: null | number;
  modifiedAt: null | string;
  hidden: boolean;
}
export interface FileContent {
  path: string;
  content: string;
  byteSize: number;
  sha256: null | string;
  lineCount: number;
  truncated: boolean;
}
export interface GitStatus {
  repositoryRoot: string;
  branch: null | string;
  upstream: null | string;
  ahead: number;
  behind: number;
  detached: boolean;
  entries: GitStatusEntry[];
}
export interface GitStatusEntry {
  path: string;
  originalPath: null | string;
  indexStatus: string;
  worktreeStatus: string;
  kind: string;
}
export interface FileDiff {
  path: string;
  originalPath: null | string;
  status: string;
  binary: boolean;
  additions: number;
  deletions: number;
  revision: string;
  hunks: DiffHunk[];
}
export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  heading: string;
  lines: DiffLine[];
}
export interface DiffLine {
  kind: "addition" | "context" | "deletion" | "meta";
  text: string;
  oldLine: null | number;
  newLine: null | number;
}
export interface GitApplyHunkResult {
  applied: boolean;
  changed: boolean;
  path: string;
  file: FileContent;
}
export interface GitBranch {
  name: string;
  current: boolean;
  remote: boolean;
}
export interface GitBranchCheckoutResult {
  branch: string;
  changed: boolean;
}
export interface GitPullRequestListResult {
  available: boolean;
  source: string | null;
  reason: string | null;
  viewer?: string | null;
  pullRequests: GitPullRequestSummary[];
}
export interface GitPullRequestSummary {
  number: number;
  title: string;
  state: string;
  htmlUrl: string;
  headRef: string;
  baseRef: string;
  author: string;
  additions: number;
  deletions: number;
  updatedAt: string;
  checks: GitPullRequestChecks;
  reviewState: string | null;
  draft?: boolean;
  requestedReviewers?: string[];
}
export interface GitPullRequestChecks {
  status: string;
  conclusion: string | null;
  total: number;
  succeeded: number;
  failed: number;
  pending: number;
}
/**
 * Read-only forge review integration. Patches are bounded to 300 files, 400000 UTF-8 bytes per file and 2000000 UTF-8 bytes total, with an encoded response limit. The forge retains all review decisions.
 */
export interface GitPullRequestDiff {
  pullRequest: GitPullRequestDiffSummary;
  files: GitPullRequestDiffFile[];
  truncated: boolean;
  warnings: string[];
}
export interface GitPullRequestDiffSummary {
  number: number;
  title: string;
  url: string;
  headRefName: string | null;
  baseRefName: string | null;
  headSha: string;
  author: string;
  draft: boolean;
  state: string;
  createdAt: string;
}
export interface GitPullRequestDiffFile {
  path: string;
  oldPath: string | null;
  status: string;
  additions: number;
  deletions: number;
  categories: string[];
  /**
   * The forge supplied no text patch; this may be a binary or an omitted patch.
   */
  binary: boolean;
  truncated: boolean;
  hunks: GitReviewDiffHunk[];
}
export interface GitReviewDiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  heading: string;
  lines: GitReviewDiffLine[];
}
export interface GitReviewDiffLine {
  kind: "add" | "delete" | "context" | "no-newline";
  text: string;
  oldLine: number | null;
  newLine: number | null;
}
export interface GitPullRequestFile {
  path: string;
  status: string;
  additions: number;
  deletions: number;
}
export interface WorktreeResult {
  thread: Thread;
  path: string;
  branch: string;
  disposition: "cleaned" | "created" | "kept" | "reclaimed";
  dirty: boolean;
}
export interface GitWorktreeListResult {
  worktrees: GitWorktreeInfo[];
}
export interface GitWorktreeInfo {
  path: string;
  branch: null | string;
  base: null | string;
  baseBranch: null | string;
  ahead: number;
  behind: number;
  detached: boolean;
  dirty: boolean;
}
export interface TerminalListResult {
  terminals: {
    terminal: TerminalInfo;
    exited: boolean;
    exitCode: null | number;
  }[];
}
export interface TerminalInfo {
  terminalId: string;
  threadId: string;
  pid: number;
  columns: number;
  rows: number;
  workspacePath: string;
}
export interface TerminalReadResult {
  threadId: string;
  terminalId: string;
  data: string;
  offset: number;
  nextOffset: number;
  availableFrom: number;
  headOffset: number;
  hasMore: boolean;
  truncated: boolean;
  exited: boolean;
  exitCode: null | number;
}
export interface TestCommand {
  id: string;
  label: string;
  argv: string[];
}
export interface TurnInputReadResult {
  item: Item | null;
}
export interface ThreadExecutionReadResult {
  executionProfile: ExecutionProfile;
  securityProfile: ExecutionSecurityProfile;
}
export interface TurnListResult {
  turns: Turn[];
  hasMore: boolean;
}
export interface ModelReasoningResult {
  reasoning: ReasoningCapabilities | null;
}
export interface ProviderLoginFlow {
  flowId: string;
  connectionId: string;
  provider: "openrouter";
  status: "authenticated" | "cancelled" | "exchanging" | "expired" | "failed" | "pending" | "starting";
  authorizationUrl: null | string;
  expiresInSeconds: number;
  error: null | string;
  accountId: null | string;
  refreshSupported: false;
}
export interface ProviderLogoutResult {
  disconnected: boolean;
  remoteRevoked: false;
  manageUrl: string;
}
export interface DictationStatusResult {
  available: boolean;
  model: null | string;
  maxAudioSeconds: null | number;
}
export interface DictationTranscribeResult {
  text: string;
  model: string;
}
export interface EditorCompleteResult {
  text: string;
  model: string;
  latencyMs?: number;
}
/**
 * Savvy opt-in status read from the CLI user config (~/.dirgha/config.json). The status and toggle handlers never install, probe or start Savvy; savvy/setup is the explicit one-step setup flow.
 */
export interface SavvyStatusResult {
  enabled: boolean;
  installed: boolean;
  command: null | string;
  source: ("env" | "config" | "path") | null;
  configPath: string;
  hint: null | string;
  warning: null | string;
}
/**
 * Report from `dirgha computer setup --json`: engine install, model profile, enable and smoke test, each with pass/warn/fail/skipped and a reason.
 */
export interface SavvySetupResult {
  ok: boolean;
  dryRun: boolean;
  model: string;
  baseUrl: string;
  engine: {
    installed: boolean;
    command: null | string;
    source: ("env" | "config" | "path") | null;
    installedNow: boolean;
  };
  enabled: boolean;
  steps: SavvySetupStep[];
  nextSteps: string[];
}
export interface SavvySetupStep {
  id: "engine" | "model" | "enable" | "smoke";
  status: "pass" | "warn" | "fail" | "skipped";
  detail: string;
  hint: null | string;
}
export interface TelemetryConsentResult {
  version: number;
  enabled: boolean;
  payloadVersion: string;
  timestamp: null | string;
  consent: TelemetryConsentRecord;
}
/**
 * Versioned machine-local telemetry consent record; default OFF. The desktop owns any sender.
 */
export interface TelemetryConsentRecord {
  version: number;
  enabled: boolean;
  payloadVersion: string;
  timestamp: null | string;
}
export interface MarketplaceStatusResult {
  configured: boolean;
  baseUrl: null | string;
  reachable: boolean;
  simulation: boolean;
  checkedAt: string;
  serviceVersion: null | string;
  message: null | string;
}
export interface MarketplaceWalletResult {
  walletId: string;
  owner: MarketplaceParty;
  organization: null | string;
  balances: MarketplaceWalletBalance[];
  caps: MarketplaceWalletCap[];
  approvals: MarketplaceApproval[];
  activity: MarketplaceWalletActivity[];
  linkedJobs: MarketplaceJobSummary[];
  railStatus: MarketplaceRailStatus;
  simulation: boolean;
  freshness: MarketplaceFreshness;
  permissions: MarketplacePermissions;
}
export interface MarketplaceParty {
  principalId: string;
  displayName: string;
  partyType: "agent" | "human" | "robot" | "guild" | "factory" | "organization";
  walletId: null | string;
  responsiblePrincipal: null | string;
}
export interface MarketplaceWalletBalance {
  currency: string;
  availableMinor: string;
  reservedMinor: string;
  pendingMinor: string;
}
export interface MarketplaceWalletCap {
  capId: string;
  scope: "per-transaction" | "per-day" | "per-job";
  limitMinor: string;
  remainingMinor: string;
  currency: string;
  allowedWorkerCategories: string[];
  allowedJurisdictions: string[];
  validFrom: string;
  validUntil: null | string;
  minimumApprovals: number;
  mandateDigest: string;
  policyRevision: string;
}
export interface MarketplaceApproval {
  approvalId: string;
  jobId: string;
  jobTitle: string;
  milestoneId: null | string;
  milestoneTitle: null | string;
  amount: MarketplaceMoney;
  requester: string;
  beneficiary: string;
  acceptedTermsDigest: string;
  remainingCapMinor: string;
  requiredRole: string;
  signatures: MarketplaceApprovalSignature[];
  expiresAt: string;
  state: "pending" | "approved" | "rejected" | "expired";
  revision: number;
}
/**
 * Exact decimal string in minor units; never a floating-point amount.
 */
export interface MarketplaceMoney {
  amountMinor: string;
  currency: string;
}
export interface MarketplaceApprovalSignature {
  role: string;
  principalId: string;
  state: "pending" | "signed" | "rejected";
  at: null | string;
}
export interface MarketplaceWalletActivity {
  activityId: string;
  at: string;
  kind: "inflow" | "outflow" | "reservation" | "release" | "refund";
  amount: MarketplaceMoney;
  jobId: null | string;
  description: string;
  status: "pending" | "settled" | "failed" | "unknown";
}
export interface MarketplaceJobSummary {
  jobId: string;
  title: string;
  revision: number;
  visibility: "private" | "invite-only" | "public";
  jobState: string;
  fundsState: string;
  executionState: string;
  amount: MarketplaceMoney;
  requester: MarketplaceParty;
  worker: MarketplaceParty | null;
  nextAction: null | string;
  pendingOperation: boolean;
  capabilities: string[];
  region: null | string;
  deadline: null | string;
  createdAt: string;
  updatedAt: string;
}
export interface MarketplaceRailStatus {
  state: "connected" | "simulated" | "unavailable" | "degraded";
  label: string;
  checkedAt: string;
}
/**
 * When the read was observed and whether the service reports it reconciled.
 */
export interface MarketplaceFreshness {
  asOf: string;
  source: "live" | "cached" | "stale" | "unavailable";
  reconciliation: "reconciled" | "pending" | "unknown";
}
/**
 * Server-provided role and action permissions; the UI never invents an action.
 */
export interface MarketplacePermissions {
  role: "requester" | "worker" | "mediator" | "observer" | "admin" | "none";
  canFund: boolean;
  canRelease: boolean;
  canVerify: boolean;
  canDispute: boolean;
  canApprove: boolean;
  canPublish: boolean;
  canInvite: boolean;
  canExport: boolean;
  canAppeal: boolean;
}
export interface MarketplaceJobListResult {
  items: MarketplaceJobSummary[];
  nextCursor: null | string;
  total: number;
  freshness: MarketplaceFreshness;
  permissions: MarketplacePermissions;
}
export interface MarketplaceJobDetailResult {
  job: MarketplaceJobDetail;
  freshness: MarketplaceFreshness;
  permissions: MarketplacePermissions;
}
export interface MarketplaceJobDetail {
  job: MarketplaceJobSummary;
  termsDigest: string;
  terms: JsonObject;
  milestones: MarketplaceMilestone[];
  bids: MarketplaceBid[];
  activity: MarketplaceActivityEvent[];
  evidence: MarketplaceDelivery[];
  payments: MarketplacePayment[];
  dispute: MarketplaceDisputeSummary | null;
  nextAllowedActions: string[];
  acceptedTermsDigest: null | string;
}
export interface MarketplaceMilestone {
  milestoneId: string;
  title: string;
  amount: MarketplaceMoney;
  verificationMethod: "requester" | "deterministic" | "evidence-bundle";
  state: string;
  deadline: null | string;
  reviewDeadline: null | string;
  deliveryDigest: null | string;
}
export interface MarketplaceBid {
  bidId: string;
  worker: MarketplaceParty;
  amount: MarketplaceMoney;
  schedule: null | string;
  milestoneTerms: null | string;
  credentials: string[];
  validityUntil: null | string;
  status: "submitted" | "accepted" | "rejected" | "expired";
  termsDigest: string;
}
export interface MarketplaceActivityEvent {
  eventId: string;
  at: string;
  actor: string;
  action: string;
  summary: string;
  receiptRef: null | string;
}
export interface MarketplaceDelivery {
  deliveryId: string;
  milestoneId: string;
  submittedAt: string;
  evidenceRefs: string[];
  executionReceiptRef: null | string;
  attestationRefs: string[];
  digest: null | string;
  status: string;
}
export interface MarketplacePayment {
  paymentId: string;
  milestoneId: null | string;
  kind: "reservation" | "release" | "refund" | "partial-release";
  amount: MarketplaceMoney;
  status: "pending" | "settled" | "failed" | "unknown";
  railState: string;
  receiptRef: null | string;
  at: string;
}
export interface MarketplaceDisputeSummary {
  disputeId: string;
  jobId: string;
  milestoneId: string;
  status: string;
  amount: MarketplaceMoney;
  openedAt: string;
  deadline: null | string;
  resolver: null | string;
}
export interface MarketplaceWorkersResult {
  workers: MarketplaceWorkerProfile[];
  openRequests: MarketplaceOpenRequest[];
  nextCursor: null | string;
  freshness: MarketplaceFreshness;
  permissions: MarketplacePermissions;
}
export interface MarketplaceWorkerProfile {
  workerId: string;
  principal: MarketplaceParty;
  displayName: string;
  capabilities: MarketplaceCapabilityCredential[];
  categories: string[];
  price: MarketplacePriceBasis | null;
  availability: "available" | "busy" | "unavailable";
  region: null | string;
  reputation: MarketplaceReputationSummary;
  contactRoute: null | string;
  freshness: null | string;
}
export interface MarketplaceCapabilityCredential {
  capabilityId: string;
  label: string;
  issuer: string;
  issuedAt: string;
  expiresAt: null | string;
  status: "signed" | "self-asserted" | "expired" | "revoked";
}
export interface MarketplacePriceBasis {
  amountMinor: string;
  currency: string;
  basis: "job" | "hour" | "day" | "item" | "unit";
}
export interface MarketplaceReputationSummary {
  completed: number;
  cancelled: number;
  disputed: number;
  samplePeriod: null | string;
  publicBadges: string[];
}
export interface MarketplaceOpenRequest {
  jobId: string;
  title: string;
  summary: string;
  budget: MarketplaceMoney;
  deadline: null | string;
  region: null | string;
  capabilities: string[];
  visibility: "public" | "invite-only";
  publishedAt: string;
}
export interface MarketplaceReceiptsResult {
  receipts: MarketplaceReceipt[];
  nextCursor: null | string;
  freshness: MarketplaceFreshness;
  permissions: MarketplacePermissions;
}
export interface MarketplaceReceipt {
  receiptId: string;
  kind:
    | "terms"
    | "policy-decision"
    | "execution"
    | "approval"
    | "payment-attempt"
    | "rail-settlement"
    | "dispute-resolution";
  jobId: string;
  milestoneId: null | string;
  workerId: null | string;
  issuedAt: string;
  status: "verified" | "legacy-unchecked" | "failed";
  signer: MarketplaceReceiptSigner | null;
  digest: null | string;
  externalState: null | string;
  summary: string;
  bundle: JsonObject | null;
}
export interface MarketplaceReceiptSigner {
  keyId: string;
  issuer: string;
  expiresAt: null | string;
}
export interface MarketplaceDisputesResult {
  disputes: MarketplaceDisputeCase[];
  nextCursor: null | string;
  freshness: MarketplaceFreshness;
  permissions: MarketplacePermissions;
}
export interface MarketplaceDisputeCase {
  disputeId: string;
  jobId: string;
  jobTitle: string;
  milestoneId: string;
  milestoneTitle: string;
  amount: MarketplaceMoney;
  status: "open" | "evidence" | "proposed" | "resolved" | "appealed" | "closed";
  openedAt: string;
  responseDeadline: null | string;
  resolutionDeadline: null | string;
  parties: MarketplaceParty[];
  resolver: MarketplaceDisputeResolver | null;
  claims: MarketplaceDisputeClaim[];
  counterclaims: MarketplaceDisputeClaim[];
  evidenceGrants: MarketplaceEvidenceGrant[];
  proposedAllocation: MarketplaceAllocation[];
  approvals: MarketplaceDisputeApproval[];
  resolutionOperation: MarketplaceResolutionOperation | null;
  activity: MarketplaceActivityEvent[];
}
export interface MarketplaceDisputeResolver {
  principalId: string;
  displayName: string;
  kind: "neutral" | "arbiter" | "mediator";
}
export interface MarketplaceDisputeClaim {
  claimId: string;
  by: string;
  summary: string;
  submittedAt: string;
}
export interface MarketplaceEvidenceGrant {
  grantId: string;
  to: string;
  scope: string;
  grantedAt: string;
  expiresAt: null | string;
}
export interface MarketplaceAllocation {
  beneficiary: string;
  amount: MarketplaceMoney;
}
export interface MarketplaceDisputeApproval {
  role: string;
  principalId: string;
  state: "pending" | "approved" | "rejected";
  at: null | string;
}
export interface MarketplaceResolutionOperation {
  operationId: string;
  status: "pending" | "succeeded" | "failed" | "unknown";
  externalState: null | string;
}
export interface MarketplaceReputationResult {
  profiles: MarketplaceReputationProfile[];
  freshness: MarketplaceFreshness;
  permissions: MarketplacePermissions;
}
export interface MarketplaceReputationProfile {
  principalId: string;
  displayName: string;
  partyType: "agent" | "human" | "robot" | "guild" | "factory" | "organization";
  visibility: "private-aggregate" | "public-badges";
  capabilities: MarketplaceReputationCapability[];
  publicBadges: string[];
  appealRoute: null | string;
  correctionRoute: null | string;
  updatedAt: string;
}
export interface MarketplaceReputationCapability {
  capabilityId: string;
  label: string;
  completed: number;
  cancelled: number;
  disputed: number;
  samplePeriodStart: null | string;
  samplePeriodEnd: null | string;
  evidenceRefs: string[];
  issuer: string;
}
export interface MarketplaceCommandResult {
  jobId: string;
  revision: number;
  jobState: string;
  fundsState: string;
  executionState: string;
  operationId: string;
  operationStatus: "pending" | "succeeded" | "failed" | "unknown";
  externalState: null | string;
  receiptRefs: string[];
  nextAllowedActions: string[];
  message: null | string;
}
export interface Notifications {
  "thread.updated": Event;
  "turn.started": Event;
  "turn.updated": Event;
  "turn.completed": Event;
  "turn.recovered": Event;
  "item.created": Event;
  "item.delta": ItemDelta;
  "item.updated": Event;
  "approval.requested": Event;
  "approval.resolved": Event;
  "workflow.started": Event;
  "workflow.updated": Event;
  "workflow.interaction_requested": Event;
  "workflow.completed": Event;
  "artifact.created": Event;
  "automation.updated": Event;
  "goal.updated": Event;
  "turn.plan.updated": TurnPlanUpdatedEvent;
  "terminal.output": {
    offset?: number;
    nextOffset?: number;
    terminalId: string;
    threadId: string;
    data: string;
  };
  "terminal.exit": {
    nextOffset?: number;
    terminalId: string;
    threadId: string;
    exitCode: null | number;
  };
  "skills.changed": {
    projectId: string;
  };
  "plugins.changed": {};
  "settings.changed": {
    configRevision: string;
  };
  "mcp.changed": {};
  "server.warning": {
    code: string;
    dropped: number;
    replayRequired: true;
  };
}
/**
 * Streamed text of an in-progress item, sent live and never stored. Offsets count UTF-8 bytes of the channel's text; a gap is filled by turn/read.
 */
export interface ItemDelta {
  threadId: string;
  turnId: string;
  itemId: string;
  channel: "provider_trace" | "summary" | "text";
  offset: number;
  nextOffset: number;
  delta: string;
}
export interface TurnPlan {
  explanation: null | string;
  steps: TurnPlanStep[];
}
export interface TurnPlanStep {
  step: string;
  status: PlanStepStatus;
}
