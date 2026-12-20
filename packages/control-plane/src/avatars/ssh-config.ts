/**
 * OpenSSH client config parser for connected-device import.
 *
 * Clean-room implementation of the `ssh_config(5)` subset that identifies
 * candidate devices: `Host` blocks, `HostName`, `Port`, `User`, `IdentityFile`,
 * `ProxyJump` and `UserKnownHostsFile`. The parser is deliberately
 * conservative:
 *
 * - `Include` is never followed (it could read arbitrary files); the directive
 *   is reported as `include_unsupported` and skipped.
 * - Command-executing or host-key-weakening options (`ProxyCommand`,
 *   `LocalCommand`, `RemoteCommand`, `Match`, `StrictHostKeyChecking no`, a
 *   null `UserKnownHostsFile`, ...) reject the affected host rather than being
 *   ignored.
 * - `IdentityFile` is stored as a path reference only. The file is never read
 *   and private key material never enters the parse result or the registry.
 */

import { homedir } from "node:os";

export interface SshConnectionCandidate {
  protocol: "ssh";
  alias: string;
  host: string;
  port: number;
  user: string | null;
  identityFile: string | null;
  proxyJump: string | null;
  knownHostsFile: string | null;
  source: "ssh-config";
}

export interface SshParseIssue {
  line: number;
  code: string;
  message: string;
  alias?: string;
}

export interface SshRejectedHost {
  alias: string;
  reasons: string[];
}

export interface SshParseResult {
  candidates: SshConnectionCandidate[];
  rejected: SshRejectedHost[];
  warnings: SshParseIssue[];
  count: number;
}

export interface SshParseOptions {
  /** Home directory used only to validate/normalize nothing; reserved for callers. */
  homeDir?: string;
  /** Maximum number of concrete host aliases considered (default 500). */
  maxHosts?: number;
}

interface SshBlock {
  line: number;
  /** null means the global/default block before the first Host/Match. */
  patterns: string[] | null;
  skip: boolean;
  options: Map<string, string>;
  dangerous: string[];
  issues: SshParseIssue[];
}

const DANGEROUS_KEYS = new Set([
  "proxycommand",
  "localcommand",
  "remotecommand",
  "knownhostscommand",
  "pkcs11provider",
  "permitlocalcommand",
]);

const SAFE_HOST = /^[A-Za-z0-9][A-Za-z0-9._:\[\]-]*$/;
const SAFE_USER = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const SAFE_PROXY_JUMP = /^[A-Za-z0-9_.:@,\[\]-]+$/;

/**
 * Split one config line into tokens, honouring single/double quotes, `Key=Value`
 * separators and comments. Returns null for an unterminated quote.
 */
function tokenizeSshLine(line: string): string[] | null {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let hasToken = false;

  const push = () => {
    if (hasToken || current.length > 0) {
      tokens.push(current);
      current = "";
      hasToken = false;
    }
  };

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] as string;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
        hasToken = true;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        hasToken = true;
      } else if (ch === "\\" && i + 1 < line.length) {
        const next = line[i + 1] as string;
        if (next === '"' || next === "\\") {
          current += next;
          i += 1;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "#" && !hasToken && current.length === 0) break;
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === "=") {
      push();
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      push();
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (quote !== null) return null;
  push();
  return tokens;
}

function isConcretePattern(pattern: string): boolean {
  if (pattern.length === 0) return false;
  if (pattern.startsWith("!")) return false;
  return !pattern.includes("*") && !pattern.includes("?");
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

function blockMatchesAlias(block: SshBlock, alias: string): boolean {
  if (block.patterns === null) return true;
  if (block.skip) return false;
  let positive = false;
  let matched = false;
  for (const pattern of block.patterns) {
    if (pattern.startsWith("!")) {
      if (globToRegExp(pattern.slice(1)).test(alias)) return false;
      continue;
    }
    positive = true;
    if (globToRegExp(pattern).test(alias)) matched = true;
  }
  return positive ? matched : true;
}

function isDangerousOption(key: string, value: string): boolean {
  if (DANGEROUS_KEYS.has(key)) {
    if (key === "permitlocalcommand" && !/^(yes|true|on|1)$/i.test(value.trim())) return false;
    return true;
  }
  if (key === "stricthostkeychecking") {
    const normalized = value.trim().toLowerCase();
    return normalized === "no" || normalized === "off" || normalized === "ask";
  }
  if (key === "userknownhostsfile") {
    const normalized = value.trim().toLowerCase();
    return normalized === "/dev/null" || normalized === "nul" || normalized.endsWith("\\nul");
  }
  return false;
}

function validateIdentityFile(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 4096) return "invalid_identity_file";
  if (/[\0\r\n]/.test(trimmed)) return "invalid_identity_file";
  if (/private\s+key/i.test(trimmed) || trimmed.includes("BEGIN ")) return "key_material_rejected";
  if (trimmed.startsWith("-")) return "invalid_identity_file";
  return null;
}

function validatePathRef(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 4096) return "invalid_path";
  if (/[\0\r\n]/.test(trimmed)) return "invalid_path";
  if (trimmed.startsWith("-")) return "invalid_path";
  return null;
}

/**
 * Parse an OpenSSH config string into candidate devices plus rejected hosts
 * and non-fatal warnings. Never performs I/O and never reads identity files.
 */
export function parseSshConfig(text: string, options: SshParseOptions = {}): SshParseResult {
  const maxHosts = options.maxHosts ?? 500;
  const warnings: SshParseIssue[] = [];
  const blocks: SshBlock[] = [];
  let current: SshBlock = {
    line: 1,
    patterns: null,
    skip: false,
    options: new Map(),
    dangerous: [],
    issues: [],
  };
  blocks.push(current);

  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const lineNo = index + 1;
    const raw = lines[index] as string;
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const tokens = tokenizeSshLine(raw);
    if (tokens === null) {
      warnings.push({ line: lineNo, code: "invalid_quote", message: "Unterminated quote; line ignored" });
      continue;
    }
    if (tokens.length === 0) continue;
    const key = (tokens[0] as string).toLowerCase();
    if (key === "host") {
      const patterns = tokens.slice(1);
      if (patterns.length === 0) {
        warnings.push({ line: lineNo, code: "invalid_host", message: "Host directive has no patterns" });
        current = {
          line: lineNo,
          patterns: ["__invalid_host__"],
          skip: true,
          options: new Map(),
          dangerous: [],
          issues: [],
        };
      } else {
        current = {
          line: lineNo,
          patterns,
          skip: false,
          options: new Map(),
          dangerous: [],
          issues: [],
        };
      }
      blocks.push(current);
      continue;
    }
    if (key === "match") {
      const isExec = tokens.slice(1).some((token) => token.toLowerCase() === "exec");
      warnings.push({
        line: lineNo,
        code: isExec ? "match_exec_rejected" : "match_unsupported",
        message: "Match blocks are not imported",
      });
      current = {
        line: lineNo,
        patterns: ["__match__"],
        skip: true,
        options: new Map(),
        dangerous: isExec ? ["match_exec"] : [],
        issues: [],
      };
      blocks.push(current);
      continue;
    }
    if (key === "include") {
      warnings.push({
        line: lineNo,
        code: "include_unsupported",
        message: "Include directives are not followed; inline the included file explicitly",
      });
      continue;
    }
    if (tokens.length < 2) {
      const issue: SshParseIssue = {
        line: lineNo,
        code: "invalid_line",
        message: `Directive '${tokens[0]}' has no value`,
      };
      warnings.push(issue);
      if (current.patterns !== null) current.issues.push(issue);
      continue;
    }
    const value = tokens.slice(1).join(" ");
    if (isDangerousOption(key, value)) {
      const reason = `dangerous_option:${key}`;
      if (!current.dangerous.includes(reason)) current.dangerous.push(reason);
      continue;
    }
    if (!current.options.has(key)) current.options.set(key, value);
  }

  // Collect concrete aliases in first-seen order.
  const aliases: string[] = [];
  const seen = new Set<string>();
  for (const block of blocks) {
    if (block.patterns === null || block.skip) continue;
    for (const pattern of block.patterns) {
      if (!isConcretePattern(pattern)) continue;
      if (seen.has(pattern)) continue;
      seen.add(pattern);
      aliases.push(pattern);
      if (aliases.length >= maxHosts) break;
    }
    if (aliases.length >= maxHosts) break;
  }

  const candidates: SshConnectionCandidate[] = [];
  const rejected: SshRejectedHost[] = [];

  for (const alias of aliases) {
    const effective = new Map<string, string>();
    const reasons: string[] = [];
    const appliedBlocks = blocks.filter((block) => blockMatchesAlias(block, alias));
    for (const block of appliedBlocks) {
      for (const reason of block.dangerous) {
        if (!reasons.includes(reason)) reasons.push(reason);
      }
      for (const issue of block.issues) {
        if (!reasons.includes(issue.code)) reasons.push(issue.code);
      }
      for (const [key, value] of block.options) {
        if (!effective.has(key)) effective.set(key, value);
      }
    }

    const host = (effective.get("hostname") ?? alias).trim();
    if (!SAFE_HOST.test(host) || host.length > 255) {
      reasons.push("invalid_host");
    }
    let port = 22;
    const portRaw = effective.get("port");
    if (portRaw !== undefined) {
      const parsed = Number(portRaw.trim());
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        reasons.push("invalid_port");
      } else {
        port = parsed;
      }
    }
    const userRaw = effective.get("user");
    const user = userRaw !== undefined ? userRaw.trim() : null;
    if (user !== null && !SAFE_USER.test(user)) reasons.push("invalid_user");

    const identityRaw = effective.get("identityfile");
    let identityFile: string | null = null;
    if (identityRaw !== undefined) {
      const normalized = identityRaw.trim();
      if (normalized.toLowerCase() === "none") {
        identityFile = null;
      } else {
        const problem = validateIdentityFile(normalized);
        if (problem) reasons.push(problem);
        else identityFile = normalized;
      }
    }

    const proxyJumpRaw = effective.get("proxyjump");
    const proxyJump = proxyJumpRaw !== undefined ? proxyJumpRaw.trim() : null;
    if (proxyJump !== null && (proxyJump.length > 512 || !SAFE_PROXY_JUMP.test(proxyJump))) {
      reasons.push("invalid_proxy_jump");
    }

    const knownHostsRaw = effective.get("userknownhostsfile");
    let knownHostsFile: string | null = null;
    if (knownHostsRaw !== undefined) {
      const normalized = knownHostsRaw.trim();
      const problem = validatePathRef(normalized);
      if (problem) reasons.push(problem);
      else knownHostsFile = normalized;
    }

    if (reasons.length > 0) {
      rejected.push({ alias, reasons });
      continue;
    }

    candidates.push({
      protocol: "ssh",
      alias,
      host,
      port,
      user,
      identityFile,
      proxyJump,
      knownHostsFile,
      source: "ssh-config",
    });
  }

  return { candidates, rejected, warnings, count: candidates.length };
}

/**
 * Resolve a leading `~/` reference against the user's home directory. Pure
 * string work: never reads the referenced file.
 */
export function resolveIdentityFileRef(path: string, home: string = homedir()): string {
  if (path === "~") return home;
  if (path.startsWith("~/") || path.startsWith("~\\")) return `${home}${path.slice(1)}`;
  return path;
}
