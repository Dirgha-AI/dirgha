/** Client for Arniko's authenticated asynchronous security-scan API. */

import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { spawn } from "node:child_process";
import { jsonRequest, IntegrationError } from "./http.js";
import type { ConnectorFn } from "../utils/safe-fetch.js";
import type { DnsLookupFn } from "../utils/url-guard.js";

export interface Finding {
  id: string;
  severity: "critical" | "high" | "medium" | "low" | "info";
  title: string;
  file?: string;
  line?: number;
  reason: string;
  tool?: string;
  ruleId?: string;
}

export interface ScanResult {
  passed: boolean;
  findings: Finding[];
  taskId: string;
  status: "completed" | "failed" | "cancelled" | "skipped";
  reason?: string;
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
  }>;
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

      const started = await jsonRequest<ScanStartResponse>({
        baseUrl,
        path: "/api/arniko/scans",
        method: "POST",
        token: bearerToken,
        body: {
          targetType: "repo",
          targetId: abs,
          tools: scanOpts.tools ?? ["opengrep", "trufflehog"],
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
      }));
      const passed = status === "completed" && !findings.some((finding) => finding.severity === "critical" || finding.severity === "high");

      const finalStatus = status as ScanResult["status"];
      return {
        passed,
        findings,
        taskId: started.scanId,
        status: finalStatus,
        ...(finalStatus !== "completed" ? { reason: scanError ?? `Arniko scan ended with status ${finalStatus}.` } : {}),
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
