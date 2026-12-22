/**
 * Conservative tool-name classification shared by runtime permission intent
 * extraction and read-only mode enforcement.
 *
 * Built-in tools are classified explicitly by the runtime permission engine.
 * External tools (MCP-bridged tools and plugins) have no trusted metadata at
 * the executor seam: the MCP server advertises only `name`, `description`
 * and `inputSchema` (no `readOnlyHint`), so classification is derived from
 * the tool name alone.
 *
 * A name is read-only only when it contains a recognised read verb and no
 * write / delete / exec / network / credential token. Mutating tokens win
 * over read tokens (`read_and_delete` is not read), and an unrecognised name
 * stays `exec` — the conservative default that keeps unknown MCP tools behind
 * approval and read-only mode denials.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { PermissionCheck } from "../tools/permission.js";

export type ClassifiedToolAction = PermissionCheck["action"];

function tokenizeToolName(text: string): string[] {
  const expanded = text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
  return expanded
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

const CREDENTIAL_TOKENS = new Set([
  "credential",
  "credentials",
  "secret",
  "secrets",
  "password",
  "passwd",
  "apikey",
  "api_key",
  "token",
  "tokens",
  "private_key",
  "privkey",
  "keychain",
  "keystore",
  "ssh_key",
  "dotenv",
]);

const DELETE_TOKENS = new Set([
  "delete",
  "remove",
  "destroy",
  "purge",
  "drop",
  "truncate",
  "wipe",
  "unlink",
  "rmdir",
  "rm",
  "erase",
]);

const EXEC_TOKENS = new Set([
  "shell",
  "exec",
  "execute",
  "command",
  "cmd",
  "run",
  "spawn",
  "subprocess",
  "bash",
  "sh",
  "zsh",
  "powershell",
  "eval",
  "sudo",
  "kill",
  "shutdown",
  "reboot",
  "deploy",
  "rollback",
  "chmod",
  "chown",
]);

const NETWORK_TOKENS = new Set([
  "http",
  "https",
  "fetch",
  "request",
  "url",
  "uri",
  "download",
  "webhook",
  "email",
  "send",
  "post",
  "publish",
  "tweet",
  "slack",
  "web",
  "browse",
  "scrape",
  "curl",
  "graphql",
  "remote",
  "api",
]);

const WRITE_TOKENS = new Set([
  "write",
  "edit",
  "create",
  "update",
  "patch",
  "insert",
  "append",
  "move",
  "copy",
  "rename",
  "mkdir",
  "save",
  "put",
  "set",
  "modify",
  "commit",
  "merge",
  "apply",
  "upload",
  "replace",
  "add",
  "upsert",
  "touch",
]);

const READ_TOKENS = new Set([
  "read",
  "list",
  "ls",
  "get",
  "find",
  "search",
  "stat",
  "inspect",
  "describe",
  "view",
  "show",
  "cat",
  "grep",
  "query",
  "lookup",
  "info",
  "status",
  "head",
  "tail",
  "diff",
  "count",
  "exists",
  "analyze",
  "analyse",
  "check",
  "tree",
  "glob",
  "open",
  "remember",
  "recall",
]);

/**
 * Classify a tool name into a permission action. The order is the policy:
 * credential access, deletion, execution, network egress and writes are all
 * evaluated before a read verb, and an unrecognised name falls back to
 * `exec` (the same conservative fallback `extractToolIntent` uses).
 */
export function classifyToolNameAction(name: string): ClassifiedToolAction {
  const tokens = tokenizeToolName(name);
  if (tokens.length === 0) return "exec";
  if (tokens.some((token) => CREDENTIAL_TOKENS.has(token))) return "exec";
  if (tokens.some((token) => DELETE_TOKENS.has(token))) return "delete";
  if (tokens.some((token) => EXEC_TOKENS.has(token))) return "exec";
  if (tokens.some((token) => NETWORK_TOKENS.has(token))) return "network";
  if (tokens.some((token) => WRITE_TOKENS.has(token))) return "write";
  if (tokens.some((token) => READ_TOKENS.has(token))) return "read";
  return "exec";
}
