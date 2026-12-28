/**
 * Default tool allowlist for the Guard engines (TypeScript Guard and the
 * WASM gate bridge).
 *
 * Fail-closed completeness: an action-keyed builtin rule must not let an
 * unknown tool ride a read permit. A tool name outside the allowlist is
 * denied with the frozen synthetic rule id `guard.unknown_tool` instead of
 * being allowed or escalated. Callers with a different tool vocabulary pass
 * their own list through `createGuard({ allowedTools })` or
 * `buildWasmGateGuardDecision({ allowedTools })`.
 *
 * Licensed under the Apache License, Version 2.0.
 */

/** Frozen synthetic rule id for a tool outside the allowlist. */
export const GUARD_UNKNOWN_TOOL_RULE = "guard.unknown_tool" as const;

/**
 * Tools the shipped Guard rules and adapters know how to gate. Read tools,
 * mutating/exec/network/spend tools and the in-repo adapter tools are named
 * explicitly; anything else is default-deny.
 */
export const DEFAULT_GUARD_TOOL_ALLOWLIST: readonly string[] = [
  // File tools (Guard corpus + Dirgha runtime).
  "fs_read",
  "fs_write",
  "fs_edit",
  "fs_delete",
  "read_file",
  "write_file",
  "edit_file",
  "read",
  "write",
  "list_dir",
  "ls",
  "stat",
  "search",
  "grep",
  "glob",
  "find",
  "append_file",
  "mkdir",
  "create_file",
  // Shell, browser, network and spend tools.
  "shell",
  "browser",
  "web_fetch",
  "browser_click",
  "pay",
  "gpu_compute",
  // In-repo module adapters.
  "savvy_act",
  "savvy_replay",
  "savvy_observe",
  "savvy_decide",
  "savvy_plan",
  "savvy_stop",
  "sancho_safety",
  "mail_send",
  "appsec_probe",
  // MCP tools in the Guard corpus.
  "mcp__files__read",
  "mcp__http__fetch",
  "mcp__pay__charge",
  "mcp__shell__exec",
];

/** True when `tool` (trimmed) is in the allowlist. Blank names never match. */
export function isAllowedGuardTool(
  tool: unknown,
  allowlist: readonly string[] = DEFAULT_GUARD_TOOL_ALLOWLIST,
): boolean {
  if (typeof tool !== "string") return false;
  const name = tool.trim();
  if (name.length === 0) return false;
  return allowlist.includes(name);
}
