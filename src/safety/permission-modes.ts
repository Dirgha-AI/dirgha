/**
 * Permission modes for tool-call gating.
 *
 * Four postures decide whether an action is allowed silently, needs an
 * interactive prompt, or is refused outright:
 *
 *   default      - read-only actions run, everything else asks.
 *   auto-accept  - reads and in-workspace writes run; shell, network,
 *                  outside-workspace and destructive actions still ask.
 *   classifier   - rule-class based: reads and workspace writes run,
 *                  shell/network ask, destructive commands are refused.
 *   yolo         - every action runs, but only after a session-level
 *                  confirmation flag is set; the confirmation carries a
 *                  warning because destructive commands will not prompt.
 *
 * The plan posture (read-only) is also modelled so the same decision
 * table can explain the existing PLAN execution mode.
 *
 * Every decision can be mirrored into an audit sink. The sink is
 * injectable (tests pass an array collector; the CLI passes
 * `appendAudit`) so this module stays free of I/O.
 */

import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ApprovalBus } from "../kernel/types.js";
import type { Mode } from "../context/mode.js";

export type PermissionAction = "read" | "write" | "exec" | "delete" | "network" | "question";

export type PermissionRuleClass =
  | "read"
  | "workspace-write"
  | "outside-workspace"
  | "shell"
  | "network"
  | "destructive";

export type PermissionModeName =
  | "default"
  | "auto-accept"
  | "classifier"
  | "yolo"
  | "plan";

export type PermissionVerdict = "allow" | "ask" | "deny";

export interface PermissionRequest {
  /** Tool name as registered in the tool registry. */
  tool: string;
  action: PermissionAction;
  /** The concrete resource: path, command, URL, pattern, ... */
  target: string;
  /** Shell command when the action is exec. */
  command?: string;
  /** True when a path target resolves outside the workspace root. */
  outsideWorkspace?: boolean;
}

export interface PermissionDecisionRecord {
  mode: PermissionModeName;
  ruleClass: PermissionRuleClass;
  decision: PermissionVerdict;
  reason: string;
  /** Set when the mode needs the user's attention (YOLO confirmation). */
  warning?: string;
}

export interface PermissionAuditEntry {
  ts: string;
  kind: "permission_decision";
  mode: PermissionModeName;
  tool: string;
  action: PermissionAction;
  target: string;
  ruleClass: PermissionRuleClass;
  decision: PermissionVerdict;
  reason: string;
}

/** Injectable clock so audit timestamps are deterministic in tests. */
export interface PermissionClock {
  now(): number;
}

export const permissionSystemClock: PermissionClock = { now: () => Date.now() };

/** Tools whose primary effect is reading. */
const READ_TOOLS = new Set<string>([
  "fs_read",
  "fs_ls",
  "search_grep",
  "search_glob",
  "db_workspace_info",
  "document_symbols",
  "find_references",
  "go_to_definition",
  "graph_neighbors",
  "graph_traverse",
  "hover_documentation",
  "kb_search",
  "qmd_search",
  "task_list",
  "task_summary",
]);

/** Tools that mutate the workspace (or durable agent state). */
const WRITE_TOOLS = new Set<string>([
  "fs_write",
  "fs_edit",
  "transactional_write",
  "checkpoint",
  "cron",
  "task_create",
  "task_update",
  "task_delete",
]);

/** Tools that spawn a process or otherwise execute a command. */
const EXEC_TOOLS = new Set<string>(["shell", "git", "host_exec", "rtk"]);

/** Tools that reach the network. */
const NETWORK_TOOLS = new Set<string>([
  "browser",
  "github",
  "webfetch",
  "websearch",
  "list_mcp_resources",
  "read_mcp_resource",
  "agent_server",
  "gpu_compute",
  "image_generate",
  "video_generate",
  "audio_generate",
  "multimodal",
  "speech_to_text",
]);

/**
 * Commands that can destroy data or rewrite history. Matched against the
 * command text only - the list is deliberately narrow and documented so a
 * false positive costs one prompt, never a silent destructive run.
 */
export const DESTRUCTIVE_COMMAND_PATTERNS: ReadonlyArray<{ id: string; pattern: RegExp }> = [
  { id: "rm-recursive-force", pattern: /\brm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\s+)+/ },
  { id: "git-force-push", pattern: /\bgit\s+push\b[^\n]*(?:--force\b|\s-f\b)/ },
  { id: "git-hard-reset", pattern: /\bgit\s+reset\s+--hard\b/ },
  { id: "git-clean-force", pattern: /\bgit\s+clean\b[^\n]*\s-[a-zA-Z]*f/ },
  { id: "mkfs", pattern: /\bmkfs(?:\.\w+)?\b/ },
  { id: "dd-write", pattern: /\bdd\b[^\n]*\bof=\/dev\// },
  { id: "device-redirect", pattern: />\s*\/dev\/(?:sd|nvme|hd)/ },
  { id: "power-control", pattern: /\b(?:shutdown|reboot|halt|poweroff)\b/ },
  { id: "fork-bomb", pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/ },
  { id: "pipe-to-shell", pattern: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:ba|z|k|da)?sh\b/ },
  { id: "chmod-world-writable-root", pattern: /\bchmod\s+(?:-R\s+)?777\s+\// },
  { id: "sudo-rm", pattern: /\bsudo\s+rm\b/ },
];

/** The id of the first destructive pattern that matches, or null. */
export function destructiveCommandId(command: string): string | null {
  for (const { id, pattern } of DESTRUCTIVE_COMMAND_PATTERNS) {
    if (pattern.test(command)) return id;
  }
  return null;
}

export function actionForTool(tool: string): PermissionAction {
  if (tool === "ask_user") return "question";
  if (READ_TOOLS.has(tool)) return "read";
  if (WRITE_TOOLS.has(tool)) return "write";
  if (EXEC_TOOLS.has(tool)) return "exec";
  if (NETWORK_TOOLS.has(tool)) return "network";
  // Unknown tools fail closed toward the prompt: treat them as exec.
  return "exec";
}

function firstString(input: unknown, keys: readonly string[]): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const obj = input as Record<string, unknown>;
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

function isOutsideWorkspace(cwd: string | undefined, target: string): boolean {
  if (!cwd || !target) return false;
  // URLs and free-form queries are not paths.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) return false;
  const abs = isAbsolute(target) ? resolve(target) : resolve(cwd, target);
  const root = resolve(cwd);
  const rel = relative(root, abs);
  return rel !== "" && (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel));
}

/**
 * Project a kernel tool call into a permission request. Used by the
 * approval-bus wrapper, which only receives `(toolName, input)`.
 */
export function requestFromToolInput(
  tool: string,
  input: unknown,
  cwd?: string,
): PermissionRequest {
  const action = actionForTool(tool);
  const target =
    firstString(input, ["command", "path", "file_path", "url", "query", "pattern", "prompt", "id"]) ??
    "";
  const command = firstString(input, ["command", "cmd"]);
  return {
    tool,
    action,
    target,
    ...(command !== undefined ? { command } : {}),
    ...(action === "write" || action === "read"
      ? { outsideWorkspace: isOutsideWorkspace(cwd, target) }
      : {}),
  };
}

/**
 * Project the kernel approval request into a permission request. The
 * kernel only carries `{tool, summary}`, so the target is the summary
 * text after the tool name and the command is recovered for exec tools.
 */
export function requestFromApproval(req: { tool: string; summary: string }): PermissionRequest {
  const prefix = `${req.tool}: `;
  const target = req.summary.startsWith(prefix)
    ? req.summary.slice(prefix.length)
    : req.summary;
  const action = actionForTool(req.tool);
  return {
    tool: req.tool,
    action,
    target,
    ...(action === "exec" ? { command: target } : {}),
  };
}

/** Classify a request into the rule class that governs it. */
export function classifyPermission(req: PermissionRequest): PermissionRuleClass {
  if (req.action === "delete") return "destructive";
  if (req.action === "exec") {
    return destructiveCommandId(req.command ?? req.target) ? "destructive" : "shell";
  }
  if (req.action === "network") return "network";
  if (req.action === "write") {
    return req.outsideWorkspace ? "outside-workspace" : "workspace-write";
  }
  return req.outsideWorkspace ? "outside-workspace" : "read";
}

/** Map an execution mode to the permission posture it implies. */
export function permissionModeFor(
  mode: Mode | PermissionModeName,
  override?: PermissionModeName,
): PermissionModeName {
  if (mode === "plan") return "plan";
  if (mode === "yolo") return "yolo";
  if (
    mode === "default" ||
    mode === "auto-accept" ||
    mode === "classifier"
  ) {
    return mode;
  }
  return override ?? "default";
}

export const YOLO_WARNING =
  "YOLO mode: every tool call is auto-approved for this session. Destructive commands run without a prompt.";

export interface DecideOptions {
  /** Session-level YOLO opt-in. Without it, YOLO prompts instead of allowing. */
  yoloConfirmed?: boolean;
}

/**
 * Decide one request under one posture. Pure: the only inputs are the
 * mode, the request and the YOLO session flag.
 */
export function decidePermission(
  mode: PermissionModeName,
  req: PermissionRequest,
  opts: DecideOptions = {},
): PermissionDecisionRecord {
  const ruleClass = classifyPermission(req);
  const base = { mode, ruleClass };

  if (mode === "plan") {
    if (ruleClass === "read") {
      return { ...base, decision: "allow", reason: "plan:read-only-allowed" };
    }
    if (ruleClass === "outside-workspace" && req.action === "read") {
      return { ...base, decision: "allow", reason: "plan:read-outside-allowed" };
    }
    return {
      ...base,
      decision: "deny",
      reason: `plan:read-only-${ruleClass}-blocked`,
    };
  }

  if (mode === "yolo") {
    if (ruleClass === "read") {
      return { ...base, decision: "allow", reason: "yolo:read-allowed" };
    }
    if (opts.yoloConfirmed !== true) {
      return {
        ...base,
        decision: "ask",
        reason: "yolo:session-confirmation-required",
        warning: YOLO_WARNING,
      };
    }
    return {
      ...base,
      decision: "allow",
      reason: "yolo:auto-approved",
      warning: ruleClass === "destructive" ? YOLO_WARNING : undefined,
    };
  }

  if (mode === "auto-accept") {
    switch (ruleClass) {
      case "read":
        return { ...base, decision: "allow", reason: "auto-accept:read-allowed" };
      case "workspace-write":
        return { ...base, decision: "allow", reason: "auto-accept:workspace-write-allowed" };
      default:
        return { ...base, decision: "ask", reason: `auto-accept:${ruleClass}-needs-approval` };
    }
  }

  if (mode === "classifier") {
    switch (ruleClass) {
      case "read":
        return { ...base, decision: "allow", reason: "classifier:read-allowed" };
      case "workspace-write":
        return { ...base, decision: "allow", reason: "classifier:workspace-write-allowed" };
      case "outside-workspace":
        return req.action === "read"
          ? { ...base, decision: "allow", reason: "classifier:read-outside-allowed" }
          : { ...base, decision: "ask", reason: "classifier:write-outside-needs-approval" };
      case "destructive":
        return { ...base, decision: "deny", reason: "classifier:destructive-blocked" };
      default:
        return { ...base, decision: "ask", reason: `classifier:${ruleClass}-needs-approval` };
    }
  }

  // default
  if (ruleClass === "read") {
    return { ...base, decision: "allow", reason: "default:read-allowed" };
  }
  return { ...base, decision: "ask", reason: `default:${ruleClass}-needs-approval` };
}

export interface PermissionController {
  decide(req: PermissionRequest): PermissionDecisionRecord;
  getMode(): PermissionModeName;
  /** Called when the user explicitly selects a mode. Confirms YOLO + warns. */
  setMode(mode: Mode | PermissionModeName): string | undefined;
  confirmYolo(): string;
  isYoloConfirmed(): boolean;
  lastWarning(): string | undefined;
}

export interface PermissionControllerOptions {
  getMode: () => Mode | PermissionModeName;
  override?: PermissionModeName;
  audit?: (entry: PermissionAuditEntry) => void;
  clock?: PermissionClock;
  onWarning?: (message: string) => void;
  yoloConfirmed?: boolean;
}

/**
 * Stateful wrapper over {@link decidePermission}: tracks the YOLO session
 * flag, emits the warning once, and mirrors every decision to the audit
 * sink with a timestamp from the injectable clock.
 */
export function createPermissionController(
  opts: PermissionControllerOptions,
): PermissionController {
  const clock = opts.clock ?? permissionSystemClock;
  let yoloConfirmed = opts.yoloConfirmed === true;
  let warning: string | undefined;
  let lastWarning: string | undefined;

  const warnOnce = (message: string): void => {
    lastWarning = message;
    if (warning === message) return;
    warning = message;
    opts.onWarning?.(message);
  };

  const controller: PermissionController = {
    decide(req) {
      const mode = permissionModeFor(opts.getMode(), opts.override);
      const record = decidePermission(mode, req, { yoloConfirmed });
      if (record.warning) warnOnce(record.warning);
      opts.audit?.({
        ts: new Date(clock.now()).toISOString(),
        kind: "permission_decision",
        mode,
        tool: req.tool,
        action: req.action,
        target: req.target,
        ruleClass: record.ruleClass,
        decision: record.decision,
        reason: record.reason,
      });
      return record;
    },
    getMode() {
      return permissionModeFor(opts.getMode(), opts.override);
    },
    setMode(mode) {
      const next = permissionModeFor(mode, opts.override);
      if (next === "yolo") return controller.confirmYolo();
      return undefined;
    },
    confirmYolo() {
      yoloConfirmed = true;
      warnOnce(YOLO_WARNING);
      return YOLO_WARNING;
    },
    isYoloConfirmed() {
      return yoloConfirmed;
    },
    lastWarning() {
      return lastWarning;
    },
  };
  return controller;
}

export interface ModeAwareApprovalBus extends ApprovalBus {
  controller: PermissionController;
  setMode(mode: Mode | PermissionModeName): void;
}

export interface ModeAwareApprovalBusOptions extends PermissionControllerOptions {
  inner: ApprovalBus;
  cwd?: string;
}

/**
 * Wrap an approval bus so the permission posture decides before the
 * interactive prompt does:
 *   allow -> the kernel never prompts;
 *   deny  -> the kernel prompts and is refused without showing the UI;
 *   ask   -> the request is delegated to the wrapped bus.
 */
export function createModeAwareApprovalBus(
  opts: ModeAwareApprovalBusOptions,
): ModeAwareApprovalBus {
  const controller = createPermissionController(opts);
  return {
    controller,
    requiresApproval(toolName, input) {
      const record = controller.decide(requestFromToolInput(toolName, input, opts.cwd));
      return record.decision !== "allow";
    },
    canPrompt() {
      return opts.inner.canPrompt?.() ?? true;
    },
    async request(req) {
      const record = controller.decide(requestFromApproval(req));
      if (record.decision === "allow") return "approve";
      if (record.decision === "deny") return "deny";
      return opts.inner.request(req);
    },
    setMode(mode) {
      controller.setMode(mode);
    },
  };
}
