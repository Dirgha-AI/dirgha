/**
 * Arniko evidence slice: ingest the real sample artifacts shipped in
 * `dirgha-web/public/samples` plus synthetic arniko/OpenVEX/CSAF documents that
 * mirror those formats, and read them back with the evidence bundle.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { newId, randomToken, sha256Hex } from "../src/lib/crypto.ts";
import { api, startTestServer, type TestServer } from "./support.ts";

const FIXTURE_SAMPLES = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "samples");
const SAMPLE_DIR =
  process.env.DIRGHA_SAMPLES_DIR?.trim() ||
  (existsSync(join(FIXTURE_SAMPLES, "sample-arniko.sarif"))
    ? FIXTURE_SAMPLES
    : existsSync("/opt/dirgha-web/public/samples")
      ? "/opt/dirgha-web/public/samples"
      : "D:/Projects/Public/release/suite-launch-2026-11-28/dirgha-web/public/samples");

interface Seeded {
  workspaceId: string;
  cookie: string;
  csrf: string;
}

async function seed(server: TestServer): Promise<Seeded> {
  const now = new Date().toISOString();
  const user = server.repo.createUser({
    id: newId("usr"),
    email: `${randomToken(6).toLowerCase()}@example.test`,
    name: "Scan Tester",
    passwordHash: "not-used-in-this-slice",
    createdAt: now,
  });
  const workspace = server.repo.createWorkspace({
    id: newId("wsp"),
    name: "Evidence workspace",
    slug: `evidence-${randomToken(6).toLowerCase()}`,
    createdBy: user.id,
    createdAt: now,
  });
  const sessionToken = randomToken(24);
  const csrf = randomToken(16);
  server.repo.createSession({
    id: newId("sess"),
    userId: user.id,
    tokenHash: sha256Hex(sessionToken),
    csrfHash: sha256Hex(csrf),
    createdAt: now,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  return {
    workspaceId: workspace.id,
    cookie: `dirgha_session=${sessionToken}; dirgha_csrf=${csrf}`,
    csrf,
  };
}

function sample(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(SAMPLE_DIR, name), "utf8")) as Record<string, unknown>;
}

type IngestedScan = {
  id: string;
  kind: string;
  tool: string;
  toolVersion: string | null;
  target: string | null;
  findingCount: number;
  states: Record<string, Array<Record<string, unknown>>>;
  coverage: {
    requested: number;
    completed: number;
    ran: string[];
    skipped: string[];
    failed: string[];
    notes: string[];
  };
  evidence: { bundle: Record<string, unknown> };
};

test("ingests the real Arniko SARIF and auto-detects the format", async () => {
  const server = await startTestServer();
  try {
    const { workspaceId, cookie, csrf } = await seed(server);
    const response = await api<{ scan: IngestedScan }>(server.baseUrl, "POST", "/api/v1/scans/ingest", {
      body: { workspaceId, payload: sample("sample-arniko.sarif") },
      cookie,
      csrf,
    });

    assert.equal(response.status, 201);
    const scan = response.body.scan;
    assert.equal(scan.kind, "sarif");
    assert.equal(scan.tool, "arniko");
    assert.equal(scan.toolVersion, "0.2.1");
    assert.ok(scan.findingCount >= 1);
    assert.ok(scan.states.present.length >= 1);
    assert.equal(scan.states.present[0]?.state, "present");
    assert.equal(scan.states.present[0]?.severity, "info");
    assert.equal(scan.coverage.requested, 7);
    assert.equal(scan.coverage.completed, 3);
    assert.ok(scan.coverage.skipped.includes("trivy"));
    assert.ok(scan.coverage.notes.some((note) => note.includes("trivy skipped")));
    assert.equal(scan.evidence.bundle.schema, "dirgha.scan-evidence.v1");
  } finally {
    await server.close();
  }
});

test("ingests the real CycloneDX SBOM as inventory evidence", async () => {
  const server = await startTestServer();
  try {
    const { workspaceId, cookie, csrf } = await seed(server);
    const response = await api<{ scan: IngestedScan }>(server.baseUrl, "POST", "/api/v1/scans/ingest", {
      body: { workspaceId, kind: "cyclonedx", payload: sample("sample-bom.cdx.json") },
      cookie,
      csrf,
    });

    assert.equal(response.status, 201);
    const scan = response.body.scan;
    assert.equal(scan.kind, "cyclonedx");
    assert.equal(scan.findingCount, 3);
    assert.equal(scan.states.present.length, 3);
    assert.ok(scan.states.present.every((finding) => finding.state === "present"));
    assert.ok(scan.states.present.every((finding) => finding.severity === "info"));
    assert.deepEqual(scan.coverage.ran, ["cyclonedx"]);
    assert.equal(scan.coverage.requested, 3);
    assert.equal(scan.coverage.completed, 3);
    assert.equal(scan.target, "checkout-service@1.4.2");
    assert.equal(scan.tool, "arniko");
  } finally {
    await server.close();
  }
});

test("rejects documents it cannot identify", async () => {
  const server = await startTestServer();
  try {
    const { workspaceId, cookie, csrf } = await seed(server);
    const unknown = await api<{ error: { code: string; message: string } }>(
      server.baseUrl,
      "POST",
      "/api/v1/scans/ingest",
      { body: { workspaceId, payload: { hello: "world" } }, cookie, csrf },
    );
    assert.equal(unknown.status, 400);
    assert.equal(unknown.body.error.code, "invalid_scan_document");

    const emptySarif = await api<{ error: { code: string } }>(server.baseUrl, "POST", "/api/v1/scans/ingest", {
      body: { workspaceId, kind: "sarif", payload: { version: "2.1.0", runs: [] } },
      cookie,
      csrf,
    });
    assert.equal(emptySarif.status, 400);
    assert.equal(emptySarif.body.error.code, "invalid_scan_document");
  } finally {
    await server.close();
  }
});

test("maps an ArnikoScanReport's scanner statuses onto ran/skipped/failed", async () => {
  const server = await startTestServer();
  try {
    const { workspaceId, cookie, csrf } = await seed(server);
    const report = {
      targetDir: "/repo/checkout-service",
      generatedAt: "2026-11-28T16:41:38.487Z",
      scannersRequested: ["semgrep", "trivy", "opengrep", "secrets"],
      results: [
        {
          scanner: "semgrep",
          status: "completed",
          findings: [
            {
              scanner: "semgrep",
              ruleId: "javascript.lang.security.audit.sqli",
              message: "SQL injection sink",
              severity: "high",
              file: "src/db.js",
              line: 42,
              state: "reachable",
            },
          ],
          detail: null,
        },
        { scanner: "trivy", status: "skipped_cli_missing", findings: [], detail: "trivy CLI not found" },
        { scanner: "opengrep", status: "error", findings: [], detail: "crashed on parse" },
        { scanner: "secrets", status: "completed", findings: [], detail: null },
      ],
      totalFindings: 1,
      executedCount: 2,
      skippedCount: 1,
    };

    const response = await api<{ scan: IngestedScan }>(server.baseUrl, "POST", "/api/v1/scans/ingest", {
      body: { workspaceId, kind: "arniko-json", payload: report },
      cookie,
      csrf,
    });

    assert.equal(response.status, 201);
    const scan = response.body.scan;
    assert.equal(scan.kind, "arniko-json");
    assert.equal(scan.target, "/repo/checkout-service");
    assert.equal(scan.findingCount, 1);
    assert.equal(scan.states.reachable.length, 1);
    assert.deepEqual(scan.coverage.skipped, ["trivy"]);
    assert.deepEqual(scan.coverage.failed, ["opengrep"]);
    assert.deepEqual(scan.coverage.ran, ["semgrep", "secrets"]);
    assert.equal(scan.coverage.requested, 4);
    assert.equal(scan.coverage.completed, 2);
    assert.ok(scan.coverage.notes.some((note) => note.includes("trivy CLI not found")));
  } finally {
    await server.close();
  }
});

test("maps OpenVEX and CSAF statuses onto the state vocabulary", async () => {
  const server = await startTestServer();
  try {
    const { workspaceId, cookie, csrf } = await seed(server);

    const vex = {
      "@context": "https://openvex.dev/ns/v0.2.0",
      "@id": "https://dirgha.ai/vex/1",
      author: "Dirgha",
      timestamp: "2026-11-28T00:00:00Z",
      statements: [
        {
          vulnerability: { name: "CVE-2024-1234" },
          products: [{ "@id": "pkg:npm/express@4.21.2" }],
          status: "not_affected",
          justification: "vulnerable_code_not_in_execute_path",
        },
        { vulnerability: { name: "CVE-2024-5678" }, products: [{ "@id": "pkg:npm/vitest@2.1.1" }], status: "affected" },
      ],
    };
    const vexResponse = await api<{ scan: IngestedScan }>(server.baseUrl, "POST", "/api/v1/scans/ingest", {
      body: { workspaceId, payload: vex, target: "checkout-service" },
      cookie,
      csrf,
    });
    assert.equal(vexResponse.status, 201);
    assert.equal(vexResponse.body.scan.kind, "openvex");
    assert.equal(vexResponse.body.scan.states.not_applicable.length, 1);
    assert.equal(vexResponse.body.scan.states.present.length, 1);
    assert.equal(vexResponse.body.scan.target, "checkout-service");

    const csaf = {
      document: {
        category: "csaf_vex",
        publisher: { name: "Dirgha" },
        tracking: { initial_release_date: "2026-11-28T00:00:00Z", version: "1" },
      },
      vulnerabilities: [
        {
          cve: "CVE-2024-9999",
          title: "fixed dependency",
          notes: [{ text: "Patched in 1.4.3" }],
          product_status: { fixed: ["checkout-service@1.4.2"] },
        },
      ],
    };
    const csafResponse = await api<{ scan: IngestedScan }>(server.baseUrl, "POST", "/api/v1/scans/ingest", {
      body: { workspaceId, payload: csaf },
      cookie,
      csrf,
    });
    assert.equal(csafResponse.status, 201);
    assert.equal(csafResponse.body.scan.kind, "csaf");
    assert.equal(csafResponse.body.scan.states.unreachable.length, 1);
    assert.equal(csafResponse.body.scan.tool, "Dirgha");
  } finally {
    await server.close();
  }
});

test("lists scans and returns the downloadable evidence bundle", async () => {
  const server = await startTestServer();
  try {
    const { workspaceId, cookie, csrf } = await seed(server);
    const ingest = await api<{ scan: IngestedScan }>(server.baseUrl, "POST", "/api/v1/scans/ingest", {
      body: { workspaceId, payload: sample("sample-bom.cdx.json") },
      cookie,
      csrf,
    });
    assert.equal(ingest.status, 201);

    const list = await api<{ scans: IngestedScan[] }>(
      server.baseUrl,
      "GET",
      `/api/v1/scans?workspaceId=${workspaceId}`,
      { cookie },
    );
    assert.equal(list.status, 200);
    assert.equal(list.body.scans.length, 1);
    assert.equal(list.body.scans[0]?.states.present.length, 3);

    const detail = await api<{ scan: IngestedScan }>(
      server.baseUrl,
      "GET",
      `/api/v1/scans/${ingest.body.scan.id}`,
      { cookie },
    );
    assert.equal(detail.status, 200);
    const bundle = detail.body.scan.evidence.bundle as Record<string, unknown>;
    assert.equal(bundle.schema, "dirgha.scan-evidence.v1");
    assert.equal(bundle.scanId, ingest.body.scan.id);
    assert.equal(bundle.kind, "cyclonedx");
    assert.deepEqual(bundle.states, {
      exploitable: 0,
      reachable: 0,
      present: 3,
      unreachable: 0,
      not_applicable: 0,
      unknown: 0,
    });
    assert.equal((bundle.findings as unknown[]).length, 3);
    assert.ok(bundle.upstream && typeof bundle.upstream === "object");
  } finally {
    await server.close();
  }
});
