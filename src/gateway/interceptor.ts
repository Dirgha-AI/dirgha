/**
 * Tool call and prompt interception engine for Dirgha Agent Gateway.
 * Evaluates every tool invocation against the Lokahi WebAssembly gate
 * and declarative policy engine before execution.
 */

import {
  createPolicyEngine,
  evaluateLokahiGateSync,
  type PolicyEngine,
} from "../safety/policy.js";
import { extractToolIntent } from "../safety/lokahi-runtime.js";
import type { PermissionCheck, PermissionDecision } from "../tools/permission.js";
import { canonicalWorkspace } from "./audit/audit-storage.js";

export type { S2LedgerEntry, AuditKeyPair } from "./audit/audit-storage.js";
export { getOrCreateAuditKeyPair } from "./audit/audit-keypair.js";
import { logActivity, logActivityAsync, verifyGatewayAuditLedger } from "./audit/audit-ledger.js";
export { logActivity, logActivityAsync, verifyGatewayAuditLedger };

export interface ToolInterceptionResult {
  allowed: boolean;
  requiresApproval: boolean;
  reason: string;
  action: PermissionCheck["action"];
  target: string;
}

const policyEngines = new Map<string, PolicyEngine>();

export function getOrCreatePolicyEngine(cwd: string = process.cwd()): PolicyEngine {
  const workspace = canonicalWorkspace(cwd);
  let engine = policyEngines.get(workspace);
  if (!engine) {
    engine = createPolicyEngine({ cwd: workspace });
    policyEngines.set(workspace, engine);
  }
  return engine;
}

function selectStringArgument(
  toolName: string,
  args: Record<string, unknown>,
  keys: string[],
): string {
  const supplied = keys.filter((key) => args[key] !== undefined);
  if (supplied.length > 1 && new Set(supplied.map((key) => args[key])).size > 1) {
    throw new Error(`Conflicting ${supplied.join("/")} arguments for tool '${toolName}'`);
  }
  if (supplied.length === 0) return "";
  const value = args[supplied[0]];
  if (typeof value !== "string") {
    throw new Error(`Tool '${toolName}' argument '${supplied[0]}' must be a string`);
  }
  return value;
}

/**
 * Classifies a tool call name and arguments into a canonical PermissionCheck
 */
export function classifyToolCall(
  toolName: string,
  args: Record<string, unknown> = {}
): { action: PermissionCheck["action"]; target: string } {
  const norm = toolName.toLowerCase();

  // 1. Shell and execution tools (shell, terminal, etc.)
  if (
    norm === "bash" ||
    norm === "execute_command" ||
    norm === "run_command" ||
    norm === "sh" ||
    norm === "shell" ||
    norm === "exec"
  ) {
    const cmd = selectStringArgument(toolName, args, ["command", "cmd", "input"]);
    const isDelete = /(?:^|\s)(?:rm\s+-rf?|del\s+\/f|rmdir\s+\/s)/i.test(cmd);
    return {
      action: isDelete ? "delete" : "exec",
      target: cmd,
    };
  }

  // 2. File write, edit, replace tools
  if (
    norm === "str_replace_editor" ||
    norm === "write_file" ||
    norm === "edit_file" ||
    norm === "create_file" ||
    norm === "save_file" ||
    norm === "fs_write" ||
    norm === "fs_edit"
  ) {
    const targetPath = selectStringArgument(toolName, args, ["path", "file", "filename", "target_file"]);
    return {
      action: "write",
      target: targetPath,
    };
  }

  // 3. File view, read, search tools
  if (
    norm === "read_file" ||
    norm === "view" ||
    norm === "cat" ||
    norm === "get_file_contents" ||
    norm === "open_file" ||
    norm === "fs_read" ||
    norm === "fs_ls" ||
    norm === "ls" ||
    norm === "list_directory" ||
    norm === "list_files" ||
    norm === "search_grep" ||
    norm === "grep" ||
    norm === "search_glob" ||
    norm === "glob"
  ) {
    const pathArgument = selectStringArgument(toolName, args, ["path", "file", "filename"]);
    const isSearch = ["search_grep", "grep", "search_glob", "glob"].includes(norm);
    const targetPath = pathArgument || (isSearch ? selectStringArgument(toolName, args, ["query", "pattern"]) : "");
    return {
      action: "read",
      target: targetPath,
    };
  }

  // 4. File delete tools
  if (norm === "delete_file" || norm === "remove_file" || norm === "unlink" || norm === "fs_delete") {
    const targetPath = selectStringArgument(toolName, args, ["path", "file"]);
    return {
      action: "delete",
      target: targetPath,
    };
  }

  // 5. Network tools (curl, fetch, http_request)
  if (norm === "http_request" || norm === "fetch" || norm === "curl" || norm === "browse") {
    const url = selectStringArgument(toolName, args, ["url", "uri", "endpoint"]);
    return {
      action: "network",
      target: url,
    };
  }

  // Catch-all: Unmapped / unknown tools are classified as unknown action for fail-closed policy denial
  return {
    action: "unknown" as unknown as PermissionCheck["action"],
    target: JSON.stringify(args),
  };
}

const UNKNOWN_ACTION = "unknown" as unknown as PermissionCheck["action"];

/**
 * Evaluates an intercepted tool call through Lokahi Gate & Policy Engine
 */
export function evaluateInterceptedToolCall(
  toolName: string,
  args: Record<string, unknown> = {},
  cwd: string = process.cwd()
): ToolInterceptionResult {
  const workspace = canonicalWorkspace(cwd);
  // classifyToolCall keeps the gateway's argument validation and fail-closed
  // unknown-tool action; the evaluated action, target and S2 criticality come
  // from the shared intent extraction.
  const classified = classifyToolCall(toolName, args);
  const intent = extractToolIntent(
    { id: "gateway-interceptor", name: toolName, input: args },
    workspace,
  );
  const isS2Critical = intent.isS2Critical;
  const check: PermissionCheck =
    classified.action === UNKNOWN_ACTION
      ? {
          tool: toolName,
          action: classified.action,
          target: classified.target,
          critical: isS2Critical,
        }
      : { ...intent.check, critical: isS2Critical };
  const { action, target } = check;

  // 1. Direct WebAssembly Gate check
  const gate = evaluateLokahiGateSync(target, isS2Critical);
  if (!gate.allowed) {
    logActivity({
      tool: toolName,
      action,
      target,
      verdict: "REFUSE",
      reason: `Blocked by WebAssembly safety gate (${gate.reason})`,
    }, workspace);
    return {
      allowed: false,
      requiresApproval: false,
      reason: `[Lokahi GATE REFUSAL]: WebAssembly capability boundary violation. Reason: ${gate.reason}`,
      action,
      target,
    };
  }

  // 2. Declarative Policy Engine check
  const engine = getOrCreatePolicyEngine(workspace);
  const decision: PermissionDecision = engine.evaluate(check);

  const verdict = !decision.allowed
    ? "REFUSE"
    : decision.requiresApproval
    ? "ESCALATE"
    : "ALLOW";

  logActivity({
    tool: toolName,
    action,
    target,
    verdict,
    reason: decision.reason,
  }, workspace);

  return {
    allowed: decision.allowed,
    requiresApproval: decision.requiresApproval,
    reason: decision.reason,
    action,
    target,
  };
}
