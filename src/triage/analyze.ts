/**
 * Deterministic CI log analyzer.
 *
 * Parses common CI failure formats into structured, grouped diagnoses:
 *  - GitHub Actions step logs (`##[group]Run ...`, `##[error]...`)
 *  - TypeScript / generic compiler diagnostics (`file(line,col): error ...`)
 *  - Python tracebacks and pytest failures
 *  - JavaScript test runner failures (FAIL / × / ● lines)
 *  - Go test failures and Rust compiler diagnostics
 *  - Lint rules (flake8/ruff style, ESLint compact)
 *  - Build / module-resolution failures
 *
 * No network calls, no model calls. When no recognized failure pattern is
 * present the analyzer returns `status: "unknown"` with a reason instead of
 * guessing.
 */

import { createHash } from "node:crypto";
import type {
  AnalyzeOptions,
  TriageAnalysis,
  TriageDiagnosis,
  TriageErrorClass,
} from "./types.js";

const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const GH_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?/;
const MAX_LOG_LINES = 50_000;

const DEFAULT_MAX_DIAGNOSES = 20;
const DEFAULT_MAX_EXCERPT_CHARS = 400;
const DEFAULT_EXCERPT_RADIUS = 1;

interface RawCandidate {
  errorClass: TriageErrorClass;
  message: string;
  file?: string;
  line?: number;
  column?: number;
  code?: string;
  symbol?: string;
  step?: string;
  confidence: number;
  lineIndex: number;
}

interface ParseState {
  step?: string;
  testFile?: string;
  pyFrame?: { file: string; line: number };
  rustCandidate?: RawCandidate;
  goTest?: string;
  cargoTest?: string;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function redactSecrets(text: string): { text: string; redacted: boolean } {
  let out = text;
  let redacted = false;
  const replace = (re: RegExp, replacement: string | ((match: string, ...groups: string[]) => string)): void => {
    out = out.replace(re, (...args: string[]) => {
      const next =
        typeof replacement === "string"
          ? replacement
          : replacement(args[0]!, ...args.slice(1, -2));
      if (next !== args[0]) redacted = true;
      return next;
    });
  };
  replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "[REDACTED]");
  replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED]");
  replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]");
  replace(/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]");
  replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, "Bearer [REDACTED]");
  replace(
    /\b(api[_-]?key|token|password|passwd|secret)\s*([:=])\s*([^\s,;]+)/gi,
    (_m, key, sep) => `${key}${sep}[REDACTED]`,
  );
  return { text: out, redacted };
}

function cleanLines(rawLog: string): string[] {
  const rawLines = rawLog.split(/\r?\n/);
  const bounded = rawLines.slice(0, MAX_LOG_LINES);
  return bounded.map((raw) =>
    raw.replace(ANSI_RE, "").replace(GH_TIMESTAMP_RE, ""),
  );
}

function toInt(value: string): number {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : 0;
}

function normalizeMessage(message: string): string {
  return message.replace(/\s+/g, " ").trim().toLowerCase();
}

function inferClassFromStep(step: string | undefined): TriageErrorClass {
  const s = (step ?? "").toLowerCase();
  if (/\b(lint|eslint|ruff|flake8|prettier|format)\b/.test(s)) return "lint";
  if (/\b(test|vitest|jest|pytest|cargo test|go test)\b/.test(s)) return "test";
  if (/\b(typecheck|tsc|type-check)\b/.test(s)) return "type";
  if (/\b(build|compile|bundle|webpack|vite)\b/.test(s)) return "build";
  if (/\b(install|deps|dependencies|npm ci|pnpm|yarn)\b/.test(s)) return "dependency";
  return "build";
}

function isModuleResolutionMessage(message: string): boolean {
  return /cannot find module|can't resolve|could not resolve|no module named|unresolved import|module not found/i.test(
    message,
  );
}

function symbolFromMessage(message: string): string | undefined {
  const patterns = [
    /Cannot find name ['"`]([A-Za-z_$][\w$]*)['"`]/i,
    /name ['"]([A-Za-z_]\w*)['"] is not defined/i,
    /['"]([A-Za-z_]\w*)['"] is not defined/i,
    /cannot import name ['"]([A-Za-z_]\w*)['"]/i,
    /has no exported member ['"]([A-Za-z_$][\w$]*)['"]/i,
  ];
  for (const re of patterns) {
    const m = re.exec(message);
    if (m?.[1]) return m[1];
  }
  return undefined;
}

function pyClassFor(exceptionName: string): TriageErrorClass {
  const name = exceptionName.split(".").pop() ?? exceptionName;
  if (/^(SyntaxError|IndentationError|TabError)$/.test(name)) return "compile";
  if (/^(ModuleNotFoundError|ImportError)$/.test(name)) return "dependency";
  if (/^AssertionError$/.test(name)) return "test";
  return "runtime";
}

function parseContent(
  line: string,
  lineIndex: number,
  state: ParseState,
): RawCandidate | null {
  const step = state.step;

  // TypeScript: file(line,col): error TSxxxx: message
  let m = /^(.+?)\((\d+),(\d+)\):\s*error\s+(TS\d+):\s*(.+)$/.exec(line);
  if (m) {
    const message = m[5]!.trim();
    return {
      errorClass: "type",
      message,
      file: m[1]!.trim(),
      line: toInt(m[2]!),
      column: toInt(m[3]!),
      code: m[4],
      symbol: symbolFromMessage(message),
      step,
      confidence: 0.95,
      lineIndex,
    };
  }

  // TypeScript pretty form: file:line:col - error TSxxxx: message
  m = /^(.+?):(\d+):(\d+)\s+-\s+error\s+(TS\d+):\s*(.+)$/.exec(line);
  if (m) {
    const message = m[5]!.trim();
    return {
      errorClass: "type",
      message,
      file: m[1]!.trim(),
      line: toInt(m[2]!),
      column: toInt(m[3]!),
      code: m[4],
      symbol: symbolFromMessage(message),
      step,
      confidence: 0.95,
      lineIndex,
    };
  }

  // Rust compiler error header.
  m = /^error\[(E\d+)\]:\s*(.+)$/.exec(line);
  if (m) {
    const message = m[2]!.trim();
    const candidate: RawCandidate = {
      errorClass: isModuleResolutionMessage(message) ? "dependency" : "compile",
      message,
      code: m[1],
      symbol: symbolFromMessage(message),
      step,
      confidence: 0.92,
      lineIndex,
    };
    state.rustCandidate = candidate;
    return candidate;
  }
  m = /^\s*-->\s*(.+?):(\d+):(\d+)\s*$/.exec(line);
  if (m && state.rustCandidate && !state.rustCandidate.file) {
    state.rustCandidate.file = m[1]!.trim();
    state.rustCandidate.line = toInt(m[2]!);
    state.rustCandidate.column = toInt(m[3]!);
    return null;
  }

  // Rust plain error header.
  m = /^error:\s*(.+)$/.exec(line);
  if (m) {
    const message = m[1]!.trim();
    if (!/^test failed\b/i.test(message) && message.length > 0) {
      const candidate: RawCandidate = {
        errorClass: isModuleResolutionMessage(message) ? "dependency" : "compile",
        message,
        symbol: symbolFromMessage(message),
        step,
        confidence: 0.8,
        lineIndex,
      };
      state.rustCandidate = candidate;
      return candidate;
    }
  }

  // Lint: flake8 / ruff style `path:line:col: CODE message`.
  m = /^(.+?):(\d+):(\d+):\s*([A-Z]\d{2,4})\s+(.+)$/.exec(line);
  if (m) {
    return {
      errorClass: "lint",
      message: m[5]!.trim(),
      file: m[1]!.trim(),
      line: toInt(m[2]!),
      column: toInt(m[3]!),
      code: m[4],
      symbol: m[4],
      step,
      confidence: 0.88,
      lineIndex,
    };
  }

  // Lint: ESLint compact form.
  m = /^(.+?): line (\d+), col (\d+), (Error|Warning) - (.+?)(?:\s+\(([^)]+)\))?$/.exec(
    line,
  );
  if (m) {
    return {
      errorClass: "lint",
      message: m[5]!.trim(),
      file: m[1]!.trim(),
      line: toInt(m[2]!),
      column: toInt(m[3]!),
      code: m[6],
      symbol: m[6],
      step,
      confidence: m[4] === "Error" ? 0.85 : 0.6,
      lineIndex,
    };
  }

  // Generic compiler diagnostic `path:line:col: error: message`.
  m = /^(.+?):(\d+):(\d+):\s*(?:fatal\s+)?error:\s*(.+)$/.exec(line);
  if (m) {
    const message = m[4]!.trim();
    return {
      errorClass: isModuleResolutionMessage(message) ? "dependency" : "compile",
      message,
      file: m[1]!.trim(),
      line: toInt(m[2]!),
      column: toInt(m[3]!),
      symbol: symbolFromMessage(message),
      step,
      confidence: 0.9,
      lineIndex,
    };
  }
  m = /^(.+?):(\d+):\s*(?:fatal\s+)?error:\s*(.+)$/.exec(line);
  if (m) {
    const message = m[3]!.trim();
    return {
      errorClass: isModuleResolutionMessage(message) ? "dependency" : "compile",
      message,
      file: m[1]!.trim(),
      line: toInt(m[2]!),
      symbol: symbolFromMessage(message),
      step,
      confidence: 0.88,
      lineIndex,
    };
  }

  // Python traceback frame and exception line.
  m = /^\s*File "(.+?)", line (\d+), in .+$/.exec(line);
  if (m) {
    state.pyFrame = { file: m[1]!.trim(), line: toInt(m[2]!) };
    return null;
  }
  m = /^([A-Za-z_][\w.]*(?:Error|Exception)):\s*(.+)$/.exec(line);
  if (m) {
    const excName = m[1]!;
    const message = m[2]!.trim();
    const candidate: RawCandidate = {
      errorClass: pyClassFor(excName),
      message: `${excName}: ${message}`,
      file: state.pyFrame?.file,
      line: state.pyFrame?.line,
      code: excName.split(".").pop(),
      symbol: symbolFromMessage(message),
      step,
      confidence: 0.85,
      lineIndex,
    };
    state.pyFrame = undefined;
    return candidate;
  }

  // Go test failure.
  m = /^\s*--- FAIL:\s+(\S+)/.exec(line);
  if (m) {
    state.goTest = m[1]!;
    return {
      errorClass: "test",
      message: `Go test ${m[1]} failed`,
      symbol: m[1],
      step,
      confidence: 0.9,
      lineIndex,
    };
  }
  m = /^\s*([^\s:]+\.go):(\d+):\s*(.+)$/.exec(line);
  if (m && state.goTest) {
    return {
      errorClass: "test",
      message: m[3]!.trim(),
      file: m[1]!.trim(),
      line: toInt(m[2]!),
      symbol: state.goTest,
      step,
      confidence: 0.85,
      lineIndex,
    };
  }

  // Cargo test failure blocks.
  m = /^---- (\S+) stdout ----/.exec(line);
  if (m) {
    state.cargoTest = m[1]!;
    return null;
  }
  m = /^thread '([^']+)' panicked at (?:'([^']+)',\s*)?(.+?):(\d+):(\d+):?/.exec(line);
  if (m) {
    const message = (m[2] ?? "panicked").trim();
    return {
      errorClass: state.cargoTest ? "test" : "runtime",
      message,
      file: m[3]!.trim(),
      line: toInt(m[4]!),
      column: toInt(m[5]!),
      symbol: state.cargoTest ?? m[1],
      step,
      confidence: 0.82,
      lineIndex,
    };
  }

  // JavaScript test runner failure header.
  m = /^FAIL\s+(\S+)(?:\s+>\s+(.+))?$/.exec(line);
  if (m) {
    state.testFile = m[1]!.trim();
    return {
      errorClass: "test",
      message: m[2]?.trim() || "Test file failed",
      file: state.testFile,
      symbol: m[2]?.trim(),
      step,
      confidence: 0.9,
      lineIndex,
    };
  }
  m = /^\s*[×✗]\s+(.+)$/.exec(line);
  if (m) {
    return {
      errorClass: "test",
      message: m[1]!.trim(),
      file: state.testFile,
      symbol: m[1]!.trim(),
      step,
      confidence: 0.86,
      lineIndex,
    };
  }
  m = /^\s*●\s+(.+)$/.exec(line);
  if (m) {
    return {
      errorClass: "test",
      message: m[1]!.trim(),
      file: state.testFile,
      symbol: m[1]!.trim(),
      step,
      confidence: 0.84,
      lineIndex,
    };
  }

  // Pytest short summary line.
  m = /^FAILED\s+([^\s:]+)(?:::([^\s]+))?(?:\s+-\s+(.+))?$/.exec(line);
  if (m) {
    const testName = m[2] ?? m[1]!;
    const detail = m[3]?.trim();
    return {
      errorClass: "test",
      message: detail ? `${testName}: ${detail}` : `Test ${testName} failed`,
      file: m[1]!,
      symbol: testName,
      step,
      confidence: 0.9,
      lineIndex,
    };
  }

  // Build / module resolution failures.
  m = /Module not found:\s*Error:\s*Can't resolve '([^']+)'(?:\s+in '([^']+)')?/i.exec(
    line,
  );
  if (m) {
    return {
      errorClass: "dependency",
      message: line.trim(),
      symbol: m[1],
      step,
      confidence: 0.88,
      lineIndex,
    };
  }
  m = /Cannot find module '([^']+)'/.exec(line);
  if (m) {
    return {
      errorClass: "dependency",
      message: line.trim(),
      symbol: m[1],
      step,
      confidence: 0.85,
      lineIndex,
    };
  }
  m = /^npm ERR!\s*(.+)$/.exec(line);
  if (m) {
    const message = m[1]!.trim();
    return {
      errorClass:
        /ERESOLVE|could not resolve dependency|peer dep|no matching version|404 not found/i.test(
          message,
        )
          ? "dependency"
          : "build",
      message,
      step,
      confidence: 0.65,
      lineIndex,
    };
  }
  m = /^(ERR_PNPM_[A-Z0-9_]+):?\s*(.*)$/.exec(line);
  if (m) {
    return {
      errorClass: /FETCH|RESOLVE|NO_MATCHING|PEER/i.test(m[1]!)
        ? "dependency"
        : "build",
      message: `${m[1]}${m[2] ? `: ${m[2].trim()}` : ""}`,
      code: m[1],
      step,
      confidence: 0.68,
      lineIndex,
    };
  }
  m = /^Error:\s*(.+)$/.exec(line);
  if (m) {
    const message = m[1]!.trim();
    return {
      errorClass: isModuleResolutionMessage(message)
        ? "dependency"
        : inferClassFromStep(step),
      message,
      symbol: symbolFromMessage(message),
      step,
      confidence: 0.55,
      lineIndex,
    };
  }

  return null;
}

/**
 * Analyze a raw CI log. Deterministic and offline; never guesses when no
 * recognized failure pattern is present.
 */
export function analyzeCiLog(
  log: string,
  options: AnalyzeOptions = {},
): TriageAnalysis {
  const maxDiagnoses = options.maxDiagnoses ?? DEFAULT_MAX_DIAGNOSES;
  const maxExcerptChars = options.maxExcerptChars ?? DEFAULT_MAX_EXCERPT_CHARS;
  const radius = options.excerptRadius ?? DEFAULT_EXCERPT_RADIUS;

  const lines = cleanLines(log);
  const candidates: RawCandidate[] = [];
  const state: ParseState = {};
  let sawGenericFailure = false;
  let anyRedacted = false;

  const pushCandidate = (candidate: RawCandidate | null): void => {
    if (candidate) candidates.push(candidate);
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trim().length === 0) continue;

    const group = /^##\[group\](.*)$/.exec(line);
    if (group) {
      const name = group[1]!.trim().replace(/^Run\s+/i, "");
      if (name.length > 0) state.step = name;
      continue;
    }
    if (/^##\[(?:endgroup|section)\]/.test(line)) continue;

    const ghError = /^##\[error\](.*)$/.exec(line);
    if (ghError) {
      const body = ghError[1]!.trim();
      if (!body) continue;
      if (/^Process completed with exit code \d+\.?$/i.test(body)) {
        sawGenericFailure = true;
        continue;
      }
      const parsed = parseContent(body, i, state);
      if (parsed) {
        candidates.push(parsed);
      } else {
        candidates.push({
          errorClass: inferClassFromStep(state.step),
          message: body,
          symbol: symbolFromMessage(body),
          step: state.step,
          confidence: 0.58,
          lineIndex: i,
        });
      }
      continue;
    }

    pushCandidate(parseContent(line, i, state));
  }

  const groups = new Map<
    string,
    {
      diagnosis: TriageDiagnosis;
      lineIndexes: number[];
      order: number;
    }
  >();

  for (const candidate of candidates) {
    const message = redactSecrets(candidate.message);
    if (message.redacted) anyRedacted = true;
    const fingerprint = sha256Hex(
      [
        candidate.errorClass,
        candidate.file ?? "",
        candidate.code ?? "",
        normalizeMessage(message.text),
      ].join("|"),
    ).slice(0, 16);
    const existing = groups.get(fingerprint);
    if (existing) {
      existing.diagnosis.occurrences += 1;
      existing.diagnosis.confidence = Math.max(
        existing.diagnosis.confidence,
        candidate.confidence,
      );
      existing.lineIndexes.push(candidate.lineIndex);
      if (!existing.diagnosis.step && candidate.step) {
        existing.diagnosis.step = candidate.step;
      }
      if (existing.diagnosis.file === undefined && candidate.file) {
        existing.diagnosis.file = candidate.file;
      }
      if (existing.diagnosis.line === undefined && candidate.line !== undefined) {
        existing.diagnosis.line = candidate.line;
      }
      if (existing.diagnosis.column === undefined && candidate.column !== undefined) {
        existing.diagnosis.column = candidate.column;
      }
      continue;
    }
    groups.set(fingerprint, {
      order: groups.size,
      lineIndexes: [candidate.lineIndex],
      diagnosis: {
        fingerprint,
        errorClass: candidate.errorClass,
        message: message.text,
        file: candidate.file,
        line: candidate.line,
        column: candidate.column,
        code: candidate.code,
        symbol: candidate.symbol,
        step: candidate.step,
        confidence: candidate.confidence,
        occurrences: 1,
        excerpts: [],
      },
    });
  }

  const allDiagnoses = [...groups.values()].map((group) => {
    const excerpts: string[] = [];
    for (const lineIndex of group.lineIndexes) {
      const start = Math.max(0, lineIndex - radius);
      const end = Math.min(lines.length - 1, lineIndex + radius);
      const snippetRaw = lines.slice(start, end + 1).join("\n").trim();
      if (!snippetRaw) continue;
      const redacted = redactSecrets(snippetRaw);
      if (redacted.redacted) anyRedacted = true;
      const snippet =
        redacted.text.length > maxExcerptChars
          ? `${redacted.text.slice(0, maxExcerptChars)}…`
          : redacted.text;
      if (!excerpts.includes(snippet)) excerpts.push(snippet);
      if (excerpts.length >= 3) break;
    }
    group.diagnosis.excerpts = excerpts;
    return group.diagnosis;
  });

  allDiagnoses.sort((a, b) => {
    if (b.confidence !== a.confidence) return b.confidence - a.confidence;
    if (b.occurrences !== a.occurrences) return b.occurrences - a.occurrences;
    const fileCmp = (a.file ?? "").localeCompare(b.file ?? "");
    if (fileCmp !== 0) return fileCmp;
    return a.fingerprint.localeCompare(b.fingerprint);
  });

  const truncated = Math.max(0, allDiagnoses.length - maxDiagnoses);
  const diagnoses = allDiagnoses.slice(0, Math.max(0, maxDiagnoses));
  const parsedSignals = candidates.length;
  const failingStep =
    diagnoses.find((d) => d.step)?.step ?? state.step ?? undefined;

  if (diagnoses.length === 0) {
    const reason =
      log.trim().length === 0
        ? "empty_log"
        : sawGenericFailure
          ? "failure_marker_without_diagnosable_error"
          : "no_recognized_ci_failure_patterns";
    return {
      status: "unknown",
      summary:
        reason === "empty_log"
          ? "Log is empty; nothing to diagnose."
          : reason === "failure_marker_without_diagnosable_error"
            ? "CI reported a non-zero exit without a diagnosable error line."
            : "No recognized CI failure pattern found; unable to diagnose this log.",
      failingStep,
      diagnoses: [],
      stats: {
        totalLines: lines.length,
        parsedSignals,
        groupedSignals: 0,
        truncatedGroups: 0,
        redacted: anyRedacted,
      },
      reason,
    };
  }

  const top = diagnoses[0]!;
  const where = top.file
    ? `${top.file}${top.line !== undefined ? `:${top.line}` : ""}`
    : top.step
      ? `step "${top.step}"`
      : "log";
  return {
    status: "diagnosed",
    summary: `${diagnoses.length} failure group(s); top: [${top.errorClass}] ${where}: ${top.message}`,
    failingStep,
    diagnoses,
    stats: {
      totalLines: lines.length,
      parsedSignals,
      groupedSignals: allDiagnoses.length,
      truncatedGroups: truncated,
      redacted: anyRedacted,
    },
  };
}
