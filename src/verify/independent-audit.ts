/**
 * Independent read-only audit session.
 *
 * Spawns an in-process, read-only child session (fs_read / fs_ls /
 * search_grep / search_glob + submit_report only; every write/edit/shell call
 * is denied by the permission engine) that must submit its report through a
 * tool. The harness then validates the report mechanically:
 *   - every finding quote must appear verbatim in the audit request
 *   - every authority citation must point outside the change set
 *   - a witness command must be quoted verbatim from the audit request, then
 *     is re-run by the harness and matched against the claimed output with a
 *     three-tier matcher
 *   - the workspace is fingerprinted before and after; any mutation aborts
 *     the audit with AUDIT_MUTATION
 * One rework round is allowed for a report that fails validation. Reports are
 * stored under ~/.dirgha/audits/<id>.json.
 */

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, normalize } from "node:path";
import { runAgentLoop } from "../kernel/agent-loop.js";
import { createEventStream } from "../kernel/event-stream.js";
import { createErrorClassifier } from "../intelligence/error-classifier.js";
import type { Message, Provider, ToolResult } from "../kernel/types.js";
import { ToolRegistry, type Tool } from "../tools/registry.js";
import type { PermissionEngine } from "../tools/permission.js";
import { createToolExecutor } from "../tools/exec.js";
import { fsReadTool } from "../tools/fs-read.js";
import { fsLsTool } from "../tools/fs-ls.js";
import { searchGrepTool } from "../tools/search-grep.js";
import { searchGlobTool } from "../tools/search-glob.js";

export type AuditSeverity = "P0" | "P1" | "P2";

export interface AuditWitness {
  command: string;
  expectedExitCode?: number;
  expectedOutput?: string;
}

export interface AuditFinding {
  id?: string;
  severity: AuditSeverity;
  title: string;
  /** Must appear verbatim in the audit request. */
  quote: string;
  /** File/commit authority; must point outside the change set. */
  authority?: string;
  witness?: AuditWitness;
}

export interface AuditSubmission {
  verdict: "pass" | "fail" | "needs-work";
  summary: string;
  findings: AuditFinding[];
}

export interface AuditValidationIssue {
  code: string;
  message: string;
}

export interface WitnessResult {
  command: string;
  exitCode: number | null;
  expectedExitCode?: number;
  matched: boolean;
  tier: "exact-substring" | "line-overlap" | "count-reconcile" | "exit-code" | "none";
  output: string;
}

export interface AuditReport {
  schema: "dirgha.audit/1";
  id: string;
  createdAt: string;
  request: string;
  verdict: AuditSubmission["verdict"] | null;
  summary: string;
  findings: AuditFinding[];
  witnesses: WitnessResult[];
  validation: { valid: boolean; issues: AuditValidationIssue[] };
  reworkRounds: number;
  turns: number;
  baseRef?: string;
  changeSet: string[];
  error?: "AUDIT_MUTATION" | "NO_REPORT" | "INVALID_REPORT";
}

const READ_ONLY_TOOLS = new Set([
  "fs_read",
  "fs_ls",
  "search_grep",
  "search_glob",
  "submit_report",
]);
const DENY_ACTION_RE = /write|edit|delete|chmod|exec|shell|command/i;

class ReadOnlyPermissionEngine implements PermissionEngine {
  check(req: { action: string }) {
    if (DENY_ACTION_RE.test(req.action)) {
      return { allowed: false, reason: "audit session is read-only", requiresApproval: false };
    }
    return { allowed: true, reason: "read-only audit tool", requiresApproval: false };
  }
  checkCall(call: { name: string }) {
    if (!READ_ONLY_TOOLS.has(call.name)) {
      return { allowed: false, reason: "audit session is read-only", requiresApproval: false };
    }
    return { allowed: true, reason: "read-only audit tool", requiresApproval: false };
  }
}

function normaliseForMatch(text: string): string {
  return text
    .replace(/\u001b\[[0-9;]*m/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Three-tier witness output matcher:
 *   1. normalised substring match
 *   2. at least half of the expected non-empty lines appear (with one
 *      substantive line of >= 8 alphanumerics)
 *   3. numeric count reconciliation (same multiset of numbers)
 */
export function matchWitnessOutput(
  actual: string,
  expected: string,
): { matched: boolean; tier: "exact-substring" | "line-overlap" | "count-reconcile" | "none" } {
  const a = normaliseForMatch(actual);
  const e = normaliseForMatch(expected);
  if (e.length === 0) return { matched: false, tier: "none" };
  if (a.includes(e)) return { matched: true, tier: "exact-substring" };

  const expectedLines = expected
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length >= 3);
  const actualLines = new Set(actual.split("\n").map((line) => line.trim()));
  if (expectedLines.length > 0) {
    const overlap = expectedLines.filter((line) => actualLines.has(line));
    const substantive = overlap.some((line) => line.replace(/\W/g, "").length >= 8);
    if (overlap.length >= Math.ceil(expectedLines.length / 2) && substantive) {
      return { matched: true, tier: "line-overlap" };
    }
  }
  const expectedNumbers = (expected.match(/\d+/g) ?? []).sort().join(",");
  const actualNumbers = (actual.match(/\d+/g) ?? []).sort().join(",");
  if (expectedNumbers.length > 0 && expectedNumbers === actualNumbers) {
    return { matched: true, tier: "count-reconcile" };
  }
  return { matched: false, tier: "none" };
}

const WITNESS_BINARIES = new Set([
  "echo",
  "printf",
  "cat",
  "ls",
  "grep",
  "rg",
  "wc",
  "head",
  "tail",
  "test",
  "node",
  "git",
  "npm",
  "npx",
]);
const WITNESS_READ_ONLY_GIT = new Set(["status", "log", "show", "diff", "rev-parse", "blame"]);

/**
 * Witness commands run on the host, so only a narrow read-only allowlist is
 * accepted: a known binary, no shell metacharacters (no chaining, pipes,
 * redirects, substitutions or backgrounding), and read-only git subcommands.
 */
export function isSafeWitnessCommand(command: string): boolean {
  if (/[|;&`$<>\n\r]/.test(command)) return false;
  const tokens = command.trim().split(/\s+/);
  const binary = tokens[0] ?? "";
  if (!WITNESS_BINARIES.has(binary)) return false;
  if (binary === "git" && !WITNESS_READ_ONLY_GIT.has(tokens[1] ?? "")) return false;
  return true;
}

function normalisePath(path: string): string {
  return normalize(path.replace(/\\/g, "/")).replace(/^\.\//, "");
}

/** Path portion of a `git show <ref>:<path>` authority, or null when absent. */
function gitShowTargetPath(authority: string): string | null {
  const match = /^git show\s+[^\s:]+:(.+)$/.exec(authority);
  return match ? normalisePath(match[1]!) : null;
}

/** Normalised path an authority citation points at (strips `:line` / `:line:col`). */
function authorityPath(authority: string): string {
  const fromGitShow = gitShowTargetPath(authority);
  const raw = fromGitShow ?? normalisePath(authority);
  return raw.replace(/:\d+(?::\d+)?$/, "");
}

function authorityInsideChangeSet(authority: string, changeSet: Set<string>): boolean {
  const candidate = authorityPath(authority);
  if (changeSet.has(candidate)) return true;
  // Absolute or prefixed citations still point at the changed file.
  return [...changeSet].some((path) => candidate.endsWith(`/${path}`));
}

/** Mechanical report validation: verbatim quotes and authority outside the change set. */
export function validateAuditReport(
  submission: AuditSubmission,
  opts: { request: string; changeSet?: string[] },
): AuditValidationIssue[] {
  const issues: AuditValidationIssue[] = [];
  if (!submission || typeof submission !== "object") {
    return [{ code: "invalid_report", message: "report must be an object" }];
  }
  if (!["pass", "fail", "needs-work"].includes(submission.verdict)) {
    issues.push({ code: "invalid_verdict", message: `verdict must be pass|fail|needs-work` });
  }
  if (typeof submission.summary !== "string" || submission.summary.trim().length === 0) {
    issues.push({ code: "missing_summary", message: "summary is required" });
  }
  if (!Array.isArray(submission.findings)) {
    issues.push({ code: "missing_findings", message: "findings must be an array" });
    return issues;
  }
  const changeSet = new Set((opts.changeSet ?? []).map(normalisePath));
  submission.findings.forEach((finding, index) => {
    if (typeof finding?.title !== "string" || finding.title.trim().length === 0) {
      issues.push({ code: "missing_title", message: `finding ${index}: title is required` });
    }
    if (!["P0", "P1", "P2"].includes(finding?.severity ?? "")) {
      issues.push({
        code: "invalid_severity",
        message: `finding ${index}: severity must be P0|P1|P2`,
      });
    }
    if (typeof finding?.quote !== "string" || finding.quote.trim().length === 0) {
      issues.push({ code: "missing_quote", message: `finding ${index}: quote is required` });
    } else if (!opts.request.includes(finding.quote)) {
      issues.push({
        code: "verbatim_quote",
        message: `finding ${index}: quote must appear verbatim in the request`,
      });
    }
    if (typeof finding?.authority === "string" && finding.authority.length > 0) {
      const authority = finding.authority.trim();
      if (authorityInsideChangeSet(authority, changeSet)) {
        issues.push({
          code: "authority_in_changeset",
          message: `finding ${index}: authority ${finding.authority} is inside the change set`,
        });
      }
    }
    const witness = finding?.witness;
    if (witness !== undefined && witness !== null) {
      if (typeof witness.command !== "string" || witness.command.trim().length === 0) {
        issues.push({
          code: "missing_witness_command",
          message: `finding ${index}: witness.command must be a non-empty string`,
        });
      } else if (!opts.request.includes(witness.command)) {
        issues.push({
          code: "witness_not_in_request",
          message: `finding ${index}: witness command must appear verbatim in the audit request`,
        });
      } else if (!isSafeWitnessCommand(witness.command)) {
        issues.push({
          code: "unsafe_witness_command",
          message: `finding ${index}: witness command is not on the read-only allowlist`,
        });
      }
    }
  });
  return issues;
}

async function digestDirectory(cwd: string): Promise<string> {
  const parts: string[] = [];
  const skip = new Set([".git", "node_modules", ".dirgha"]);
  for (const marker of [".git/HEAD", ".git/index"]) {
    try {
      const info = await stat(join(cwd, marker));
      parts.push(`${marker}:${info.size}:${Math.floor(info.mtimeMs)}`);
    } catch {
      parts.push(`${marker}:missing`);
    }
  }
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (skip.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        try {
          const info = await stat(full);
          if (info.size <= 2 * 1024 * 1024) {
            const bytes = await readFile(full);
            parts.push(`${full}:${info.size}:${createHash("sha256").update(bytes).digest("hex")}`);
          } else {
            parts.push(`${full}:${info.size}:${Math.floor(info.mtimeMs)}`);
          }
        } catch {
          /* skip unreadable files */
        }
      }
    }
  };
  await walk(cwd);
  return createHash("sha256").update(parts.join("\n")).digest("hex");
}

/** Workspace fingerprint used to detect an audit session mutating files. */
export async function workspaceDigest(cwd: string): Promise<string> {
  return digestDirectory(cwd);
}

async function runWitnessCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
): Promise<{ exitCode: number | null; output: string }> {
  return new Promise((resolve) => {
    // A minimal environment: no credentials or provider keys leak to a witness.
    const witnessEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "",
      ...(process.platform === "win32"
        ? {
            SystemRoot: process.env.SystemRoot ?? "",
            ComSpec: process.env.ComSpec ?? "cmd.exe",
            PATHEXT: process.env.PATHEXT ?? ".EXE;.CMD;.BAT",
          }
        : {}),
    };
    const child =
      process.platform === "win32"
        ? spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", command], {
            cwd,
            env: witnessEnv,
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
            detached: false,
          })
        : spawn("/bin/sh", ["-c", command], {
            cwd,
            env: witnessEnv,
            stdio: ["ignore", "pipe", "pipe"],
            detached: true,
          });
    const killTree = () => {
      if (child.pid === undefined) return;
      try {
        if (process.platform === "win32") {
          spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
        } else {
          process.kill(-child.pid, "SIGKILL");
        }
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
      }
    };
    let output = "";
    const append = (chunk: Buffer) => {
      if (output.length < 64_000) output += chunk.toString("utf8");
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const timer = setTimeout(killTree, timeoutMs);
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ exitCode: 127, output });
    });
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? (signal === "SIGKILL" ? 137 : null), output });
    });
  });
}

function submitReportTool(onSubmit: (submission: AuditSubmission) => void): Tool {
  return {
    name: "submit_report",
    description:
      "Submit the final audit report. Call this exactly once when the audit is complete. " +
      "Every finding must include a quote that appears verbatim in the audit request.",
    inputSchema: {
      type: "object",
      properties: {
        verdict: { type: "string", enum: ["pass", "fail", "needs-work"] },
        summary: { type: "string" },
        findings: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              severity: { type: "string", enum: ["P0", "P1", "P2"] },
              title: { type: "string" },
              quote: { type: "string" },
              authority: { type: "string" },
              witness: {
                type: "object",
                properties: {
                  command: { type: "string" },
                  expectedExitCode: { type: "integer" },
                  expectedOutput: { type: "string" },
                },
                required: ["command"],
              },
            },
            required: ["severity", "title", "quote"],
          },
        },
      },
      required: ["verdict", "summary", "findings"],
    },
    async execute(rawInput: unknown): Promise<ToolResult> {
      onSubmit(rawInput as AuditSubmission);
      return { content: "Report received.", isError: false };
    },
  };
}

export interface IndependentAuditOptions {
  request: string;
  cwd: string;
  provider: Provider;
  model: string;
  changeSet?: string[];
  baseRef?: string;
  maxTurns?: number;
  maxWitnessCommands?: number;
  witnessTimeoutMs?: number;
  maxReworkRounds?: number;
  auditsDir?: string;
  sessionId?: string;
  signal?: AbortSignal;
}

const SYSTEM_PROMPT =
  "You are an independent, read-only auditor. You cannot modify files or run shell commands. " +
  "Read what you need with fs_read, fs_ls, search_grep and search_glob, then call submit_report exactly once. " +
  "Every finding MUST include a `quote` copied verbatim from the audit request, and any `authority` " +
  "must point at a file or commit outside the change set. Include a `witness` command when the finding " +
  "can be demonstrated by running a command; the harness re-runs witnesses itself.";

export async function runIndependentAudit(
  opts: IndependentAuditOptions,
): Promise<{ report: AuditReport; savedPath: string }> {
  const id = `audit-${randomUUID().slice(0, 8)}`;
  const maxReworkRounds = opts.maxReworkRounds ?? 1;
  const maxTurns = opts.maxTurns ?? 6;
  const maxWitnessCommands = opts.maxWitnessCommands ?? 3;
  const witnessTimeoutMs = opts.witnessTimeoutMs ?? 30_000;
  const changeSet = opts.changeSet ?? [];
  const sessionId = opts.sessionId ?? id;

  const beforeDigest = await workspaceDigest(opts.cwd);

  const captured: { submission: AuditSubmission | null } = { submission: null };
  const registry = new ToolRegistry();
  for (const tool of [fsReadTool, fsLsTool, searchGrepTool, searchGlobTool]) {
    registry.register(tool);
  }
  registry.register(
    submitReportTool((accepted) => {
      captured.submission = accepted;
    }),
  );
  const sanitized = registry.sanitize({
    descriptionLimit: 400,
    allowlist: READ_ONLY_TOOLS,
  });
  const executor = createToolExecutor({
    registry,
    cwd: opts.cwd,
    sessionId,
    permission: new ReadOnlyPermissionEngine(),
  });

  const history: Message[] = [
    { role: "system", content: SYSTEM_PROMPT },
    {
      role: "user",
      content:
        `Audit request:\n${opts.request}\n\n` +
        `Change set: ${changeSet.length > 0 ? changeSet.join(", ") : "(none declared)"}\n` +
        `Submit your report with submit_report.`,
    },
  ];

  let reworkRounds = 0;
  let turns = 0;
  let issues: AuditValidationIssue[] = [];
  let error: AuditReport["error"];

  for (;;) {
    captured.submission = null;
    const events = createEventStream();
    const result = await runAgentLoop({
      sessionId,
      model: opts.model,
      messages: history,
      tools: sanitized.definitions,
      maxTurns,
      provider: opts.provider,
      toolExecutor: executor,
      events,
      errorClassifier: createErrorClassifier(),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    turns += result.turnCount;
    history.length = 0;
    history.push(...result.messages);

    const latest = captured.submission;
    if (!latest) {
      issues = [{ code: "no_report", message: "the auditor did not call submit_report" }];
    } else {
      issues = validateAuditReport(latest, { request: opts.request, changeSet });
    }

    if (issues.length === 0) break;
    if (reworkRounds >= maxReworkRounds) break;
    reworkRounds += 1;
    history.push({
      role: "user",
      content:
        `Your report failed mechanical validation:\n` +
        issues.map((issue) => `- ${issue.code}: ${issue.message}`).join("\n") +
        `\nSubmit a corrected report with submit_report.`,
    });
  }

  let afterDigest = await workspaceDigest(opts.cwd);
  const submission = captured.submission as AuditSubmission | null;
  if (beforeDigest && afterDigest && beforeDigest !== afterDigest) {
    error = "AUDIT_MUTATION";
  } else if (!submission) {
    error = "NO_REPORT";
  } else if (issues.length > 0) {
    error = "INVALID_REPORT";
  }

  const witnesses: WitnessResult[] = [];
  const findings = Array.isArray(submission?.findings) ? submission.findings : [];
  // Witnesses only run for a report that already passed mechanical validation;
  // their effect on the workspace is covered by the digest below.
  for (const finding of error ? [] : findings) {
    if (witnesses.length >= maxWitnessCommands) break;
    const witness = finding?.witness;
    if (!witness || typeof witness.command !== "string" || witness.command.trim().length === 0) {
      continue;
    }
    if (!opts.request.includes(witness.command)) continue;
    if (!isSafeWitnessCommand(witness.command)) continue;
    const { exitCode, output } = await runWitnessCommand(
      witness.command,
      opts.cwd,
      witnessTimeoutMs,
    );
    let matched = true;
    let tier: WitnessResult["tier"] = "none";
    if (typeof witness.expectedExitCode === "number") {
      if (exitCode === witness.expectedExitCode) {
        tier = "exit-code";
      } else {
        matched = false;
      }
    }
    if (typeof witness.expectedOutput === "string" && witness.expectedOutput.length > 0) {
      const outputMatch = matchWitnessOutput(output, witness.expectedOutput);
      if (outputMatch.matched) {
        if (tier === "none") tier = outputMatch.tier;
      } else {
        matched = false;
        tier = "none";
      }
    }
    if (
      typeof witness.expectedExitCode !== "number" &&
      (typeof witness.expectedOutput !== "string" || witness.expectedOutput.length === 0)
    ) {
      matched = false;
    }
    witnesses.push({
      command: witness.command,
      exitCode,
      ...(typeof witness.expectedExitCode === "number"
        ? { expectedExitCode: witness.expectedExitCode }
        : {}),
      matched,
      tier,
      output: output.slice(0, 4_000),
    });
  }

  const postWitnessDigest = await workspaceDigest(opts.cwd);
  if (beforeDigest !== postWitnessDigest) {
    afterDigest = postWitnessDigest;
    error = "AUDIT_MUTATION";
  }

  const report: AuditReport = {
    schema: "dirgha.audit/1",
    id,
    createdAt: new Date().toISOString(),
    request: opts.request,
    verdict: submission?.verdict ?? null,
    summary: submission?.summary ?? "",
    findings,
    witnesses,
    validation: { valid: issues.length === 0, issues },
    reworkRounds,
    turns,
    ...(opts.baseRef ? { baseRef: opts.baseRef } : {}),
    changeSet,
    ...(error ? { error } : {}),
  };

  const auditsDir =
    opts.auditsDir ||
    process.env.DIRGHA_AUDITS_DIR ||
    join(homedir(), ".dirgha", "audits");
  await mkdir(auditsDir, { recursive: true });
  const savedPath = join(auditsDir, `${id}.json`);
  await writeFile(savedPath, JSON.stringify(report, null, 2), "utf8");

  return { report, savedPath };
}

/**
 * Opt-in `audit_session` tool: callers that hold a provider registry (CLI,
 * TUI, ACP) can register it explicitly; it is not part of the default tool set.
 */
export function createAuditSessionTool(deps: {
  providerFor: (model: string) => Provider;
  model: string;
  auditsDir?: string;
}): Tool {
  return {
    name: "audit_session",
    description:
      "Run an independent read-only audit session (fs_read/fs_ls/search_grep/search_glob + submit_report only) over the workspace. " +
      "The report is mechanically validated (verbatim quotes, authority outside the change set, witness commands re-run by the harness) " +
      "and saved under ~/.dirgha/audits/. Pass the exact audit request text and the change set being reviewed.",
    inputSchema: {
      type: "object",
      properties: {
        request: { type: "string", description: "The audit request text the report must quote verbatim." },
        change_set: { type: "array", items: { type: "string" }, description: "Files changed by this work." },
        base_ref: { type: "string", description: "Base ref for authority citations (optional)." },
        max_turns: { type: "integer", minimum: 1, maximum: 20 },
      },
      required: ["request"],
    },
    async execute(rawInput: unknown, ctx): Promise<ToolResult> {
      const input = (rawInput ?? {}) as {
        request?: unknown;
        change_set?: unknown;
        base_ref?: unknown;
        max_turns?: unknown;
      };
      if (typeof input.request !== "string" || input.request.trim().length === 0) {
        return { content: "request must be a non-empty string", isError: true };
      }
      const { report, savedPath } = await runIndependentAudit({
        request: input.request,
        cwd: ctx.cwd,
        provider: deps.providerFor(deps.model),
        model: deps.model,
        changeSet: Array.isArray(input.change_set)
          ? input.change_set.filter((item): item is string => typeof item === "string")
          : [],
        ...(typeof input.base_ref === "string" ? { baseRef: input.base_ref } : {}),
        ...(typeof input.max_turns === "number" && Number.isFinite(input.max_turns)
          ? { maxTurns: Math.max(1, Math.min(20, Math.floor(input.max_turns))) }
          : {}),
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        ...(deps.auditsDir ? { auditsDir: deps.auditsDir } : {}),
      });
      return {
        content: JSON.stringify(report),
        isError: report.error !== undefined,
        metadata: { reportId: report.id, savedPath, valid: report.validation.valid },
      };
    },
  };
}
