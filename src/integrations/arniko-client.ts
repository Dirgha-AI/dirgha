/** Client for Arniko's authenticated asynchronous security-scan API. */

import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { spawn } from "node:child_process";
import { jsonRequest, IntegrationError } from "./http.js";
import { resolveArnikoScanProfile } from "../modules/arniko/scan-profile.js";
import type { ConnectorFn } from "../utils/safe-fetch.js";
import type { DnsLookupFn } from "../utils/url-guard.js";

/**
 * One scanner row as reported by the Arniko service. Preserved verbatim so
 * coverage (which scanners ran, their versions, which skipped/failed) is
 * never dropped on the way into Dirgha evidence.
 */
export interface ArnikoServiceScannerReport {
  tool?: string;
  id?: string;
  version?: string | null;
  status?: string;
  findings?: number;
  [key: string]: unknown;
}

export interface Finding {
  id: string;
  severity: "critical" | "high" | "medium" | "low" | "info";
  title: string;
  file?: string;
  line?: number;
  reason: string;
  tool?: string;
  ruleId?: string;
  /**
   * Analysis state reported by the service (`present`, `reachable`, …).
   * Preserved as-is: a `reachable` finding must never be flattened into
   * an unqualified finding an evidence consumer reads as `unknown`.
   */
  state?: string;
  /** Recorded graph path when the service provides one; preserved verbatim. */
  path?: unknown;
  /** State support (how the state was established); preserved verbatim. */
  stateSupport?: unknown;
}

export interface ScanResult {
  passed: boolean;
  findings: Finding[];
  taskId: string;
  status: "completed" | "failed" | "cancelled" | "skipped";
  reason?: string;
  /** Scanner census from the service, when reported. */
  scanners?: ArnikoServiceScannerReport[];
  summary?: ScanFindingsResponseSummary;
  /**
   * True only when the service reported a scanner census and every
   * reported scanner completed. `passed` requires this: a scan with no
   * reported coverage, or any skipped/failed scanner, is never clean.
   */
  coverageComplete: boolean;
}

interface ScanStartResponse {
  scanId: string;
  status: string;
  message?: string;
}

interface ScanStatusResponse {
  scanId: string;
  status: string;
  error?: string;
}

interface ScanFindingsResponseSummary {
  total?: number;
  bySeverity?: Record<string, number>;
  byTool?: Record<string, number>;
  [key: string]: unknown;
}

interface ScanFindingsResponse {
  scanId: string;
  status: string;
  findings: Array<{
    tool?: string;
    severity: Finding["severity"];
    title: string;
    description?: string;
    file?: string;
    line?: number;
    ruleId?: string;
    state?: string;
    path?: unknown;
    stateSupport?: unknown;
  }>;
  scanners?: ArnikoServiceScannerReport[];
  summary?: ScanFindingsResponseSummary;
}

export interface ArnikoClientOptions {
  baseUrl?: string;
  timeoutMs?: number;
  bearerToken?: string;
  allowPrivateFetch?: boolean;
  projectId?: string;
  pollIntervalMs?: number;
  /** Injected connector (tests). Defaults to a real pinned http/https dial. */
  connector?: ConnectorFn;
  /** Injected DNS resolver (tests). */
  lookupFn?: DnsLookupFn;
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const hostname = new URL(rawUrl).hostname.toLowerCase();
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
  } catch {
    return false;
  }
}

export function createArnikoClient(opts: ArnikoClientOptions = {}) {
  const baseUrl = opts.baseUrl ?? process.env.DIRGHA_ARNIKO_URL ?? "http://localhost:3010";
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const bearerToken = opts.bearerToken ?? process.env.DIRGHA_ARNIKO_TOKEN;
  const allowPrivateFetch = opts.allowPrivateFetch ?? isLoopbackUrl(baseUrl);
  const projectId = opts.projectId ?? process.env.DIRGHA_ARNIKO_PROJECT_ID;
  const pollIntervalMs = opts.pollIntervalMs ?? 1_000;
  // Forward the injectable transport seam to every request.
  const transport = {
    ...(opts.connector ? { connector: opts.connector } : {}),
    ...(opts.lookupFn ? { lookupFn: opts.lookupFn } : {}),
  };

  const client = {
    async isAvailable(): Promise<boolean> {
      try {
        await jsonRequest({ baseUrl, path: "/health", timeoutMs: 2000, allowPrivateFetch, ...transport });
        return true;
      } catch {
        return false;
      }
    },

    async scanPath(
      path: string,
      scanOpts: { tools?: string[] } = {},
    ): Promise<ScanResult> {
      const abs = resolve(path);
      const info = await stat(abs).catch(() => undefined);
      if (!info?.isDirectory()) throw new IntegrationError(`Repository path does not exist or is not a directory: ${path}`);

      // Default tool set from the single scan-profile definition (the
      // `service` profile mirrors the service's own DEFAULT_TOOLS), never
      // a list hardcoded in this client.
      const serviceProfile = resolveArnikoScanProfile("service");
      const defaultTools = serviceProfile && "tools" in serviceProfile ? [...serviceProfile.tools] : [];
      const started = await jsonRequest<ScanStartResponse>({
        baseUrl,
        path: "/api/arniko/scans",
        method: "POST",
        token: bearerToken,
        body: {
          targetType: "repo",
          targetId: abs,
          tools: scanOpts.tools ?? defaultTools,
          ...(projectId ? { projectId } : {}),
        },
        timeoutMs,
        allowPrivateFetch,
        ...transport,
      });
      if (typeof started.scanId !== "string" || !started.scanId) {
        throw new IntegrationError("Arniko returned no scan ID.");
      }

      const deadline = Date.now() + timeoutMs;
      let status = started.status;
      let scanError = started.message;
      while (status === "pending" || status === "running" || !status) {
        if (Date.now() >= deadline) throw new IntegrationError(`Arniko scan ${started.scanId} timed out.`);
        await new Promise((resolvePoll) => setTimeout(resolvePoll, pollIntervalMs));
        const current = await jsonRequest<ScanStatusResponse>({
          baseUrl,
          path: `/api/arniko/scans/${encodeURIComponent(started.scanId)}`,
          token: bearerToken,
          timeoutMs: Math.min(timeoutMs, 10_000),
          allowPrivateFetch,
          ...transport,
        });
        status = current.status;
        scanError = current.error;
      }

      if (!["completed", "failed", "cancelled", "skipped"].includes(status)) {
        throw new IntegrationError(`Arniko returned unsupported scan status '${status}'.`);
      }

      const result = await jsonRequest<ScanFindingsResponse>({
        baseUrl,
        path: `/api/arniko/scans/${encodeURIComponent(started.scanId)}/findings`,
        token: bearerToken,
        timeoutMs,
        allowPrivateFetch,
        ...transport,
      });
      const findings = result.findings.map((finding, index) => ({
        id: finding.ruleId ?? `${started.scanId}-${index + 1}`,
        severity: finding.severity,
        title: finding.title,
        file: finding.file,
        line: finding.line,
        reason: finding.description ?? finding.title,
        tool: finding.tool,
        ruleId: finding.ruleId,
        // Preserve the analysis verdict and any recorded graph path —
        // lane L4 found this mapping previously dropped both, which
        // downgraded reachable findings to unqualified ones downstream.
        ...(finding.state !== undefined ? { state: finding.state } : {}),
        ...(finding.path !== undefined ? { path: finding.path } : {}),
        ...(finding.stateSupport !== undefined ? { stateSupport: finding.stateSupport } : {}),
      }));

      // Never clean-from-missing: a pass needs the service's scanner
      // census to show every scanner completed. Absent census or any
      // skipped/failed scanner means coverage is unproven — not passed.
      const scanners = Array.isArray(result.scanners) ? result.scanners : undefined;
      const coverageComplete =
        scanners !== undefined &&
        scanners.length > 0 &&
        scanners.every((s) => s.status === "completed");
      const hasBlockingFinding = findings.some(
        (finding) => finding.severity === "critical" || finding.severity === "high",
      );
      const passed = status === "completed" && coverageComplete && !hasBlockingFinding;

      const finalStatus = status as ScanResult["status"];
      let coverageReason: string | undefined;
      if (finalStatus === "completed" && !coverageComplete) {
        coverageReason =
          scanners === undefined || scanners.length === 0
            ? "Arniko scan completed but reported no scanner coverage census; the target is not proven clean."
            : `Arniko scan completed with incomplete scanner coverage (${scanners
                .filter((s) => s.status !== "completed")
                .map((s) => `${s.tool ?? s.id ?? "unknown"}:${s.status ?? "unknown"}`)
                .join(", ")}); the target is not proven clean.`;
      }
      return {
        passed,
        findings,
        taskId: started.scanId,
        status: finalStatus,
        coverageComplete,
        ...(scanners !== undefined ? { scanners } : {}),
        ...(result.summary !== undefined ? { summary: result.summary } : {}),
        ...(finalStatus !== "completed"
          ? { reason: scanError ?? `Arniko scan ended with status ${finalStatus}.` }
          : coverageReason
            ? { reason: coverageReason }
            : {}),
      };
    },

    async bootstrap(
      composePath: string,
    ): Promise<{ started: boolean; message: string }> {
      return new Promise((resolveBootstrap) => {
        const child = spawn("docker", ["compose", "-f", composePath, "up", "-d"], { stdio: "pipe" });
        const errChunks: Buffer[] = [];
        child.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
        child.on("error", (error) => resolveBootstrap({ started: false, message: error.message }));
        child.on("exit", (code) =>
          resolveBootstrap({
            started: code === 0,
            message:
              code === 0
                ? "docker compose up -d exited 0"
                : Buffer.concat(errChunks as unknown as readonly Uint8Array[]).toString("utf8"),
          }),
        );
      });
    },

    summarise(result: ScanResult): string {
      const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
      for (const finding of result.findings) counts[finding.severity]++;
      const verdict = result.passed ? "PASS" : "FAIL";
      return `security: ${verdict} · status=${result.status} · C=${counts.critical} H=${counts.high} M=${counts.medium} L=${counts.low} I=${counts.info}`;
    },
  };

  return client;
}

export type ArnikoClient = ReturnType<typeof createArnikoClient>;
