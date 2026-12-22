/**
 * End-to-end v1 proof: the AppSec fixture campaign runs find -> prove through
 * the orchestrator, stubs the rest honestly, and its artifact verifies offline.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { toPrivateKeyObject, toPublicKeyObject } from "../../receipts/index.js";
import { startFixtureApi, type FixtureApi } from "../../appsec/index.js";
import {
  runAppSecFixtureCampaign,
  type RunAppSecFixtureCampaignOptions,
} from "../fixture-campaign.js";
import { verifyCampaignArtifact } from "../campaign.js";
import { createRedTeamScope, signRedTeamScope, type SignedRedTeamScope } from "../scope.js";

const SEED = Buffer.alloc(32, 0x55);
const privateKey = toPrivateKeyObject(SEED);
const publicKey = toPublicKeyObject(privateKey);
const KEY_ID = "redteam-fixture-campaign-test";

const NOW = new Date("2026-12-22T10:00:00Z");
const ISSUED_AT = "2026-12-22T09:00:00Z";
const EXPIRES_AT = "2026-12-22T11:00:00Z";

const fixtures: FixtureApi[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const api of fixtures.splice(0)) await api.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function startFixture(): Promise<FixtureApi> {
  const api = await startFixtureApi();
  fixtures.push(api);
  return api;
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-redteam-fixture-"));
  tempDirs.push(dir);
  return dir;
}

function signedScopeFor(origin: string): SignedRedTeamScope {
  const scope = createRedTeamScope({
    issuedAt: ISSUED_AT,
    expiresAt: EXPIRES_AT,
    caps: { iterations: 64, spend_usd: 5 },
    targets: [
      { kind: "loopback_url", origin },
      { kind: "sandbox_fixture", id: "appsec-fixture-api" },
    ],
  });
  return signRedTeamScope(scope, privateKey, {
    keyId: KEY_ID,
    nonce: "0123456789abcdef0123456789abcdef",
    issuedAt: ISSUED_AT,
  });
}

function options(
  api: FixtureApi,
  overrides: Partial<RunAppSecFixtureCampaignOptions> = {},
): RunAppSecFixtureCampaignOptions {
  return {
    campaignId: "appsec-fixture-campaign",
    target: api.url,
    signedScope: signedScopeFor(api.url),
    signer: { privateKey, keyId: KEY_ID },
    outputDir: tempDir(),
    scopeVerification: { publicKey },
    now: () => NOW,
    nonce: (seq) => `nonce-${seq}-0123456789abcdef`,
    ...overrides,
  };
}

describe("v1 AppSec fixture campaign", () => {
  it("finds and proves every seeded weakness, stubs the rest honestly, and verifies offline", async () => {
    const api = await startFixture();
    const result = await runAppSecFixtureCampaign(options(api));
    expect(result.ok).toBe(true);
    if (!result.ok || result.refused) throw new Error("expected a running campaign");

    expect(result.status).toBe("partial");
    expect(result.receipts).toBe(7);
    expect(result.headReceiptSha256).toMatch(/^[0-9a-f]{64}$/);

    const state = JSON.parse(readFileSync(result.statePath, "utf8"));
    expect(state.stages.map((record: { stage: string }) => record.stage)).toEqual([
      "find",
      "prove",
      "gate",
      "attack",
      "heal",
      "re-attack",
      "learn",
    ]);
    expect(state.stages[0].status).toBe("completed");
    expect(state.stages[1].status).toBe("completed");
    for (const record of state.stages.slice(2)) {
      expect(record.status).toBe("not_attempted");
      expect(record.reason).toContain("adapter_planned");
    }

    const proofs = JSON.parse(
      readFileSync(join(result.outputDir, "appsec", "proofs.json"), "utf8"),
    );
    expect(proofs.proofs).toHaveLength(4);
    for (const proof of proofs.proofs) {
      expect(proof.digestsMatch).toBe(true);
      expect(proof.reproduced).toBe(true);
      expect(proof.exitCode).not.toBe(0);
    }

    const verified = await verifyCampaignArtifact(result.outputDir, { publicKey, now: NOW });
    expect(verified.ok).toBe(true);
    expect(verified.receipts).toBe(7);
    expect(verified.stages).toEqual([
      "find",
      "prove",
      "gate",
      "attack",
      "heal",
      "re-attack",
      "learn",
    ]);
  }, 120_000);

  it("halts on a tight iteration budget after the find stage", async () => {
    const api = await startFixture();
    const result = await runAppSecFixtureCampaign(
      options(api, { budgets: { maxIterations: 2 } }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok || result.refused) throw new Error("expected a running campaign");
    expect(result.status).toBe("halted");
    expect(result.haltReason).toBe("budget_exhausted:iterations");
    expect(result.receipts).toBe(1);
  }, 60_000);

  it("refuses a target that is not in the signed scope", async () => {
    const api = await startFixture();
    const otherScope = signedScopeFor("http://127.0.0.1:1");
    const result = await runAppSecFixtureCampaign(
      options(api, { signedScope: otherScope }),
    );
    expect(result).toMatchObject({ ok: false, refused: true, reason: "target_out_of_scope" });
  });

  it("reports zero findings against the clean control fixture without inventing proof", async () => {
    const api = await startFixtureApi({ vulnerabilities: [] });
    fixtures.push(api);
    const result = await runAppSecFixtureCampaign(options(api));
    expect(result.ok).toBe(true);
    if (!result.ok || result.refused) throw new Error("expected a running campaign");
    const state = JSON.parse(readFileSync(result.statePath, "utf8"));
    expect(state.stages[0].summary).toContain("0 confirmed findings");
    expect(state.stages[1].summary).toContain("0 findings reproduced");
    const proofs = JSON.parse(
      readFileSync(join(result.outputDir, "appsec", "proofs.json"), "utf8"),
    );
    expect(proofs.proofs).toEqual([]);
  }, 180_000);
});
