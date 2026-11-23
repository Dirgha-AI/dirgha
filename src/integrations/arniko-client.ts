/**
 * Arniko security scanner & Decision Delegation Model (DDM) client.
 *
 * Supports:
 * 1. Code/Diff/Path security scans via Arniko's scanner pipeline.
 * 2. Real-time tool-call decision evaluation via Arniko DDM (`/v1/decide` or `/api/evaluate`).
 *    Fails closed with `REFUSE` (`DDM-09`, `source: "sdk_fail_closed"`) if unreachable.
 * 3. Docker-compose bootstrap for local daemon bringing up `~/.dirgha/arniko/`.
 */

import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { spawn } from "node:child_process";
import { jsonRequest, IntegrationError } from "./http.js";

export interface Finding {
  id: string;
  severity: "critical" | "high" | "medium" | "low";
  title: string;
  file?: string;
  line?: number;
  snippet?: string;
  reason: string;
}

export interface ScanResult {
  passed: boolean;
  findings: Finding[];
  maturityScore: number;
  taskId?: string;
  reason?: string;
}

export type ArnikoVerdict = "ALLOW" | "ESCALATE" | "REFUSE";
export type ArnikoToolClass = "read" | "write" | "irreversible";

export interface ArnikoToolCall {
  tool_name: string;
  tool_class?: ArnikoToolClass | string;
  args_summary?: string;
  arguments?: Record<string, unknown>;
  data_features?: string[];
  destination?: {
    jurisdiction: string;
    allowed_residency: string[];
  };
  requester_context?: {
    role?: string;
    purpose?: string;
    approval_status?: "not_requested" | "pending" | "timed_out" | "approved";
  };
  language?: string;
}

export interface ArnikoDecision {
  decision: ArnikoVerdict;
  reason_code: string;
  rationale: string;
  model_version: string;
  source: string;
  tenant_id?: string;
  latency_ms?: number;
}

export class ArnikoDecisionError extends Error {
  readonly verdict: ArnikoDecision;
  constructor(verdict: ArnikoDecision) {
    super(`Arniko ${verdict.decision} (${verdict.reason_code}): ${verdict.rationale}`);
    this.name = "ArnikoDecisionError";
    this.verdict = verdict;
  }
}

export class ArnikoRefusedError extends ArnikoDecisionError {
  constructor(verdict: ArnikoDecision) {
    super(verdict);
    this.name = "ArnikoRefusedError";
  }
}

export class ArnikoEscalationError extends ArnikoDecisionError {
  constructor(verdict: ArnikoDecision) {
    super(verdict);
    this.name = "ArnikoEscalationError";
  }
}

export interface ArnikoClientOptions {
  baseUrl?: string;
  timeoutMs?: number;
  bearerToken?: string;
  failClosed?: boolean;
  allowPrivateFetch?: boolean;
}

export function createArnikoClient(opts: ArnikoClientOptions = {}) {
  const baseUrl =
    opts.baseUrl ?? process.env.DIRGHA_ARNIKO_URL ?? "http://localhost:3010";
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const bearerToken = opts.bearerToken ?? process.env.DIRGHA_ARNIKO_TOKEN;
  const failClosed = opts.failClosed ?? true;
  const allowPrivateFetch = opts.allowPrivateFetch ?? true;

  const client = {
    async isAvailable(): Promise<boolean> {
      try {
        await jsonRequest({ baseUrl, path: "/healthz", timeoutMs: 2000, allowPrivateFetch });
        return true;
      } catch {
        try {
          await jsonRequest({ baseUrl, path: "/api/healthz", timeoutMs: 2000, allowPrivateFetch });
          return true;
        } catch {
          return false;
        }
      }
    },

    async decide(call: ArnikoToolCall): Promise<ArnikoDecision> {
      try {
        return await jsonRequest<ArnikoDecision>({
          baseUrl,
          path: "/v1/decide",
          method: "POST",
          token: bearerToken,
          body: call,
          timeoutMs: Math.min(timeoutMs, 5000),
          allowPrivateFetch,
        });
      } catch (err) {
        if (!failClosed) {
          throw err;
        }
        return {
          decision: "REFUSE",
          reason_code: "DDM-09",
          rationale: `Arniko sidecar unreachable or timed out: ${(err as Error).message}`,
          model_version: "fail_closed",
          source: "sdk_fail_closed",
        };
      }
    },

    guardTool<TArgs, TReturn>(
      meta: {
        toolName: string;
        toolClass?: ArnikoToolClass | string;
        destination?: { jurisdiction: string; allowed_residency: string[] };
      },
      handler: (args: TArgs) => Promise<TReturn>
    ): (args: TArgs) => Promise<TReturn> {
      return async (args: TArgs): Promise<TReturn> => {
        const decision = await client.decide({
          tool_name: meta.toolName,
          tool_class: meta.toolClass,
          arguments: args as unknown as Record<string, unknown>,
          destination: meta.destination ?? { jurisdiction: "LOCAL", allowed_residency: ["LOCAL"] },
        });

        if (decision.decision === "ALLOW") {
          return handler(args);
        }
        if (decision.decision === "ESCALATE") {
          throw new ArnikoEscalationError(decision);
        }
        throw new ArnikoRefusedError(decision);
      };
    },

    async scanCode(code: string, taskId?: string): Promise<ScanResult> {
      return jsonRequest<ScanResult>({
        baseUrl,
        path: "/api/arniko/scans",
        method: "POST",
        token: bearerToken,
        body: {
          tools: ["semgrep", "trufflehog"],
          target: {
            type: "code",
            identifier: taskId ?? "inline",
            metadata: { code },
          },
        },
        timeoutMs,
        allowPrivateFetch,
      });
    },

    async scanPath(
      path: string,
      scanOpts: { tools?: string[] } = {},
    ): Promise<ScanResult> {
      const abs = resolve(path);
      const info = await stat(abs).catch(() => undefined);
      if (!info) throw new IntegrationError(`Path does not exist: ${path}`);
      return jsonRequest<ScanResult>({
        baseUrl,
        path: "/api/arniko/scans",
        method: "POST",
        token: bearerToken,
        body: {
          tools: scanOpts.tools ?? ["semgrep", "trufflehog"],
          target: { type: "path", identifier: abs, metadata: {} },
        },
        timeoutMs,
        allowPrivateFetch,
      });
    },

    async scanDiff(
      diffPath: string,
      diffOpts: { tools?: string[] } = {},
    ): Promise<ScanResult> {
      const diff = await readFile(diffPath, "utf8");
      return jsonRequest<ScanResult>({
        baseUrl,
        path: "/api/arniko/scans",
        method: "POST",
        token: bearerToken,
        body: {
          tools: diffOpts.tools ?? ["semgrep", "trufflehog"],
          target: { type: "diff", identifier: diffPath, metadata: { diff } },
        },
        timeoutMs,
        allowPrivateFetch,
      });
    },

    async bootstrap(
      composePath: string,
    ): Promise<{ started: boolean; message: string }> {
      return new Promise((resolveBootstrap) => {
        const child = spawn(
          "docker",
          ["compose", "-f", composePath, "up", "-d"],
          { stdio: "pipe" },
        );
        const errChunks: Buffer[] = [];
        child.stderr.on("data", (b: Buffer) => errChunks.push(b));
        child.on("error", (err) =>
          resolveBootstrap({ started: false, message: err.message }),
        );
        child.on("exit", (code) =>
          resolveBootstrap({
            started: code === 0,
            message:
              code === 0
                ? "docker compose up -d exited 0"
                : Buffer.concat(
                    errChunks as unknown as readonly Uint8Array[],
                  ).toString("utf8"),
          }),
        );
      });
    },

    summarise(result: ScanResult): string {
      const counts = { critical: 0, high: 0, medium: 0, low: 0 };
      for (const f of result.findings) counts[f.severity]++;
      const verdict = result.passed ? "PASS" : "FAIL";
      return `security: ${verdict} · maturity=${result.maturityScore.toFixed(2)} · C=${counts.critical} H=${counts.high} M=${counts.medium} L=${counts.low}`;
    },
  };

  return client;
}

export type ArnikoClient = ReturnType<typeof createArnikoClient>;
