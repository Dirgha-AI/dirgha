/**
 * Mode-based tool gating.
 *
 * The mode preamble in the system prompt tells the model "don't write
 * in plan mode" — but a model that ignores instructions can still fire
 * a destructive tool. Real enforcement happens at two layers:
 *   1. the kernel hook layer: `enforceMode(mode)` returns an AgentHooks
 *      fragment whose `beforeToolCall` blocks every mutating call in
 *      plan/verify/ask;
 *   2. the permission/executor path, which consults the shared
 *      `isMutatingToolCall` helper so direct executor calls (SDK, daemon,
 *      subcommands) cannot bypass plan mode.
 *
 * Compose hooks with user-defined hooks via `composeHooks(...)`.
 */

import type { AgentHooks, ToolCall } from "../kernel/types.js";
import { classifyToolNameAction } from "../safety/tool-classification.js";
import type { Mode } from "./mode.js";

/**
 * Tools that mutate the filesystem, run shells, or otherwise produce
 * side effects beyond reading. Names match `tools/index.ts` exactly.
 *
 * `checkpoint` is mutating (save / restore / delete) but harmless to
 * the project tree (only writes inside ~/.dirgha) — we still block it
 * in plan/verify so the user gets a clean read-only run.
 */
export const MUTATING_TOOLS = new Set<string>([
  "fs_write",
  "fs_edit",
  "transactional_write",
  "shell",
  "git",
  "checkpoint",
  "cron",
  "host_exec",
  "task_create",
  "task_update",
  "task_delete",
  "image_generate",
  "video_generate",
  "audio_generate",
]);

/** Backwards-compatible alias for the shared mutating set. */
export const WRITE_TOOLS = MUTATING_TOOLS;

/**
 * Built-in tools that are known to have no side effects. Kept explicit so
 * adding name-based fallback classification for external tools cannot change
 * the plan/verify/ask behaviour of existing built-ins.
 */
const NON_MUTATING_TOOLS = new Set<string>([
  "fs_read",
  "fs_ls",
  "search_grep",
  "search_glob",
  "kb_search",
  "qmd_search",
  "qmd",
  "db_workspace_info",
  "document_symbols",
  "find_references",
  "go_to_definition",
  "hover_documentation",
  "graph_neighbors",
  "graph_traverse",
  "task_list",
  "task_summary",
  "code_actions",
  "lsp_diagnostics",
  "lsp_definition",
  "lsp_references",
  "lsp_hover",
  "lsp_symbols",
  "read_file",
  "diff",
  "agent_server",
  "rtk",
  "multimodal",
  "speech_to_text",
  "savvy_observe",
  "savvy_decide",
  "savvy_plan",
  "savvy_stop",
]);

const READ_ONLY_BROWSER_ACTIONS = new Set(["content", "close"]);
const READ_ONLY_GITHUB_ACTIONS = new Set([
  "pr_list",
  "pr_view",
  "issue_list",
  "repo_view",
]);
const READ_ONLY_GPU_ACTIONS = new Set([
  "list",
  "providers",
  "estimate",
  "status",
  "budget",
]);

export function isMutatingToolCall(call: Pick<ToolCall, "name" | "input">): boolean {
  if (MUTATING_TOOLS.has(call.name)) return true;
  const input = (call.input ?? {}) as { action?: unknown };
  const action = typeof input.action === "string" ? input.action : undefined;
  if (call.name === "browser") {
    return !action || !READ_ONLY_BROWSER_ACTIONS.has(action);
  }
  if (call.name === "github") {
    // Unknown/missing actions are treated as mutating (fail closed).
    return !action || !READ_ONLY_GITHUB_ACTIONS.has(action);
  }
  if (call.name === "gpu_compute") {
    return !action || !READ_ONLY_GPU_ACTIONS.has(action);
  }
  if (NON_MUTATING_TOOLS.has(call.name)) return false;
  // External tools (MCP-bridged tools, plugins): the bridge exposes no
  // readOnlyHint, so classify from the name. Unknown names classify as
  // `exec` and are therefore blocked in plan/verify/ask (fail closed).
  return classifyToolNameAction(call.name) !== "read";
}

export function enforceMode(mode: Mode): AgentHooks | undefined {
  if (mode === "act" || mode === "yolo") return undefined;
  return {
    beforeToolCall: async (call: ToolCall) => {
      if (call.name === "browser") {
        const action = (call.input as { action?: string })?.action;
        if (!isMutatingToolCall(call)) return undefined;
        return {
          block: true,
          reason: `Mode is ${mode.toUpperCase()} — browser '${action ?? "(no action)"}' is blocked. content and close are allowed (read-only).`,
        };
      }
      if (call.name === "github") {
        const action = (call.input as { action?: string })?.action;
        if (!isMutatingToolCall(call)) return undefined;
        return {
          block: true,
          reason: `Mode is ${mode.toUpperCase()} — github '${action ?? "(no action)"}' is blocked. Read-only actions are allowed.`,
        };
      }
      if (call.name === "gpu_compute") {
        const action = (call.input as { action?: string })?.action;
        if (!isMutatingToolCall(call)) return undefined;
        return {
          block: true,
          reason: `Mode is ${mode.toUpperCase()} — gpu_compute '${action ?? "(no action)"}' is blocked. Read-only actions are allowed.`,
        };
      }
      if (isMutatingToolCall(call)) {
        return {
          block: true,
          reason: `Mode is ${mode.toUpperCase()} — '${call.name}' is a write tool and is blocked. Switch to ACT mode to execute (slash: /mode act).`,
        };
      }
      return undefined;
    },
  };
}

/**
 * Sequence-compose two AgentHooks objects. Each lifecycle event runs
 * `a` first, then `b`. If `a.beforeTurn` returns 'abort' or
 * `a.beforeToolCall` blocks, `b` is skipped for that event. After-
 * hooks always run both. Either side may be undefined.
 */
export function composeHooks(
  a: AgentHooks | undefined,
  b: AgentHooks | undefined,
): AgentHooks | undefined {
  if (!a) return b;
  if (!b) return a;
  const out: AgentHooks = {};
  if (a.beforeTurn || b.beforeTurn) {
    out.beforeTurn = async (turnIndex, messages) => {
      if (a.beforeTurn) {
        const r = await a.beforeTurn(turnIndex, messages);
        if (r === "abort") return "abort";
      }
      if (b.beforeTurn) return b.beforeTurn(turnIndex, messages);
      return "continue";
    };
  }
  if (a.afterTurn || b.afterTurn) {
    out.afterTurn = async (turnIndex, usage) => {
      if (a.afterTurn) await a.afterTurn(turnIndex, usage);
      if (b.afterTurn) await b.afterTurn(turnIndex, usage);
    };
  }
  if (a.beforeToolCall || b.beforeToolCall) {
    out.beforeToolCall = async (call) => {
      let current = call;
      if (a.beforeToolCall) {
        const r = await a.beforeToolCall(current);
        if (r && "block" in r && r.block === true) return r;
        // Propagate input replacement so b sees the updated input.
        if (r?.replaceInput !== undefined)
          current = { ...current, input: r.replaceInput };
      }
      if (b.beforeToolCall) return b.beforeToolCall(current);
      return undefined;
    };
  }
  if (a.afterToolCall || b.afterToolCall) {
    out.afterToolCall = async (call, result) => {
      let current = result;
      if (a.afterToolCall) current = await a.afterToolCall(call, current);
      if (b.afterToolCall) current = await b.afterToolCall(call, current);
      return current;
    };
  }
  return out;
}
