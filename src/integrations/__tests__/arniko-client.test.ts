import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createArnikoClient } from "../arniko-client.js";
import type { ConnectorFn, ConnectorRequest } from "../../utils/safe-fetch.js";

const tempDirs: string[] = [];

function makeRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dirgha-arniko-client-"));
  tempDirs.push(dir);
  return dir;
}

/** A connector that returns canned responses in order and records each dial. */
function connectorQueue(
  responses: Array<{ status: number; body: unknown; headers?: Record<string, string> }>,
) {
  const calls: ConnectorRequest[] = [];
  let index = 0;
  const connector: ConnectorFn = async (req) => {
    calls.push(req);
    const response = responses[Math.min(index, responses.length - 1)];
    index += 1;
    return {
      status: response.status,
      headers: { "content-type": "application/json", ...(response.headers ?? {}) },
      body: Buffer.from(typeof response.body === "string" ? response.body : JSON.stringify(response.body)),
    };
  };
  return { connector, calls };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("ArnikoClient scan integration", () => {
  it("checks availability against the pinned /health endpoint", async () => {
    const { connector, calls } = connectorQueue([{ status: 200, body: { status: "ok" } }]);
    const client = createArnikoClient({ baseUrl: "http://127.0.0.1:3010", connector });

    expect(await client.isAvailable()).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].url.toString()).toBe("http://127.0.0.1:3010/health");
    expect(calls[0].method).toBe("GET");
    // The socket is pinned to the loopback literal the policy allowed.
    expect(calls[0].address).toEqual({ address: "127.0.0.1", family: 4 });
  });

  it("starts a repository scan, polls it, and maps real findings", async () => {
    const { connector, calls } = connectorQueue([
      { status: 200, body: { scanId: "scan_123", status: "running", message: "Scan started" } },
      { status: 200, body: { scanId: "scan_123", status: "completed" } },
      {
        status: 200,
        body: {
          scanId: "scan_123",
          status: "completed",
          findings: [
            {
              tool: "trufflehog",
              severity: "high",
              title: "Credential detected",
              description: "A token is present in source.",
              file: ".env.example",
              line: 4,
              ruleId: "generic-api-key",
              state: "present",
            },
          ],
          scanners: [
            { tool: "opengrep", version: "1.0.0", status: "completed", findings: 0 },
            { tool: "trufflehog", version: "3.0.0", status: "completed", findings: 1 },
            { tool: "trivy", version: "0.50.0", status: "completed", findings: 0 },
            { tool: "bandit", version: "1.8.0", status: "completed", findings: 0 },
            { tool: "betterleaks", version: "0.2.0", status: "completed", findings: 0 },
          ],
          summary: { total: 1, bySeverity: { high: 1 }, byTool: { trufflehog: 1 } },
        },
      },
    ]);
    const client = createArnikoClient({
      baseUrl: "http://127.0.0.1:3010",
      bearerToken: "test-token",
      projectId: "project_1",
      pollIntervalMs: 1,
      connector,
    });

    const result = await client.scanPath(makeRepo());

    expect(result).toMatchObject({
      passed: false,
      coverageComplete: true,
      taskId: "scan_123",
      status: "completed",
      findings: [
        {
          id: "generic-api-key",
          severity: "high",
          reason: "A token is present in source.",
          tool: "trufflehog",
          state: "present",
        },
      ],
    });
    expect(result.scanners).toHaveLength(5);
    expect(result.summary).toMatchObject({ total: 1 });
    expect(calls[0].url.toString()).toBe("http://127.0.0.1:3010/api/arniko/scans");
    expect(JSON.parse(calls[0].body as string)).toMatchObject({
      targetType: "repo",
      projectId: "project_1",
      // Single-definition default: the `service` scan profile.
      tools: ["opengrep", "trufflehog", "trivy", "bandit", "betterleaks"],
    });
    expect(calls[1].url.toString()).toBe("http://127.0.0.1:3010/api/arniko/scans/scan_123");
    expect(calls[2].url.toString()).toBe("http://127.0.0.1:3010/api/arniko/scans/scan_123/findings");
    expect(calls[0].headers.Authorization).toBe("Bearer test-token");
  });

  it("passes a completed scan with no critical or high findings", async () => {
    const { connector } = connectorQueue([
      { status: 200, body: { scanId: "scan_clean", status: "completed" } },
      {
        status: 200,
        body: {
          scanId: "scan_clean",
          status: "completed",
          findings: [],
          scanners: [
            { tool: "opengrep", version: "1.0.0", status: "completed", findings: 0 },
            { tool: "trivy", version: "0.50.0", status: "completed", findings: 0 },
          ],
        },
      },
    ]);

    const result = await createArnikoClient({
      baseUrl: "http://127.0.0.1:3010",
      pollIntervalMs: 1,
      connector,
    }).scanPath(makeRepo());
    expect(result.passed).toBe(true);
    expect(result.coverageComplete).toBe(true);
  });

  it("never reports clean-from-missing: no scanner census means not passed", async () => {
    const { connector } = connectorQueue([
      { status: 200, body: { scanId: "scan_nocensus", status: "completed" } },
      { status: 200, body: { scanId: "scan_nocensus", status: "completed", findings: [] } },
    ]);

    const result = await createArnikoClient({
      baseUrl: "http://127.0.0.1:3010",
      pollIntervalMs: 1,
      connector,
    }).scanPath(makeRepo());
    expect(result.passed).toBe(false);
    expect(result.coverageComplete).toBe(false);
    expect(result.reason).toContain("no scanner coverage census");
  });

  it("never reports clean when a scanner skipped or failed", async () => {
    const { connector } = connectorQueue([
      { status: 200, body: { scanId: "scan_partial", status: "completed" } },
      {
        status: 200,
        body: {
          scanId: "scan_partial",
          status: "completed",
          findings: [],
          scanners: [
            { tool: "opengrep", version: "1.0.0", status: "completed", findings: 0 },
            { tool: "trivy", version: null, status: "skipped", findings: 0 },
          ],
        },
      },
    ]);

    const result = await createArnikoClient({
      baseUrl: "http://127.0.0.1:3010",
      pollIntervalMs: 1,
      connector,
    }).scanPath(makeRepo());
    expect(result.passed).toBe(false);
    expect(result.coverageComplete).toBe(false);
    expect(result.reason).toContain("trivy:skipped");
  });

  it("preserves reachable state and graph path instead of downgrading them", async () => {
    const graphPath = {
      hops: [
        { file: "src/routes.ts", line: 10 },
        { file: "src/run.ts", line: 42 },
      ],
      sinkConfirmed: true,
      inferredEdges: 0,
    };
    const { connector } = connectorQueue([
      { status: 200, body: { scanId: "scan_reach", status: "completed" } },
      {
        status: 200,
        body: {
          scanId: "scan_reach",
          status: "completed",
          findings: [
            {
              tool: "opengrep",
              severity: "high",
              title: "Command injection",
              description: "User input reaches shell.",
              file: "src/run.ts",
              line: 42,
              ruleId: "shell-injection",
              state: "reachable",
              path: graphPath,
              stateSupport: { kind: "graph_path", ref: "graph:scan_reach" },
            },
          ],
          scanners: [{ tool: "opengrep", version: "1.0.0", status: "completed", findings: 1 }],
        },
      },
    ]);

    const result = await createArnikoClient({
      baseUrl: "http://127.0.0.1:3010",
      pollIntervalMs: 1,
      connector,
    }).scanPath(makeRepo());
    expect(result.findings[0]).toMatchObject({ state: "reachable", path: graphPath });
    expect(result.findings[0]?.stateSupport).toEqual({ kind: "graph_path", ref: "graph:scan_reach" });
  });

  it("does not bypass private-network validation for remote Arniko URLs", async () => {
    const { connector, calls } = connectorQueue([{ status: 200, body: { status: "ok" } }]);
    const client = createArnikoClient({ baseUrl: "http://192.168.1.20:3010", connector });

    expect(await client.isAvailable()).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("summarises scan findings without inventing a maturity score", () => {
    const client = createArnikoClient();
    const summary = client.summarise({
      passed: false,
      coverageComplete: true,
      taskId: "scan_1",
      status: "completed",
      findings: [
        { id: "1", severity: "critical", title: "AWS Key", reason: "Found key" },
        { id: "2", severity: "high", title: "RCE", reason: "Found RCE" },
      ],
    });

    expect(summary).toContain("security: FAIL");
    expect(summary).toContain("status=completed");
    expect(summary).toContain("C=1 H=1 M=0 L=0 I=0");
    expect(summary).not.toContain("maturity");
  });
});
