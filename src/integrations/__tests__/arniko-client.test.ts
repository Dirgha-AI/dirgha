import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createArnikoClient } from "../arniko-client.js";

const originalFetch = globalThis.fetch;
const tempDirs: string[] = [];

function makeRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dirgha-arniko-client-"));
  tempDirs.push(dir);
  return dir;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("ArnikoClient scan integration", () => {
  it("checks availability against the real /health endpoint", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse({ status: "ok" }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const client = createArnikoClient({ baseUrl: "http://127.0.0.1:3010" });

    expect(await client.isAvailable()).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:3010/health",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("starts a repository scan, polls it, and maps real findings", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ scanId: "scan_123", status: "running", message: "Scan started" }))
      .mockResolvedValueOnce(jsonResponse({ scanId: "scan_123", status: "completed" }))
      .mockResolvedValueOnce(
        jsonResponse({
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
            },
          ],
        }),
      );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const client = createArnikoClient({
      baseUrl: "http://127.0.0.1:3010",
      bearerToken: "test-token",
      projectId: "project_1",
      pollIntervalMs: 1,
    });

    const result = await client.scanPath(makeRepo());

    expect(result).toMatchObject({
      passed: false,
      taskId: "scan_123",
      status: "completed",
      findings: [
        {
          id: "generic-api-key",
          severity: "high",
          reason: "A token is present in source.",
          tool: "trufflehog",
        },
      ],
    });
    expect(fetchMock.mock.calls[0][0]).toBe("http://127.0.0.1:3010/api/arniko/scans");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
      targetType: "repo",
      projectId: "project_1",
      tools: ["opengrep", "trufflehog"],
    });
    expect(fetchMock.mock.calls[1][0]).toBe("http://127.0.0.1:3010/api/arniko/scans/scan_123");
    expect(fetchMock.mock.calls[2][0]).toBe("http://127.0.0.1:3010/api/arniko/scans/scan_123/findings");
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe("Bearer test-token");
  });

  it("passes a completed scan with no critical or high findings", async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ scanId: "scan_clean", status: "completed" }))
      .mockResolvedValueOnce(jsonResponse({ scanId: "scan_clean", status: "completed", findings: [] })) as unknown as typeof fetch;

    const result = await createArnikoClient({ baseUrl: "http://127.0.0.1:3010", pollIntervalMs: 1 }).scanPath(makeRepo());
    expect(result.passed).toBe(true);
  });

  it("does not bypass private-network validation for remote Arniko URLs", async () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const client = createArnikoClient({ baseUrl: "http://192.168.1.20:3010" });

    expect(await client.isAvailable()).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("summarises scan findings without inventing a maturity score", () => {
    const client = createArnikoClient();
    const summary = client.summarise({
      passed: false,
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
