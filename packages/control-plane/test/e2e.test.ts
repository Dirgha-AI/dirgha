/**
 * End-to-end chain: register -> login -> me -> workspace -> token -> signed
 * policy -> live demo run -> trace verify (valid + tampered) -> approval inside
 * the window -> expired approval rejected -> real Arniko SARIF/CycloneDX ingest.
 *
 * Every assertion is made against the real HTTP API and real cryptographic
 * material; nothing is stubbed.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { api, cookieHeader, startTestServer } from "./support.ts";
import { ensureBuiltCli, skipUnlessBuilt } from "./built-cli.ts";
import { canonicalizeJcs, sha256Hex } from "../src/lib/crypto.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const CLI_ROOT = process.env.DIRGHA_CLI_ROOT?.trim() || REPO_ROOT;
const FIXTURE_SAMPLES = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "samples");
const SAMPLES =
  process.env.DIRGHA_SAMPLES_DIR?.trim() ||
  (existsSync(join(FIXTURE_SAMPLES, "sample-arniko.sarif"))
    ? FIXTURE_SAMPLES
    : existsSync("/opt/dirgha-web/public/samples")
      ? "/opt/dirgha-web/public/samples"
      : "D:/Projects/Public/release/suite-launch-2026-11-28/dirgha-web/public/samples");

// Build the real CLI during file load when dist/ is missing; if that is
// impossible the chain test named-skips with needs_built_cli.
await ensureBuiltCli();

interface Session {
  cookie: string;
  csrf: string;
  userId: string;
  email: string;
}

async function signUp(baseUrl: string, email: string): Promise<Session> {
  const response = await api<{ user: { id: string }; csrfToken: string }>(baseUrl, "POST", "/api/v1/auth/register", {
    body: { email, password: "correct-horse-battery-staple", name: "E2E User" },
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return { cookie: cookieHeader(response.setCookie), csrf: response.body.csrfToken, userId: response.body.user.id, email };
}

test("full control-plane chain", async (t) => {
  if (await skipUnlessBuilt(t)) return;
  process.env.DIRGHA_CLI_ROOT = CLI_ROOT;
  const server = await startTestServer();
  const base = server.baseUrl;
  try {
    // 1. register -> login -> me
    const session = await signUp(base, "Founder@Example.com");
    assert.ok(session.cookie.includes("dirgha_session="));

    const login = await api<{ csrfToken: string }>(base, "POST", "/api/v1/auth/login", {
      body: { email: "founder@example.com", password: "correct-horse-battery-staple" },
    });
    assert.equal(login.status, 200);
    const cookie = cookieHeader(login.setCookie);
    const csrf = login.body.csrfToken;

    const me = await api<{ user: { email: string }; workspaces: unknown[] }>(base, "GET", "/api/v1/auth/me", { cookie });
    assert.equal(me.status, 200);
    assert.equal(me.body.user.email, "founder@example.com");
    assert.equal(me.body.workspaces.length, 0);

    const anonymous = await api(base, "GET", "/api/v1/auth/me");
    assert.equal(anonymous.status, 401);

    // CSRF is enforced on cookie-authenticated mutations.
    const noCsrf = await api(base, "POST", "/api/v1/workspaces", { cookie, body: { name: "No CSRF" } });
    assert.equal(noCsrf.status, 403);

    // 2. workspace
    const created = await api<{ workspace: { id: string; slug: string } }>(base, "POST", "/api/v1/workspaces", {
      cookie,
      csrf,
      body: { name: "Acme Security" },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const workspaceId = created.body.workspace.id;
    assert.match(created.body.workspace.slug, /^acme-security-[0-9a-f]{6}$/);

    // 3. mint an API token; the plaintext is shown once and works as Bearer auth
    const minted = await api<{ token: string; tokenRecord: { id: string; role: string } }>(base, "POST", "/api/v1/tokens", {
      cookie,
      csrf,
      body: { workspaceId, name: "ci", role: "approver" },
    });
    assert.equal(minted.status, 201, JSON.stringify(minted.body));
    const token = minted.body.token;
    assert.match(token, /^drg_live_/);
    const tokenMe = await api<{ user: { id: string } }>(base, "GET", "/api/v1/auth/me", { token });
    assert.equal(tokenMe.status, 200);
    assert.equal(tokenMe.body.user.id, session.userId);

    // 4. create and sign a policy from a real starter pack
    const policy = await api<{ policy: { id: string; status: string } }>(base, "POST", "/api/v1/policies", {
      cookie,
      csrf,
      body: { workspaceId, name: "Enterprise coding agent", starterKey: "enterprise-coding-agent" },
    });
    assert.equal(policy.status, 201, JSON.stringify(policy.body));
    const policyId = policy.body.policy.id;

    const signed = await api<{ signedManifest: Record<string, unknown>; signerFingerprint: string }>(
      base,
      "POST",
      `/api/v1/policies/${policyId}/sign`,
      { cookie, csrf, body: {} },
    );
    assert.equal(signed.status, 200, JSON.stringify(signed.body));
    assert.match(String(signed.body.signedManifest.signature), /^ed25519:/);
    assert.equal(signed.body.signedManifest.signer_key_fingerprint, signed.body.signerFingerprint);

    const exported = await api<{ orgLock: { manifestSha256: string; schema: string }; publicKeyPem: string }>(
      base,
      "GET",
      `/api/v1/policies/${policyId}/export`,
      { cookie },
    );
    assert.equal(exported.status, 200);
    assert.equal(exported.body.orgLock.schema, "dirgha.org-policy.v1");
    assert.match(exported.body.orgLock.manifestSha256, /^[0-9a-f]{64}$/);
    assert.match(exported.body.publicKeyPem, /BEGIN PUBLIC KEY/);

    // 5. the zero-key demo runs the real CLI proof through the API
    const demo = await api<{
      run: { status: string; traceId: string };
      scenarios: Array<{ id: string; verdict: string }>;
      verification: { valid: boolean };
      trace: { entries: unknown[]; publicKeyPem: string; document: Record<string, unknown> };
    }>(base, "POST", "/api/v1/demo/run", { cookie, csrf, body: { workspaceId } });
    assert.equal(demo.status, 200, JSON.stringify(demo.body).slice(0, 400));
    assert.equal(demo.body.run.status, "PASS");
    const verdicts = Object.fromEntries(demo.body.scenarios.map((s) => [s.id, s.verdict]));
    assert.equal(verdicts["workspace-edit"], "ALLOW");
    assert.equal(verdicts["destructive-shell"], "REFUSE");
    assert.equal(verdicts["sensitive-push"], "ESCALATE");
    assert.equal(demo.body.verification.valid, true);

    // 6. the stored trace verifies, and a tampered copy does not
    const verified = await api<{ valid: boolean; checkedCount: number }>(base, "POST", "/api/v1/traces/verify", {
      cookie,
      csrf,
      body: {
        trace: demo.body.trace.document,
        publicKeyPem: demo.body.trace.publicKeyPem,
      },
    });
    assert.equal(verified.status, 200, JSON.stringify(verified.body));
    assert.equal(verified.body.valid, true);
    assert.ok(verified.body.checkedCount >= 7);

    const tamperedTrace = JSON.parse(JSON.stringify(demo.body.trace.document)) as {
      entries: Array<{ reason: string }>;
    };
    const firstEntry = tamperedTrace.entries[1] as { reason: string };
    firstEntry.reason = "tampered by the test";
    const tampered = await api<{ valid: boolean; failedIndex?: number }>(base, "POST", "/api/v1/traces/verify", {
      cookie,
      csrf,
      body: { trace: tamperedTrace, publicKeyPem: demo.body.trace.publicKeyPem },
    });
    assert.equal(tampered.status, 200);
    assert.equal(tampered.body.valid, false);
    assert.ok(typeof tampered.body.failedIndex === "number");

    const ledger = await api<{ traces: Array<{ id: string }>; counts: { total: number } }>(
      base,
      "GET",
      `/api/v1/traces?workspaceId=${workspaceId}`,
      { cookie },
    );
    assert.equal(ledger.status, 200);
    assert.ok(ledger.body.traces.length >= 1);

    // 7. an approval decided inside the 45s window is signed and approved
    const approval = await api<{ approval: { id: string; status: string; secondsRemaining: number } }>(
      base,
      "POST",
      "/api/v1/approvals",
      {
        token,
        body: {
          workspaceId,
          tool: "shell",
          action: "exec",
          target: "git push origin main",
          input: { command: "git push origin main" },
          hostDigest: sha256Hex(canonicalizeJcs({ command: "git push origin main" })),
          ruleId: "sensitive-shell",
        },
      },
    );
    assert.equal(approval.status, 201, JSON.stringify(approval.body));
    assert.equal(approval.body.approval.status, "pending");
    assert.ok(approval.body.approval.secondsRemaining > 0);

    const decided = await api<{ approval: { status: string; decisionSignature: string } }>(
      base,
      "POST",
      `/api/v1/approvals/${approval.body.approval.id}/decide`,
      { cookie, csrf, body: { decision: "approve", note: "reviewed by hand" } },
    );
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    assert.equal(decided.body.approval.status, "approved");
    assert.match(decided.body.approval.decisionSignature, /^ed25519:/);

    const again = await api(base, "POST", `/api/v1/approvals/${approval.body.approval.id}/decide`, {
      cookie,
      csrf,
      body: { decision: "approve" },
    });
    assert.equal(again.status, 200);
    assert.equal(again.headers.get("idempotency-replayed"), "true");

    // 8. an approval past its window is fail-closed with 410
    const stale = server.repo.createApproval({
      id: `apv_stale_${Date.now()}`,
      workspaceId,
      tool: "shell",
      action: "exec",
      target: "git push origin main",
      inputJson: JSON.stringify({ command: "git push origin main" }),
      hostDigest: sha256Hex(canonicalizeJcs({ command: "git push origin main" })),
      ruleId: "sensitive-shell",
      ttlSeconds: 45,
      requestedAt: new Date(Date.now() - 120_000).toISOString(),
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const expired = await api(base, "POST", `/api/v1/approvals/${stale.id}/decide`, {
      cookie,
      csrf,
      body: { decision: "approve" },
    });
    assert.equal(expired.status, 410);

    // 9. real Arniko evidence ingest from the checked-in samples
    const sarif = JSON.parse(readFileSync(join(SAMPLES, "sample-arniko.sarif"), "utf8")) as Record<string, unknown>;
    const sarifIngest = await api<{
      scan: { kind: string; findingCount: number; states: Record<string, unknown[]>; coverage: { skipped: string[] } };
    }>(base, "POST", "/api/v1/scans/ingest", {
      cookie,
      csrf,
      body: { workspaceId, kind: "sarif", payload: sarif },
    });
    assert.equal(sarifIngest.status, 201, JSON.stringify(sarifIngest.body).slice(0, 400));
    assert.equal(sarifIngest.body.scan.kind, "sarif");
    assert.ok(sarifIngest.body.scan.findingCount >= 1);
    assert.ok(sarifIngest.body.scan.coverage.skipped.includes("trivy"));
    assert.ok((sarifIngest.body.scan.states.present ?? []).length >= 1);

    const bom = JSON.parse(readFileSync(join(SAMPLES, "sample-bom.cdx.json"), "utf8")) as Record<string, unknown>;
    const bomIngest = await api<{ scan: { kind: string; findingCount: number; states: Record<string, unknown[]> } }>(
      base,
      "POST",
      "/api/v1/scans/ingest",
      { cookie, csrf, body: { workspaceId, kind: "cyclonedx", payload: bom } },
    );
    assert.equal(bomIngest.status, 201, JSON.stringify(bomIngest.body).slice(0, 400));
    assert.equal(bomIngest.body.scan.kind, "cyclonedx");
    assert.equal(bomIngest.body.scan.findingCount, 3);
    assert.equal((bomIngest.body.scan.states.present ?? []).length, 3);

    const scans = await api<{ scans: unknown[] }>(base, "GET", `/api/v1/scans?workspaceId=${workspaceId}`, { cookie });
    assert.equal(scans.status, 200);
    assert.equal(scans.body.scans.length, 2);

    // 10. the token is bound to its workspace and cannot reach another one
    const other = await api<{ workspace: { id: string } }>(base, "POST", "/api/v1/workspaces", {
      cookie,
      csrf,
      body: { name: "Other workspace" },
    });
    const foreign = await api(base, "GET", `/api/v1/traces?workspaceId=${other.body.workspace.id}`, { token });
    assert.equal(foreign.status, 403);
  } finally {
    await server.close();
  }
});
