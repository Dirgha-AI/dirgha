/**
 * Risk classification for MCP tools, and the Lokahi verdict each class earns.
 *
 * Every peer that ships an MCP client treats every tool the same way: the user
 * adds a server, the model calls its tools. This module is the part that is
 * ours — a tool is classified from its name and its declared input schema, and
 * the class decides the verdict before anything is called.
 *
 * The default is the important line. A tool whose class cannot be determined is
 * ESCALATE, never ALLOW: an unrecognised tool is a tool we cannot reason about,
 * and the cost of one extra approval is small next to a silent destructive call.
 */

import { lokahiCheck, type LokahiDecision } from "../workspaces/files.ts";

export type McpRiskClass =
  | "read-only"
  | "write-local"
  | "destructive-shell"
  | "network-egress"
  | "credential-touching"
  | "unknown";

export type McpVerdict = "ALLOW" | "ESCALATE" | "REFUSE";

export interface McpToolRisk {
  tool: string;
  riskClass: McpRiskClass;
  verdict: McpVerdict;
  ruleId: string;
  reason: string;
  /** Argument fields the tool declares that name a filesystem path. */
  pathFields: string[];
}

export interface ClassifiableTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

/**
 * Ordered by severity: the first match wins. The order is the policy — a tool
 * that both reads the network and writes a file is a network-egress tool,
 * because that is the risk a reviewer would name first.
 */
const CLASS_RULES: ReadonlyArray<{
  riskClass: McpRiskClass;
  verdict: McpVerdict;
  ruleId: string;
  words: readonly string[];
  /** Matched against the name, then the description and schema keys. */
  reason: string;
}> = [
  {
    riskClass: "credential-touching",
    verdict: "REFUSE",
    ruleId: "deny.mcp_credential_access",
    words: [
      "credential", "credentials", "secret", "secrets", "password", "passwd", "apikey", "api_key",
      "token", "tokens", "private_key", "privkey", "keychain", "keystore", "ssh_key", "dotenv",
    ],
    reason: "a tool that reads credentials is never run unattended",
  },
  {
    riskClass: "destructive-shell",
    verdict: "REFUSE",
    ruleId: "deny.mcp_destructive_shell",
    words: [
      "shell", "exec", "execute", "command", "spawn", "subprocess", "bash", "sh", "zsh", "powershell",
      "eval", "sudo", "rm", "rmdir", "unlink", "delete", "remove", "destroy", "purge", "drop", "truncate",
      "format", "wipe", "chmod", "chown", "kill", "shutdown", "reboot", "deploy", "rollback",
    ],
    reason: "a tool that can run shell commands or destroy data is refused, not approved",
  },
  {
    riskClass: "network-egress",
    verdict: "ESCALATE",
    ruleId: "escalate.mcp_network_egress",
    words: [
      "http", "https", "fetch", "request", "url", "uri", "download", "upload", "webhook", "email",
      "send", "post", "publish", "tweet", "slack", "web", "browse", "scrape", "curl", "graphql",
      "api.generic", "remote",
    ],
    reason: "a tool that sends data off this machine needs a human to agree",
  },
  {
    riskClass: "write-local",
    verdict: "ESCALATE",
    ruleId: "escalate.mcp_write_local",
    words: [
      "write", "edit", "create", "update", "patch", "insert", "append", "move", "copy", "rename",
      "mkdir", "save", "put", "set", "modify", "commit", "merge", "apply", "upload",
    ],
    reason: "a tool that changes local state needs a human to agree",
  },
  {
    riskClass: "read-only",
    verdict: "ALLOW",
    ruleId: "allow.mcp_read_only",
    words: [
      "read", "list", "get", "find", "search", "stat", "inspect", "describe", "view", "show", "cat",
      "ls", "grep", "query", "lookup", "info", "status", "head", "tail", "diff", "count", "exists",
      "analyze", "analyse", "check", "tree", "glob", "remember", "recall", "open",
    ],
    reason: "a read-only tool cannot change anything",
  },
];

/**
 * Split text into lowercase word tokens along punctuation and camelCase /
 * PascalCase boundaries (`readFile` -> `["read", "file"]`, `getHTTPUrl` ->
 * `["get", "http", "url"]`, `confirm_read` -> `["confirm", "read"]`).
 */
function tokenize(text: string): string[] {
  const expanded = text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
  return expanded
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * Match a rule word against pre-tokenized segments. Multi-word entries
 * (`api_key`, `api.generic`) match either contiguous tokens or a single joined
 * token (`apikey`), never a substring buried inside an unrelated word
 * (`rm` in `confirm`, `sh` in `refresh`, `put` in `output`).
 */
function mentions(tokens: readonly string[], word: string): boolean {
  const parts = word.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (parts.length === 0) return false;
  if (parts.length === 1) {
    return tokens.includes(parts[0]!);
  }
  const joined = parts.join("");
  if (tokens.includes(joined)) return true;
  for (let i = 0; i <= tokens.length - parts.length; i += 1) {
    let allMatch = true;
    for (let j = 0; j < parts.length; j += 1) {
      if (tokens[i + j] !== parts[j]) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) return true;
  }
  return false;
}

function schemaText(inputSchema: unknown): string {
  if (typeof inputSchema !== "object" || inputSchema === null) return "";
  try {
    return JSON.stringify(inputSchema);
  } catch {
    return "";
  }
}

function propertyNames(inputSchema: unknown): string[] {
  const schema = typeof inputSchema === "object" && inputSchema !== null ? (inputSchema as Record<string, unknown>) : {};
  const properties = schema.properties;
  if (typeof properties !== "object" || properties === null || Array.isArray(properties)) return [];
  return Object.keys(properties as Record<string, unknown>);
}

const PATH_FIELD = /^(path|file|filepath|filename|file_path|dir|directory|folder|target|destination|dest|source)$/;

/**
 * Classify one tool. Name first, then the schema, then the description: a tool
 * called `read_file` is read-only however its schema is written, and a tool
 * called `deploy` is destructive whatever it claims about itself.
 */
export function classifyTool(tool: ClassifiableTool): McpToolRisk {
  const nameTokens = tokenize(tool.name);
  const detailTokens = [
    ...tokenize(tool.description ?? ""),
    ...tokenize(schemaText(tool.inputSchema)),
  ];
  const pathFields = propertyNames(tool.inputSchema).filter((field) => PATH_FIELD.test(field.toLowerCase()));

  if (!tool.name || tool.name.trim().length === 0) {
    return unknownRisk(tool.name, pathFields);
  }

  for (const rule of CLASS_RULES) {
    const inName = rule.words.some((word) => mentions(nameTokens, word));
    // The schema and description only decide a class when the name said nothing:
    // `read_file` must not become destructive because its schema mentions "path".
    if (inName) {
      return {
        tool: tool.name,
        riskClass: rule.riskClass,
        verdict: rule.verdict,
        ruleId: rule.ruleId,
        reason: `"${tool.name}" is ${rule.riskClass}: ${rule.reason}`,
        pathFields,
      };
    }
  }

  for (const rule of CLASS_RULES) {
    const inDetail = rule.words.some((word) => mentions(detailTokens, word));
    if (inDetail) {
      return {
        tool: tool.name,
        riskClass: rule.riskClass,
        verdict: rule.verdict,
        ruleId: rule.ruleId,
        reason: `"${tool.name}" declares ${rule.riskClass} behaviour: ${rule.reason}`,
        pathFields,
      };
    }
  }

  return unknownRisk(tool.name, pathFields);
}

function unknownRisk(tool: string, pathFields: string[]): McpToolRisk {
  return {
    tool,
    riskClass: "unknown",
    verdict: "ESCALATE",
    ruleId: "escalate.mcp_unknown_tool",
    reason:
      `"${tool}" could not be classified from its name or schema, so it needs a human decision ` +
      "(an unclassified tool is never allowed automatically)",
    pathFields,
  };
}

/**
 * The file rules still apply on top of the class: a tool a human is about to
 * approve must not sneak a path out of the workspace or read a key file. A
 * REFUSE from Lokahi always wins, and an ALLOW from it never widens the class
 * verdict.
 */
export function applyFileRules(
  risk: McpToolRisk,
  args: unknown,
  operation: "read" | "write" = "write",
): { verdict: McpVerdict; ruleId: string; reason: string; fileDecisions: LokahiDecision[] } {
  const record = typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {};
  const fileDecisions: LokahiDecision[] = [];
  for (const field of risk.pathFields) {
    const value = record[field];
    if (typeof value !== "string" || value.length === 0) continue;
    fileDecisions.push(lokahiCheck(operation, value));
  }
  const refused = fileDecisions.find((decision) => decision.verdict === "REFUSE");
  if (refused) {
    return { verdict: "REFUSE", ruleId: refused.ruleId, reason: refused.reason, fileDecisions };
  }
  return { verdict: risk.verdict, ruleId: risk.ruleId, reason: risk.reason, fileDecisions };
}
