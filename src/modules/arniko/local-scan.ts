/**
 * Local Arniko scan engine — the single execution path behind the module.
 *
 * This file replaces the retired `src/security/arniko-bridge.ts` (lane L4,
 * 10 Dec 2026): there is now one scan engine, owned by the arniko module,
 * and the CLI, tests, and module backends all consume it from here.
 *
 * Honesty rules enforced here:
 * - A scanner binary that is not installed is `skipped_cli_missing` with
 *   zero findings — never a fabricated pass.
 * - Malformed scanner output (non-JSON where JSON is required, wrong
 *   shape) is an `error` result, never an silently-empty finding list.
 * - Every completed scanner records its version: the built-in scanner's
 *   version is the package version, external scanners are probed with
 *   `--version`. A failed probe records `null` loudly in the detail.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { scanDirectoryForSecrets } from "../../security/builtin-secret-scanner.js";
import type {
  ArnikoBackend,
  ArnikoFindingsDocument,
  ArnikoScannerEntry,
} from "./index.js";
import {
  ARNIKO_BUILTIN_SCANNER_VERSION,
  ARNIKO_SCAN_PROFILES,
  dirghaPackageVersion,
  type ArnikoLocalScannerName,
} from "./scan-profile.js";

const execFileAsync = promisify(execFile);

export type ArnikoScannerName = ArnikoLocalScannerName;

export type ArnikoSeverity = "error" | "warning" | "note";

/** Finding states mirroring the external `arniko.findings/2` contract. */
export type ArnikoFindingState =
  | "exploitable"
  | "reachable"
  | "present"
  | "unreachable"
  | "not_applicable"
  | "unknown";

export interface ArnikoFinding {
  scanner: ArnikoScannerName;
  ruleId: string;
  message: string;
  severity: ArnikoSeverity;
  file?: string;
  line?: number;
  /**
   * Local scanners report presence, not reachability: no code path was
   * walked, so the honest state is `present` supported by the scanner's
   * own output, with an explicit `null` path (no code-path claim).
   */
  state: "present";
  stateSupport: { kind: "scanner_output"; ref: string };
  path: null;
}

export interface ScannerExecutionResult {
  scanner: ArnikoScannerName;
  status: "completed" | "skipped_cli_missing" | "error";
  findings: ArnikoFinding[];
  detail: string;
  /** Scanner version when known; null only when it could not be obtained. */
  version: string | null;
  /** True when the scanner ran but its output could not be parsed. */
  malformed?: boolean;
  /** Files the built-in scanner actually read (coverage census input). */
  filesScanned?: number;
}

export interface ArnikoScanReport {
  targetDir: string;
  generatedAt: string;
  scannersRequested: ArnikoScannerName[];
  results: ScannerExecutionResult[];
  totalFindings: number;
  executedCount: number;
  skippedCount: number;
  failedCount: number;
}

export interface ScannerCommandRunner {
  run(
    bin: string,
    args: string[],
    cwd: string,
  ): Promise<{ exitCode: number; stdout: string; stderr: string; notFound?: boolean }>;
}

const defaultRunner: ScannerCommandRunner = {
  async run(bin, args, cwd) {
    try {
      const { stdout, stderr } = await execFileAsync(bin, args, {
        cwd,
        timeout: 60_000,
        maxBuffer: 10 * 1024 * 1024,
      });
      return { exitCode: 0, stdout: String(stdout), stderr: String(stderr) };
    } catch (err: unknown) {
      const e = err as {
        code?: string | number;
        stdout?: string;
        stderr?: string;
        message?: string;
      };
      if (e.code === "ENOENT") {
        return { exitCode: 127, stdout: "", stderr: "ENOENT", notFound: true };
      }
      return {
        exitCode: typeof e.code === "number" ? e.code : 1,
        stdout: String(e.stdout ?? ""),
        stderr: String(e.stderr ?? e.message ?? ""),
      };
    }
  },
};

class MalformedScannerOutput extends Error {}

function presentFinding(finding: Omit<ArnikoFinding, "state" | "stateSupport" | "path">): ArnikoFinding {
  return {
    ...finding,
    state: "present",
    stateSupport: { kind: "scanner_output", ref: finding.scanner },
    path: null,
  };
}

function parseGitleaksOutput(stdout: string): ArnikoFinding[] {
  const trimmed = stdout.trim();
  // gitleaks prints `null` (or nothing) when no leaks are found.
  if (!trimmed || trimmed === "null" || trimmed === "[]") return [];
  let arr: unknown;
  try {
    arr = JSON.parse(trimmed);
  } catch {
    throw new MalformedScannerOutput("gitleaks output is not valid JSON");
  }
  if (!Array.isArray(arr)) {
    throw new MalformedScannerOutput("gitleaks output is not a JSON array");
  }
  return arr.map((item) => {
    const rec = (item ?? {}) as Record<string, unknown>;
    return presentFinding({
      scanner: "gitleaks",
      ruleId: String(rec.RuleID ?? "gitleaks-secret"),
      message: String(rec.Description ?? "Secret detected by gitleaks"),
      severity: "error",
      file: typeof rec.File === "string" ? rec.File : undefined,
      line: typeof rec.StartLine === "number" ? rec.StartLine : undefined,
    });
  });
}

function parseSemgrepOutput(stdout: string): ArnikoFinding[] {
  const trimmed = stdout.trim();
  if (!trimmed) throw new MalformedScannerOutput("semgrep produced no JSON output");
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new MalformedScannerOutput("semgrep output is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new MalformedScannerOutput("semgrep output is not a JSON object");
  }
  const results = (parsed as { results?: unknown }).results ?? [];
  if (!Array.isArray(results)) {
    throw new MalformedScannerOutput("semgrep results is not an array");
  }
  return results.map((r) => {
    const rec = (r ?? {}) as Record<string, unknown>;
    const extra = (rec.extra ?? {}) as Record<string, unknown>;
    const start = (rec.start ?? {}) as Record<string, unknown>;
    const rawSev = String(extra.severity ?? "WARNING").toUpperCase();
    const severity: ArnikoSeverity =
      rawSev === "ERROR" ? "error" : rawSev === "INFO" ? "note" : "warning";
    return presentFinding({
      scanner: "semgrep",
      ruleId: String(rec.check_id ?? "semgrep-rule"),
      message: String(extra.message ?? "Semgrep finding"),
      severity,
      file: typeof rec.path === "string" ? rec.path : undefined,
      line: typeof start.line === "number" ? start.line : undefined,
    });
  });
}

function parseTrivyOutput(stdout: string): ArnikoFinding[] {
  const trimmed = stdout.trim();
  if (!trimmed) throw new MalformedScannerOutput("trivy produced no JSON output");
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new MalformedScannerOutput("trivy output is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new MalformedScannerOutput("trivy output is not a JSON object");
  }
  const results = (parsed as { Results?: unknown }).Results ?? [];
  if (!Array.isArray(results)) {
    throw new MalformedScannerOutput("trivy Results is not an array");
  }
  const findings: ArnikoFinding[] = [];
  for (const target of results) {
    const rec = (target ?? {}) as Record<string, unknown>;
    const vulns = rec.Vulnerabilities ?? [];
    if (!Array.isArray(vulns)) {
      throw new MalformedScannerOutput("trivy Vulnerabilities is not an array");
    }
    for (const v of vulns) {
      const vuln = (v ?? {}) as Record<string, unknown>;
      const rawSev = String(vuln.Severity ?? "MEDIUM").toUpperCase();
      const severity: ArnikoSeverity =
        rawSev === "CRITICAL" || rawSev === "HIGH"
          ? "error"
          : rawSev === "LOW"
            ? "note"
            : "warning";
      findings.push(
        presentFinding({
          scanner: "trivy",
          ruleId: String(vuln.VulnerabilityID ?? "trivy-vuln"),
          message: String(vuln.Title ?? vuln.PkgName ?? "Trivy vulnerability finding"),
          severity,
          file: typeof rec.Target === "string" ? rec.Target : undefined,
        }),
      );
    }
  }
  return findings;
}

/**
 * Best-effort `<bin> --version` probe. Returns the first line when it looks
 * like a version banner; JSON payloads echoed by test doubles and empty
 * output are rejected so a version is never fabricated from scan output.
 */
async function probeScannerVersion(
  bin: string,
  targetDir: string,
  runner: ScannerCommandRunner,
): Promise<string | null> {
  try {
    const res = await runner.run(bin, ["--version"], targetDir);
    if (res.notFound || res.exitCode !== 0) return null;
    const firstLine = res.stdout.split(/\r?\n/)[0]?.trim() ?? "";
    if (!firstLine || firstLine.length > 200) return null;
    if (firstLine.startsWith("{") || firstLine.startsWith("[")) return null;
    return firstLine;
  } catch {
    return null;
  }
}

async function runSingleScanner(
  scanner: ArnikoScannerName,
  targetDir: string,
  runner: ScannerCommandRunner,
): Promise<ScannerExecutionResult> {
  if (scanner === "dirgha-builtin-secrets") {
    const { filesScanned, findings } = scanDirectoryForSecrets(targetDir);
    return {
      scanner: "dirgha-builtin-secrets",
      status: "completed",
      findings: findings.map((f) =>
        presentFinding({
          scanner: "dirgha-builtin-secrets",
          ruleId: f.ruleId,
          message: f.message,
          severity: f.severity,
          file: f.file,
          line: f.line,
        }),
      ),
      detail: `dirgha-builtin-secrets scanned ${filesScanned} file(s) (${findings.length} finding(s))`,
      version: ARNIKO_BUILTIN_SCANNER_VERSION,
      filesScanned,
    };
  }

  let bin: string;
  let args: string[];

  switch (scanner) {
    case "gitleaks":
      bin = "gitleaks";
      args = ["detect", "--no-git", "--source", targetDir, "--report-format", "json", "--report-path", "-"];
      break;
    case "semgrep":
      bin = "semgrep";
      args = ["scan", "--config", "auto", "--json", "--quiet", targetDir];
      break;
    case "trivy":
      bin = "trivy";
      args = ["fs", "--format", "json", "--quiet", targetDir];
      break;
  }

  const res = await runner.run(bin, args, targetDir);
  if (res.notFound) {
    return {
      scanner,
      status: "skipped_cli_missing",
      findings: [],
      detail: `${bin} CLI not found on PATH; install ${bin} to enable real ${scanner} scanning`,
      version: null,
    };
  }

  let findings: ArnikoFinding[];
  try {
    if (scanner === "gitleaks") findings = parseGitleaksOutput(res.stdout);
    else if (scanner === "semgrep") findings = parseSemgrepOutput(res.stdout);
    else findings = parseTrivyOutput(res.stdout);
  } catch (err) {
    if (err instanceof MalformedScannerOutput) {
      return {
        scanner,
        status: "error",
        findings: [],
        detail: `malformed scanner output from ${bin}: ${err.message}`,
        version: null,
        malformed: true,
      };
    }
    throw err;
  }

  // gitleaks exits 1 when leaks are found; semgrep/trivy exit 0 or 1 with JSON stdout
  if (res.exitCode !== 0 && findings.length === 0 && res.stdout.trim() === "") {
    return {
      scanner,
      status: "error",
      findings: [],
      detail: `${bin} exited with code ${res.exitCode}: ${res.stderr.slice(0, 200)}`,
      version: null,
    };
  }

  const version = await probeScannerVersion(bin, targetDir, runner);
  return {
    scanner,
    status: "completed",
    findings,
    detail:
      `${bin} completed (${findings.length} finding(s))` +
      (version ? "" : "; version probe unavailable (recorded as null)"),
    version,
  };
}

/**
 * Run the local profile (or an explicit scanner subset) against a target
 * directory. The default scanner set comes from the single profile
 * definition in `scan-profile.ts`, never from a list local to this file.
 */
export async function runArnikoScan(opts: {
  targetDir: string;
  scanners?: ArnikoScannerName[];
  runner?: ScannerCommandRunner;
}): Promise<ArnikoScanReport> {
  const targetDir = resolve(opts.targetDir);
  const scanners: ArnikoScannerName[] =
    opts.scanners && opts.scanners.length > 0
      ? opts.scanners
      : [...ARNIKO_SCAN_PROFILES.local.scanners];
  const runner = opts.runner ?? defaultRunner;

  const results: ScannerExecutionResult[] = [];
  for (const s of scanners) {
    results.push(await runSingleScanner(s, targetDir, runner));
  }

  const totalFindings = results.reduce((acc, r) => acc + r.findings.length, 0);
  const executedCount = results.filter((r) => r.status === "completed").length;
  const skippedCount = results.filter((r) => r.status === "skipped_cli_missing").length;
  const failedCount = results.filter((r) => r.status === "error").length;

  return {
    targetDir,
    generatedAt: new Date().toISOString(),
    scannersRequested: scanners,
    results,
    totalFindings,
    executedCount,
    skippedCount,
    failedCount,
  };
}

/**
 * Convert a local scan report into the canonical `arniko.findings/2`
 * document the module adapter validates. Scanner versions, coverage
 * counts, skipped/failed scanners, and the file census are all carried
 * through; findings keep their explicit `present` state with `path: null`
 * (local scanners make no reachability claim), so nothing is downgraded
 * to `unknown` and nothing skipped reads as clean.
 */
export function scanReportToFindingsDocument(
  report: ArnikoScanReport,
  opts: { profile?: string } = {},
): ArnikoFindingsDocument {
  const scanners: ArnikoScannerEntry[] = report.results.map((r) => {
    const base = {
      id: r.scanner,
      version: r.version,
      findings: r.findings.length,
      durationMs: null,
    };
    if (r.status === "completed") {
      return { ...base, status: "completed" as const, skipReason: null, failureKind: null, reason: null };
    }
    if (r.status === "skipped_cli_missing") {
      return {
        ...base,
        status: "skipped" as const,
        skipReason: "cli_missing",
        failureKind: null,
        reason: r.detail,
      };
    }
    return {
      ...base,
      status: "failed" as const,
      skipReason: null,
      failureKind: r.malformed ? "malformed_output" : "scanner_error",
      reason: r.detail,
    };
  });

  const skippedScanners = scanners.filter((s) => s.status === "skipped").map((s) => s.id);
  const failedScanners = scanners.filter((s) => s.status === "failed").map((s) => s.id);
  const findings = report.results.flatMap((r) => r.findings);
  const builtin = report.results.find((r) => r.scanner === "dirgha-builtin-secrets");

  const bySeverity: Record<string, number> = { error: 0, warning: 0, note: 0 };
  const byScanner: Record<string, number> = {};
  for (const f of findings) {
    bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
    byScanner[f.scanner] = (byScanner[f.scanner] ?? 0) + 1;
  }

  return {
    schema: "arniko.findings/2",
    profile: opts.profile ?? "local",
    targetDir: report.targetDir,
    generatedAt: report.generatedAt,
    scanners,
    coverage: {
      requested: scanners.length,
      completed: scanners.filter((s) => s.status === "completed").length,
      skipped: skippedScanners.length,
      failed: failedScanners.length,
      skippedScanners,
      failedScanners,
      notLocated: findings.filter((f) => !f.file).length,
      analysis: null,
    },
    findings,
    summary: { total: findings.length, bySeverity, byScanner },
    states: findings.length > 0 ? { present: findings.length } : {},
    census: {
      filesScannedByBuiltinSecrets:
        builtin && typeof builtin.filesScanned === "number" ? builtin.filesScanned : null,
    },
  };
}

/**
 * Module backend that runs the local scan engine on demand. This is the
 * wiring that makes the module adapter a first-class path: a host action
 * fetches evidence produced by the same engine the CLI uses.
 */
export function createLocalArnikoBackend(opts: {
  targetDir: string;
  scanners?: ArnikoScannerName[];
  runner?: ScannerCommandRunner;
  profile?: string;
}): ArnikoBackend {
  return {
    getEvidence: async () => {
      const report = await runArnikoScan({
        targetDir: opts.targetDir,
        ...(opts.scanners ? { scanners: opts.scanners } : {}),
        ...(opts.runner ? { runner: opts.runner } : {}),
      });
      return scanReportToFindingsDocument(report, {
        profile: opts.profile ?? "local",
      });
    },
  };
}

/**
 * Convert an ArnikoScanReport into a standards-compliant OASIS SARIF v2.1.0 document
 * compatible with GitHub Code Scanning, GitLab Security, and Azure DevOps.
 * The driver version is the live package version — never a hardcoded literal.
 */
export function toSarifV210(report: ArnikoScanReport): Record<string, unknown> {
  const runs = report.results.map((r) => ({
    tool: {
      driver: {
        name: `dirgha-arniko/${r.scanner}`,
        informationUri: "https://github.com/Dirgha-AI/arniko",
        version: dirghaPackageVersion(),
      },
    },
    invocations: [
      {
        // A scanner that never ran (CLI missing) or errored did not succeed;
        // claiming otherwise lets a consumer read "no findings" as clean.
        executionSuccessful: r.status === "completed",
        properties: {
          status: r.status,
          detail: r.detail,
          scannerVersion: r.version,
          malformed: r.malformed ?? false,
        },
      },
    ],
    results: r.findings.map((f) => ({
      ruleId: f.ruleId,
      level: f.severity,
      message: { text: f.message },
      ...(f.file
        ? {
            locations: [
              {
                physicalLocation: {
                  artifactLocation: { uri: f.file },
                  ...(f.line ? { region: { startLine: f.line } } : {}),
                },
              },
            ],
          }
        : {}),
    })),
  }));

  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs,
  };
}
