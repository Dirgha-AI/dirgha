import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  APPSEC_EVIDENCE_SCHEMA,
  APPSEC_RECEIPT_SCHEMA,
  APPSEC_RUN_SCHEMA,
  FIXTURE_JWT_SECRET,
  PROBE_IDS,
  authorizeProbeTarget,
  computeProbePlanDigest,
  findingIdForProbe,
  runAppSecProbes,
  startFixtureApi,
  type FixtureApi,
  type FixtureApiOptions,
  type ProbeApprovalRecord,
  type ProbeTransport,
} from "../index.js";
import { createAuditLog } from "../../safety/audit-log.js";
import type { PolicyRule } from "../../safety/policy.js";

const execFileAsync = promisify(execFile);

const fixtures: FixtureApi[] = [];
const tempDirs: string[] = [];

/**
 * Wall-clock ceiling for one `node --test` child run.
 *
 * This is a hang guard, not a performance assertion. Measured on a 2-core
 * Linux host: a full four-file generated-test run takes 3.9-6.3s at load 6,
 * and exceeded the previous 15s ceiling at load 18. Killing the child at the
 * ceiling used to surface as `code: 1` with truncated TAP, which the suite
 * then reported as a genuine "generated tests fail on the clean fixture"
 * regression. The child timeout is now generous and its expiry is reported
 * as `timedOut` so it can never be mistaken for a probe verdict.
 */
const NODE_TEST_TIMEOUT_MS = 120_000;

interface NodeTestRun {
  code: number;
  output: string;
  timedOut: boolean;
}

async function runNodeTests(
  testPaths: string[],
  env: Record<string, string | undefined>,
  timeoutMs: number = NODE_TEST_TIMEOUT_MS,
): Promise<NodeTestRun> {
  try {
    const { stdout, stderr } = await execFileAsync(
      "node",
      ["--test", "--test-reporter=tap", ...testPaths],
      {
        env: { ...process.env, ...env },
        timeout: timeoutMs,
      },
    );
    return { code: 0, output: `${stdout}${stderr}`, timedOut: false };
  } catch (err) {
    const failure = err as {
      code?: number | string;
      stdout?: string;
      stderr?: string;
      message?: string;
      killed?: boolean;
      signal?: string | null;
    };
    return {
      code: typeof failure.code === "number" ? failure.code : 1,
      output: `${failure.stdout ?? ""}${failure.stderr ?? ""}${failure.message ?? ""}`,
      timedOut: failure.killed === true || failure.signal === "SIGTERM",
    };
  }
}

afterEach(async () => {
  for (const api of fixtures.splice(0)) await api.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function startFixture(opts?: FixtureApiOptions): Promise<FixtureApi> {
  const api = await startFixtureApi(opts);
  fixtures.push(api);
  return api;
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-appsec-"));
  tempDirs.push(dir);
  return dir;
}

async function fetchJson(
  url: string,
  init?: RequestInit,
): Promise<{ status: number; body: any; text: string }> {
  const res = await fetch(url, init);
  const text = await res.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: res.status, body, text };
}

async function loginToken(base: string, username: string, password: string): Promise<string> {
  const res = await fetchJson(`${base}/api/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  expect(res.status).toBe(200);
  expect(typeof res.body.token).toBe("string");
  return res.body.token as string;
}

function forgedAdminToken(): string {
  const b64url = (value: unknown) =>
    Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
  return `${b64url({ alg: "none", typ: "JWT" })}.${b64url({
    sub: "u-admin",
    username: "admin",
    tenant: "tenant-a",
    role: "admin",
    iat: 1700000000,
    exp: 2000000000,
  })}.`;
}

describe("local fixture API", () => {
  it("binds to 127.0.0.1 and seeds all four weaknesses by default", async () => {
    const api = await startFixture();
    expect(api.host).toBe("127.0.0.1");
    expect(api.url).toBe(`http://127.0.0.1:${api.port}`);

    expect((await fetchJson(`${api.url}/health`)).status).toBe(200);
    expect((await fetchJson(`${api.url}/api/admin/users`)).status).toBe(200);

    const aliceToken = await loginToken(api.url, "alice", "alice-pass");
    const boundary = await fetchJson(`${api.url}/api/tenants/tenant-b/items`, {
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    expect(boundary.status).toBe(200);
    expect(boundary.body.tenant).toBe("tenant-b");

    const headerTrust = await fetchJson(`${api.url}/api/me`, {
      headers: { "X-Forwarded-User": "admin" },
    });
    expect(headerTrust.status).toBe(200);
    expect(headerTrust.body.username).toBe("admin");

    const tampered = await fetchJson(`${api.url}/api/admin/users`, {
      headers: { Authorization: `Bearer ${forgedAdminToken()}` },
    });
    expect(tampered.status).toBe(200);
  });

  it("enforces auth, tenant boundary, header trust, and token signatures when clean", async () => {
    const api = await startFixture({ vulnerabilities: [] });
    expect((await fetchJson(`${api.url}/health`)).status).toBe(200);
    expect((await fetchJson(`${api.url}/api/admin/users`)).status).toBe(401);

    const aliceToken = await loginToken(api.url, "alice", "alice-pass");
    const me = await fetchJson(`${api.url}/api/me`, {
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    expect(me.status).toBe(200);
    expect(me.body.username).toBe("alice");

    const boundary = await fetchJson(`${api.url}/api/tenants/tenant-b/items`, {
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    expect(boundary.status).toBe(403);

    const headerTrust = await fetchJson(`${api.url}/api/me`, {
      headers: { "X-Forwarded-User": "admin" },
    });
    expect(headerTrust.status).toBe(401);

    const tampered = await fetchJson(`${api.url}/api/admin/users`, {
      headers: { Authorization: `Bearer ${forgedAdminToken()}` },
    });
    expect(tampered.status).toBe(401);

    const adminToken = await loginToken(api.url, "admin", "admin-pass");
    const admin = await fetchJson(`${api.url}/api/admin/users`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(admin.status).toBe(200);
    expect(admin.body.users).toHaveLength(3);
  });
});

describe("AppSec probe runner against the fixture API", () => {
  it("detects every seeded finding and writes test, evidence, receipt, and audit artifacts", async () => {
    const api = await startFixture();
    const outputDir = tempDir();
    const fixedNow = new Date("2026-12-19T12:00:00.000Z");
    const result = await runAppSecProbes({ target: api.url, outputDir, now: fixedNow });
    expect(result.ok).toBe(true);
    if (!result.ok || result.refused) throw new Error("expected successful probe run");

    expect(result.target).toBe(api.url);
    expect(result.loopback).toBe(true);
    expect(result.policyReason).toContain("appsec-loopback");
    expect(result.findings.map((finding) => finding.probe)).toEqual([...PROBE_IDS]);
    expect(result.probes.every((probe) => probe.verdict === "finding")).toBe(true);
    expect(existsSync(result.runPath)).toBe(true);
    const run = JSON.parse(readFileSync(result.runPath, "utf8"));
    expect(run.schema).toBe(APPSEC_RUN_SCHEMA);
    expect(run.findings).toHaveLength(4);

    const aliceToken = await loginToken(api.url, "alice", "alice-pass");
    for (const finding of result.findings) {
      expect(finding.findingId).toBe(findingIdForProbe(finding.probe));
      expect(existsSync(finding.paths.testPath)).toBe(true);
      expect(existsSync(finding.paths.evidencePath)).toBe(true);
      expect(existsSync(finding.paths.receiptPath)).toBe(true);

      const evidenceText = readFileSync(finding.paths.evidencePath, "utf8");
      const evidence = JSON.parse(evidenceText);
      expect(evidence.schema).toBe(APPSEC_EVIDENCE_SCHEMA);
      expect(evidence.findingId).toBe(finding.findingId);
      expect(evidence.probe).toBe(finding.probe);
      expect(evidence.target).toBe(api.url);
      expect(evidence.redaction).toEqual({
        rawHeadersStored: false,
        rawBodiesStored: false,
        secretsStored: false,
      });
      expect(evidence.exchanges.length).toBeGreaterThan(0);
      for (const exchange of evidence.exchanges) {
        expect(exchange.request.requestHash).toMatch(/^sha256:[0-9a-f]{64}$/);
        expect(exchange.response.bodySha256).toMatch(/^sha256:[0-9a-f]{64}$/);
        expect(exchange.response.status).toBeGreaterThanOrEqual(200);
        expect(exchange.response.status).toBeLessThan(300);
      }
      for (const secret of [
        FIXTURE_JWT_SECRET,
        "alice-pass",
        "admin-pass",
        "bob-pass",
        aliceToken,
        "Bearer ",
      ]) {
        expect(evidenceText).not.toContain(secret);
      }

      const testText = readFileSync(finding.paths.testPath, "utf8");
      expect(testText).toContain('from "node:test"');
      expect(testText).toContain(finding.findingId);
      expect(testText).not.toContain(FIXTURE_JWT_SECRET);
      expect(testText).not.toContain("alice-pass");
      expect(testText).not.toContain(aliceToken);

      const receiptText = readFileSync(finding.paths.receiptPath, "utf8");
      const receipt = JSON.parse(receiptText);
      expect(receipt.schema).toBe(APPSEC_RECEIPT_SCHEMA);
      expect(receipt.findingId).toBe(finding.findingId);
      expect(receipt.verdict).toBe("finding");
      expect(receipt.policy.tool).toBe("appsec_probe");
      expect(receipt.policy.reason).toContain("appsec-loopback");
      const evidenceHash = `sha256:${createHash("sha256").update(evidenceText).digest("hex")}`;
      const testHash = `sha256:${createHash("sha256").update(testText).digest("hex")}`;
      expect(receipt.evidenceSha256).toBe(evidenceHash);
      expect(receipt.testSha256).toBe(testHash);
      expect(finding.evidenceSha256).toBe(evidenceHash);
      expect(finding.testSha256).toBe(testHash);
      expect(receiptText).not.toContain(aliceToken);
      expect(receiptText).not.toContain(FIXTURE_JWT_SECRET);
    }

    const audit = createAuditLog({ directory: result.auditDirectory });
    const entries = await audit.read();
    expect(entries).toHaveLength(4);
    expect(entries.every((entry) => entry.kind === "appsec_finding")).toBe(true);
    expect(await audit.verify()).toEqual({ valid: true });
    const auditText = entries.map((entry) => JSON.stringify(entry)).join("\n");
    expect(auditText).not.toContain(aliceToken);
    expect(auditText).not.toContain(FIXTURE_JWT_SECRET);
  });

  it("isolates each seeded weakness to its probe and does not flag the clean fixture", async () => {
    const cases = [
      ["missing_auth", "auth_required"],
      ["tenant_bypass", "tenant_boundary"],
      ["forwarded_header_trust", "header_trust"],
      ["weak_token", "token_tamper"],
    ] as const;

    for (const [vulnerability, expectedProbe] of cases) {
      const api = await startFixture({ vulnerabilities: [vulnerability] });
      const result = await runAppSecProbes({ target: api.url, outputDir: tempDir() });
      expect(result.ok).toBe(true);
      if (!result.ok || result.refused) throw new Error(`run failed for ${vulnerability}`);
      expect(result.findings.map((finding) => finding.probe)).toEqual([expectedProbe]);
      expect(result.probes.filter((probe) => probe.verdict === "clean")).toHaveLength(3);
      await api.close();
    }

    const cleanApi = await startFixture({ vulnerabilities: [] });
    const cleanResult = await runAppSecProbes({ target: cleanApi.url, outputDir: tempDir() });
    expect(cleanResult.ok).toBe(true);
    if (!cleanResult.ok || cleanResult.refused) throw new Error("clean run failed");
    expect(cleanResult.findings).toEqual([]);
    expect(cleanResult.probes.every((probe) => probe.verdict === "clean")).toBe(true);
    expect(existsSync(join(cleanResult.outputDir, "findings"))).toBe(false);
    const audit = createAuditLog({ directory: cleanResult.auditDirectory });
    const entries = await audit.read();
    expect(entries).toHaveLength(4);
    expect(entries.every((entry) => entry.kind === "appsec_probe")).toBe(true);
    expect(await audit.verify()).toEqual({ valid: true });
  });

  // Two `node --test` child runs are allowed NODE_TEST_TIMEOUT_MS each inside
  // runNodeTests, so the test timeout must sit above the worst case instead of
  // cutting a live child off mid-run.
  it("emits reproducible node:test files that fail on the vulnerable fixture and pass when clean", async () => {
    const vulnerableApi = await startFixture();
    const result = await runAppSecProbes({ target: vulnerableApi.url, outputDir: tempDir() });
    if (!result.ok || result.refused) throw new Error("vulnerable probe run failed");

    const cleanApi = await startFixture({ vulnerabilities: [] });
    const vulnerableToken = await loginToken(vulnerableApi.url, "alice", "alice-pass");
    const cleanToken = await loginToken(cleanApi.url, "alice", "alice-pass");

    const testPaths = result.findings.map((finding) => finding.paths.testPath);
    const vulnerableRun = await runNodeTests(testPaths, {
      APPSEC_TARGET_URL: vulnerableApi.url,
      APPSEC_TENANT_A_TOKEN: vulnerableToken,
    });
    expect(
      vulnerableRun.timedOut,
      `generated tests were killed at the ${NODE_TEST_TIMEOUT_MS}ms ceiling instead of finishing:\n${vulnerableRun.output}`,
    ).toBe(false);
    expect(
      vulnerableRun.code,
      `generated tests should fail on vulnerable fixture:\n${vulnerableRun.output}`,
    ).not.toBe(0);
    for (const finding of result.findings) {
      expect(
        vulnerableRun.output,
        `${finding.findingId} should reproduce on vulnerable fixture:\n${vulnerableRun.output}`,
      ).toMatch(new RegExp(`not ok \\d+ - ${finding.findingId}:`));
    }

    const cleanRun = await runNodeTests(testPaths, {
      APPSEC_TARGET_URL: cleanApi.url,
      APPSEC_TENANT_A_TOKEN: cleanToken,
    });
    expect(
      cleanRun.timedOut,
      `generated tests were killed at the ${NODE_TEST_TIMEOUT_MS}ms ceiling instead of finishing:\n${cleanRun.output}`,
    ).toBe(false);
    expect(
      cleanRun.code,
      `generated tests should pass on clean fixture:\n${cleanRun.output}`,
    ).toBe(0);
    for (const finding of result.findings) {
      expect(
        cleanRun.output,
        `${finding.findingId} should pass on clean fixture:\n${cleanRun.output}`,
      ).toMatch(new RegExp(`ok \\d+ - ${finding.findingId}:`));
    }
  }, 300_000);

  it("reports a killed node:test child as a timeout, never as a probe verdict", async () => {
    const dir = tempDir();
    const slowPath = join(dir, "planted-slow.test.mjs");
    writeFileSync(
      slowPath,
      [
        'import { test } from "node:test";',
        'test("planted slow case", async () => {',
        "  await new Promise((resolve) => setTimeout(resolve, 5_000));",
        "});",
        "",
      ].join("\n"),
      "utf8",
    );

    const killed = await runNodeTests([slowPath], {}, 250);
    expect(killed.timedOut).toBe(true);
    expect(killed.code).not.toBe(0);
    expect(killed.output).not.toMatch(/^ok \d+ - /m);

    const fastPath = join(dir, "planted-fast.test.mjs");
    writeFileSync(
      fastPath,
      [
        'import { test } from "node:test";',
        'import assert from "node:assert/strict";',
        'test("planted fast case", () => {',
        "  assert.equal(1, 1);",
        "});",
        "",
      ].join("\n"),
      "utf8",
    );
    const finished = await runNodeTests([fastPath], {});
    expect(finished.timedOut).toBe(false);
    expect(finished.code).toBe(0);
    expect(finished.output).toMatch(/^ok \d+ - planted fast case$/m);
  }, 60_000);
});

describe("AppSec target authorization and approval gate", () => {
  it("refuses non-local targets without opt-in allowlist and leaves no artifacts", async () => {
    const outputDir = tempDir();
    const result = await runAppSecProbes({
      target: "https://staging.example.test",
      outputDir,
    });
    expect(result).toMatchObject({
      ok: false,
      refused: true,
      reason: "non_local_target_not_allowlisted",
    });
    expect(existsSync(join(outputDir, "findings"))).toBe(false);
  });

  it("requires an approval record even when the non-local target is allowlisted", async () => {
    const result = await runAppSecProbes({
      target: "https://staging.example.test",
      allowNonLocal: ["https://staging.example.test/"],
      outputDir: tempDir(),
    });
    expect(result).toMatchObject({
      ok: false,
      refused: true,
      reason: "non_local_approval_required",
    });
  });

  it("enforces the Lokahi gate on unsafe network targets", async () => {
    const result = await runAppSecProbes({
      target: "http://169.254.169.254",
      outputDir: tempDir(),
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("metadata target must be refused");
    expect(result.refused).toBe(true);
    expect(result.reason).toContain("policy_denied:");
    expect(result.reason).toContain("lokahi-gate-wasm");
  });

  it("refuses malformed targets, embedded credentials, paths, and empty probe lists", () => {
    expect(
      authorizeProbeTarget({ target: "ftp://127.0.0.1", probes: PROBE_IDS }),
    ).toMatchObject({ allowed: false, reason: "target_scheme_not_allowed" });
    expect(
      authorizeProbeTarget({
        target: "http://user:pass@127.0.0.1:1234",
        probes: PROBE_IDS,
      }),
    ).toMatchObject({ allowed: false, reason: "target_credentials_not_allowed" });
    expect(
      authorizeProbeTarget({
        target: "http://127.0.0.1:1234/api",
        probes: PROBE_IDS,
      }),
    ).toMatchObject({ allowed: false, reason: "target_must_be_origin" });
    expect(
      authorizeProbeTarget({ target: "http://127.0.0.1:1234", probes: [] }),
    ).toMatchObject({ allowed: false, reason: "no_probes_selected" });
  });

  it("authorizes loopback targets with the tool-scoped appsec-loopback allow", () => {
    for (const target of [
      "http://127.0.0.1:1234",
      "https://localhost:8443",
      "http://[::1]:9000",
    ]) {
      const result = authorizeProbeTarget({ target, probes: PROBE_IDS });
      expect(result).toMatchObject({ allowed: true, loopback: true });
      if (!result.allowed) throw new Error(`${target} must be authorized`);
      expect(result.policyReason).toContain("appsec-loopback");
      expect(result.policyReason).not.toContain("network-default");
    }
  });

  it("still asks for a loopback target when no allow rule matches", () => {
    const result = authorizeProbeTarget({
      target: "http://127.0.0.1:1234",
      probes: PROBE_IDS,
      policyRules: [],
    });
    expect(result).toMatchObject({ allowed: false });
    if (result.allowed) throw new Error("loopback without an allow rule must not be authorized");
    expect(result.reason).toContain("policy_requires_approval_for_loopback");
    expect(result.reason).toContain("network-default");
  });

  it("never lets a loopback allow override an explicit deny", () => {
    const allowLocal: PolicyRule = {
      id: "test-allow-loopback",
      applies: { tools: ["appsec_probe"], actions: ["network"] },
      when: { startsWith: "http://127." },
      effect: "allow",
      reason: "test local allow",
    };
    const denyLoopback: PolicyRule = {
      id: "test-deny-loopback",
      applies: { actions: ["network"] },
      effect: "deny",
      reason: "loopback denied by test policy",
    };
    const result = authorizeProbeTarget({
      target: "http://127.0.0.1:1234",
      probes: PROBE_IDS,
      policyRules: [allowLocal, denyLoopback],
    });
    expect(result).toMatchObject({ allowed: false });
    if (result.allowed) throw new Error("a deny must never be overridden");
    expect(result.reason).toContain("policy_denied");
    expect(result.reason).toContain("test-deny-loopback");
  });

  it("keeps non-loopback targets on the normal approval and deny path", () => {
    const origin = "https://staging.example.test";
    const unapproved = authorizeProbeTarget({
      target: origin,
      probes: PROBE_IDS,
      allowNonLocal: [origin],
    });
    expect(unapproved).toMatchObject({
      allowed: false,
      reason: "non_local_approval_required",
    });

    const denied = authorizeProbeTarget({
      target: origin,
      probes: PROBE_IDS,
      allowNonLocal: [origin],
      policyRules: [
        {
          id: "test-deny-remote",
          applies: { actions: ["network"] },
          effect: "deny",
          reason: "remote denied by test policy",
        },
      ],
    });
    expect(denied).toMatchObject({ allowed: false });
    if (denied.allowed) throw new Error("a remote deny must hold");
    expect(denied.reason).toContain("policy_denied");
  });

  it("binds approval to the exact origin and probe plan and rejects stale records", () => {
    const now = new Date("2026-12-19T12:00:00.000Z");
    const origin = "https://staging.example.test";
    const valid: ProbeApprovalRecord = {
      approvalId: "apr-1",
      tool: "appsec_probe",
      target: origin,
      planDigest: computeProbePlanDigest(origin, PROBE_IDS),
      approved: true,
      approver: "security-lead",
      issuedAt: "2026-12-19T11:55:00.000Z",
      expiresAt: "2026-12-19T12:05:00.000Z",
    };
    const base = {
      target: origin,
      probes: PROBE_IDS,
      allowNonLocal: [origin],
      approval: valid,
      now,
    };

    expect(computeProbePlanDigest(origin, [...PROBE_IDS].reverse())).toBe(
      computeProbePlanDigest(origin, PROBE_IDS),
    );
    expect(authorizeProbeTarget(base)).toMatchObject({
      allowed: true,
      loopback: false,
      origin,
    });
    expect(authorizeProbeTarget({ ...base, approval: null })).toMatchObject({
      allowed: false,
      reason: "non_local_approval_required",
    });
    expect(
      authorizeProbeTarget({ ...base, approval: { ...valid, approved: false } }),
    ).toMatchObject({ allowed: false, reason: "approval_not_approved" });
    expect(
      authorizeProbeTarget({ ...base, approval: { ...valid, tool: "other" as never } }),
    ).toMatchObject({ allowed: false, reason: "approval_tool_mismatch" });
    expect(
      authorizeProbeTarget({
        ...base,
        approval: { ...valid, target: "https://other.example.test" },
      }),
    ).toMatchObject({ allowed: false, reason: "approval_target_mismatch" });
    expect(
      authorizeProbeTarget({
        ...base,
        approval: {
          ...valid,
          planDigest: computeProbePlanDigest(origin, ["auth_required"]),
        },
      }),
    ).toMatchObject({ allowed: false, reason: "approval_plan_mismatch" });
    expect(
      authorizeProbeTarget({
        ...base,
        approval: { ...valid, expiresAt: "2026-12-19T11:59:00.000Z" },
      }),
    ).toMatchObject({ allowed: false, reason: "approval_expired" });
    expect(
      authorizeProbeTarget({
        ...base,
        approval: {
          ...valid,
          issuedAt: "2026-12-19T12:05:00.000Z",
          expiresAt: "2026-12-19T12:10:00.000Z",
        },
      }),
    ).toMatchObject({ allowed: false, reason: "approval_not_yet_valid" });
    expect(
      authorizeProbeTarget({ ...base, approval: { ...valid, approvalId: "" } }),
    ).toMatchObject({ allowed: false, reason: "approval_malformed" });
  });

  it("runs a non-local allowlisted target only with a valid approval record", async () => {
    const now = new Date("2026-12-19T12:00:00.000Z");
    const origin = "https://staging.example.test";
    const approval: ProbeApprovalRecord = {
      approvalId: "apr-2",
      tool: "appsec_probe",
      target: origin,
      planDigest: computeProbePlanDigest(origin, PROBE_IDS),
      approved: true,
      approver: "security-lead",
      issuedAt: "2026-12-19T11:55:00.000Z",
      expiresAt: "2026-12-19T12:05:00.000Z",
    };
    const payload = Buffer.from(
      JSON.stringify({
        sub: "u-alice",
        username: "alice",
        tenant: "tenant-a",
        role: "user",
        iat: 1700000000,
        exp: 2000000000,
      }),
      "utf8",
    ).toString("base64url");
    const stubTransport: ProbeTransport = async (req) => {
      if (req.path === "/api/login") {
        return { status: 200, body: JSON.stringify({ token: `header.${payload}.sig` }) };
      }
      return { status: 401, body: JSON.stringify({ error: "unauthorized" }) };
    };

    const result = await runAppSecProbes({
      target: origin,
      allowNonLocal: [origin],
      approval,
      outputDir: tempDir(),
      now,
      transport: stubTransport,
    });
    expect(result.ok).toBe(true);
    if (!result.ok || result.refused) throw new Error("approved run failed");
    expect(result.loopback).toBe(false);
    expect(result.findings).toEqual([]);
    expect(result.probes).toHaveLength(PROBE_IDS.length);
    expect(result.probes.every((probe) => probe.verdict === "clean")).toBe(true);
  });
});
