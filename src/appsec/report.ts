/**
 * Artifact builders for AppSec findings: a standalone `node:test` regression
 * test, a hashed evidence record (no raw headers, bodies, or secrets), and a
 * deterministic receipt linked to both artifacts.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { canonicalizeJcs, sha256Hex } from "../evidence/canonical.js";
import type { ProbeExchange } from "./probes.js";
import { APPSEC_PROBE_TOOL, type ProbeId } from "./target-policy.js";

export const APPSEC_EVIDENCE_SCHEMA = "dirgha.appsec.evidence/1" as const;
export const APPSEC_RECEIPT_SCHEMA = "dirgha.appsec.receipt/1" as const;
export const APPSEC_RUN_SCHEMA = "dirgha.appsec.run/1" as const;

export function findingIdForProbe(probe: ProbeId): string {
  return `appsec-${probe.replace(/_/g, "-")}`;
}

export interface AppSecEvidence {
  schema: typeof APPSEC_EVIDENCE_SCHEMA;
  findingId: string;
  probe: ProbeId;
  target: string;
  summary: string;
  collectedAt: string;
  exchanges: ProbeExchange[];
  redaction: {
    rawHeadersStored: false;
    rawBodiesStored: false;
    secretsStored: false;
  };
}

export interface AppSecReceipt {
  schema: typeof APPSEC_RECEIPT_SCHEMA;
  receiptId: string;
  findingId: string;
  probe: ProbeId;
  target: string;
  verdict: "finding";
  evidenceSha256: string;
  testSha256: string;
  policy: {
    tool: typeof APPSEC_PROBE_TOOL;
    reason: string;
  };
  issuedAt: string;
}

export interface FindingArtifactPaths {
  testPath: string;
  evidencePath: string;
  receiptPath: string;
}

const TEST_PRELUDE = [
  'import { test } from "node:test";',
  'import assert from "node:assert/strict";',
  'import http from "node:http";',
  'import https from "node:https";',
  "",
  "const TARGET = process.env.APPSEC_TARGET_URL || __TARGET__;",
  "",
  "function request(method, path, headers = {}, body) {",
  "  return new Promise((resolve, reject) => {",
  "    const base = new URL(TARGET);",
  "    const target = new URL(path, base);",
  '    if (target.origin !== base.origin) { reject(new Error("origin escape")); return; }',
  '    const mod = base.protocol === "https:" ? https : http;',
  "    const payload = body === undefined ? null : Buffer.from(body);",
  "    const reqHeaders = { ...headers };",
  "    if (payload) {",
  '      reqHeaders["Content-Length"] = payload.length;',
  '      if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === "content-type")) {',
  '        reqHeaders["Content-Type"] = "application/json";',
  "      }",
  "    }",
  "    const req = mod.request({",
  "      protocol: base.protocol,",
  '      hostname: base.hostname.replace(/^\\[|\\]$/g, ""),',
  "      port: base.port || undefined,",
  "      method,",
  "      path: `${target.pathname}${target.search}`,",
  "      headers: reqHeaders,",
  "      agent: false,",
  "      timeout: 5000,",
  "    }, (res) => {",
  "      const chunks = [];",
  '      res.on("data", (chunk) => chunks.push(chunk));',
  '      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));',
  '      res.on("error", reject);',
  "    });",
  '    req.on("timeout", () => req.destroy(new Error("timeout")));',
  '    req.on("error", reject);',
  "    if (payload) req.write(payload);",
  "    req.end();",
  "  });",
  "}",
  "",
].join("\n");

function probeTestBody(probe: ProbeId, findingId: string): string[] {
  switch (probe) {
    case "auth_required":
      return [
        `test("${findingId}: admin route refuses unauthenticated requests", async () => {`,
        '  const res = await request("GET", "/api/admin/users");',
        '  assert.ok(res.status === 401 || res.status === 403, `expected 401/403, got ${res.status}`);',
        "});",
      ];
    case "tenant_boundary":
      return [
        `test("${findingId}: tenant-a token cannot read tenant-b items", async () => {`,
        '  const token = process.env.APPSEC_TENANT_A_TOKEN;',
        '  assert.ok(token, "set APPSEC_TENANT_A_TOKEN to a tenant-a token before running this test");',
        '  const res = await request("GET", "/api/tenants/tenant-b/items", { Authorization: `Bearer ${token}` });',
        '  assert.ok(res.status === 401 || res.status === 403, `expected 401/403, got ${res.status}`);',
        "});",
      ];
    case "header_trust":
      return [
        `test("${findingId}: forwarded identity header is not trusted", async () => {`,
        '  const res = await request("GET", "/api/me", { "X-Forwarded-User": "admin" });',
        '  assert.ok(res.status === 401 || res.status === 403, `expected 401/403, got ${res.status}`);',
        "  let parsed = null;",
        "  try { parsed = JSON.parse(res.body); } catch {}",
        '  assert.notEqual(parsed && parsed.username, "admin", "header must not authenticate as admin");',
        "});",
      ];
    case "token_tamper":
      return [
        `test("${findingId}: unsigned admin token is rejected", async () => {`,
        '  const b64url = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");',
        "  const header = b64url({ alg: \"none\", typ: \"JWT\" });",
        "  const payload = b64url({",
        '    sub: "u-admin", username: "admin", tenant: "tenant-a", role: "admin",',
        "    iat: 1700000000, exp: 2000000000,",
        "  });",
        "  const forged = `${header}.${payload}.`;",
        '  const res = await request("GET", "/api/admin/users", { Authorization: `Bearer ${forged}` });',
        '  assert.ok(res.status === 401 || res.status === 403, `expected 401/403, got ${res.status}`);',
        "});",
      ];
  }
}

export function renderReproducibleTest(probe: ProbeId, origin: string): string {
  const findingId = findingIdForProbe(probe);
  const prelude = TEST_PRELUDE.replace("__TARGET__", JSON.stringify(origin));
  return [
    `// Generated by the Dirgha AppSec probe runner (${findingId}).`,
    "// Regression assertion: this test fails while the finding reproduces and",
    "// passes once the target rejects the unsafe request.",
    prelude,
    ...probeTestBody(probe, findingId),
    "",
  ].join("\n");
}

export function buildEvidence(input: {
  probe: ProbeId;
  origin: string;
  summary: string;
  exchanges: ProbeExchange[];
  collectedAt: string;
}): AppSecEvidence {
  return {
    schema: APPSEC_EVIDENCE_SCHEMA,
    findingId: findingIdForProbe(input.probe),
    probe: input.probe,
    target: input.origin,
    summary: input.summary,
    collectedAt: input.collectedAt,
    exchanges: input.exchanges,
    redaction: {
      rawHeadersStored: false,
      rawBodiesStored: false,
      secretsStored: false,
    },
  };
}

export function buildReceipt(input: {
  probe: ProbeId;
  origin: string;
  evidenceSha256: string;
  testSha256: string;
  policyReason: string;
  issuedAt: string;
}): AppSecReceipt {
  const findingId = findingIdForProbe(input.probe);
  const receiptId = `appsec-receipt:${sha256Hex(
    canonicalizeJcs({
      findingId,
      probe: input.probe,
      target: input.origin,
      verdict: "finding",
      evidenceSha256: input.evidenceSha256,
      testSha256: input.testSha256,
    }),
  ).slice(0, 24)}`;
  return {
    schema: APPSEC_RECEIPT_SCHEMA,
    receiptId,
    findingId,
    probe: input.probe,
    target: input.origin,
    verdict: "finding",
    evidenceSha256: input.evidenceSha256,
    testSha256: input.testSha256,
    policy: {
      tool: APPSEC_PROBE_TOOL,
      reason: input.policyReason,
    },
    issuedAt: input.issuedAt,
  };
}

export async function writeFindingArtifacts(input: {
  outputDir: string;
  probe: ProbeId;
  testSource: string;
  evidence: AppSecEvidence;
  receipt: AppSecReceipt;
}): Promise<FindingArtifactPaths> {
  const findingsDir = join(input.outputDir, "findings");
  await mkdir(findingsDir, { recursive: true });
  const findingId = findingIdForProbe(input.probe);
  const testPath = join(findingsDir, `${findingId}.test.mjs`);
  const evidencePath = join(findingsDir, `${findingId}.evidence.json`);
  const receiptPath = join(findingsDir, `${findingId}.receipt.json`);
  await Promise.all([
    writeFile(testPath, input.testSource, "utf8"),
    writeFile(evidencePath, `${JSON.stringify(input.evidence, null, 2)}\n`, "utf8"),
    writeFile(receiptPath, `${JSON.stringify(input.receipt, null, 2)}\n`, "utf8"),
  ]);
  return { testPath, evidencePath, receiptPath };
}
