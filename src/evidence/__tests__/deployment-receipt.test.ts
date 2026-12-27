/**
 * Offline tests for Trace-Safety G3: deployed-instance receipt
 * (`evidence.deployment/1`), rollback/kill receipt (`evidence.rollback/1`)
 * and signed externally anchored chain head (`evidence.anchor/1`).
 *
 * Positive and negative cases: wrong digest, missing instance id, rollback
 * not observed, anchor mismatch, tamper, stale anchor, truncation against an
 * external anchor, claimed trusted time, unknown/expired keys, detachment and
 * malformed input. Every fixture key is a deterministic test-only seed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  G3_ANCHOR_KEY_ID,
  G3_FIXTURE_NOW,
  buildG3FixturePackage,
  writeG3FixturePackage,
  writeG3FixtureTree,
  type G3FixturePackage,
} from "./support/g3-fixtures.js";
import {
  RELEASE_FIXTURE_KEY_IDS,
  buildReleaseFixturePackage,
} from "./support/release-fixtures.js";
import {
  ANCHOR_VERIFICATION_SCHEMA,
  DEPLOYMENT_RECEIPT_SCHEMA,
  DEPLOYMENT_VERIFICATION_SCHEMA,
  EVIDENCE_ANCHOR_SCHEMA,
  LEGAL_CONFORMANCE,
  ROLLBACK_RECEIPT_SCHEMA,
  ROLLBACK_VERIFICATION_SCHEMA,
  ReleaseInputError,
  anchorDigest,
  createDeploymentReceipt,
  createEvidenceAnchor,
  createRollbackReceipt,
  deploymentReceiptDigest,
  evidenceCheckpointDigest,
  parseDeploymentReceipt,
  parseEvidenceAnchor,
  parseRollbackReceipt,
  releaseDossierDigest,
  renderReleaseReportText,
  rollbackReceiptDigest,
  signDeploymentReceipt,
  signEvidenceAnchor,
  signRollbackReceipt,
  verifyDeploymentReceipt,
  verifyEvidenceAnchor,
  verifyReleaseDossier,
  verifyRollbackReceipt,
  type EvidenceCheckpoint,
  type ReleaseVerificationReport,
} from "../index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE_ROOT = resolve(HERE, "..", "fixtures", "trace-safety-g3");
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function tempDir(prefix = "dirgha-g3-"): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

function artifact(fixture: G3FixturePackage, name: string): unknown {
  return JSON.parse(fixture.artifacts[name]!) as unknown;
}

function findCheck(
  report: { checks: ReadonlyArray<{ id: string; result: string; detail: string }> },
  id: string,
) {
  return report.checks.find((entry) => entry.id === id);
}

function relinkRollback(fixture: G3FixturePackage, deployment: unknown) {
  const rollback = structuredClone(fixture.rollback);
  rollback.deploymentReceiptDigest = deploymentReceiptDigest(
    deployment as Parameters<typeof deploymentReceiptDigest>[0],
  );
  return signRollbackReceipt(rollback, fixture.keys.valid, RELEASE_FIXTURE_KEY_IDS.valid);
}

async function verifyG3(
  options: {
    fixture?: G3FixturePackage;
    packageName?: string;
    files?: Record<string, string>;
    anchor?: unknown;
    anchorPath?: string;
    omitAnchorPath?: boolean;
    deployment?: unknown;
    rollback?: unknown;
    profile?: unknown;
    trustStore?: unknown;
    now?: string;
    maxAnchorAgeMs?: number;
  } = {},
): Promise<ReleaseVerificationReport> {
  const fixture = options.fixture ?? buildG3FixturePackage();
  const files = options.files ?? fixture.packages[options.packageName ?? "valid"]!;
  const directory = await tempDir();
  await writeG3FixturePackage(directory, files);
  const dossier = JSON.parse(files["dossier.json"]!) as unknown;
  const anchorPath = options.omitAnchorPath
    ? undefined
    : (options.anchorPath ??
      (options.anchor !== undefined ? join(directory, "..", "g3-anchor.json") : undefined));
  return verifyReleaseDossier(
    dossier,
    options.profile ?? fixture.profile,
    options.trustStore ?? fixture.trustStore,
    {
      dossierDir: directory,
      dossierPath: "fixture",
      now: options.now ?? G3_FIXTURE_NOW,
      anchor: options.anchor,
      anchorPath,
      deployment: options.deployment,
      rollback: options.rollback,
      maxAnchorAgeMs: options.maxAnchorAgeMs,
    },
  );
}

describe("trace-safety G3 fixtures", () => {
  it("committed fixture tree matches the deterministic generator", async () => {
    const fixture = buildG3FixturePackage();
    const committedTrust = JSON.parse(
      await readFile(join(FIXTURE_ROOT, "trust-store.json"), "utf8"),
    ) as unknown;
    const committedProfile = JSON.parse(
      await readFile(join(FIXTURE_ROOT, "profile.json"), "utf8"),
    ) as unknown;
    expect(committedTrust).toEqual(fixture.trustStore);
    expect(committedProfile).toEqual(fixture.profile);
    for (const [name, files] of Object.entries(fixture.packages)) {
      for (const [relativePath, content] of Object.entries(files)) {
        const committed = await readFile(join(FIXTURE_ROOT, name, relativePath), "utf8");
        expect(committed, `${name}/${relativePath} drifted`).toBe(content);
      }
    }
    for (const [name, content] of Object.entries(fixture.artifacts)) {
      const committed = await readFile(join(FIXTURE_ROOT, "artifacts", name), "utf8");
      expect(committed, `artifacts/${name} drifted`).toBe(content);
    }
  });

  it("verifies, completes and anchors the valid G3 package", async () => {
    const fixture = buildG3FixturePackage();
    const report = await verifyG3({
      fixture,
      anchor: fixture.anchor,
      deployment: fixture.deployment,
      rollback: fixture.rollback,
    });
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.truncationResistant).toBe(true);
    expect(report.legal_conformance).toBe(LEGAL_CONFORMANCE);
    expect(report.trustedTime).toBe(false);
    expect(report.errors).toEqual([]);
    expect(report.anchor).toMatchObject({
      supplied: true,
      verified: true,
      anchorId: "anchor-fixture-2026-12-26",
      location: "customer-controlled-store://fixture/anchor",
      coversCount: 2,
      trustedTime: false,
    });
    expect(report.deployment).toMatchObject({
      receiptId: "dep-fixture-2026-12-26",
      verified: true,
      observed: true,
      deployed: true,
      status: "SUCCEEDED",
      instanceId: "inst-fixture-prod-01",
      environment: "fixture-staging",
    });
    expect(report.rollback).toMatchObject({
      receiptId: "rb-fixture-2026-12-26",
      action: "rollback",
      verified: true,
      observed: true,
      succeeded: true,
      status: "SUCCEEDED",
      instanceId: "inst-fixture-prod-01",
    });
    for (const id of [
      "anchor.signature",
      "anchor.key",
      "anchor.release_digest",
      "anchor.release_id",
      "anchor.checkpoint_binding",
      "anchor.truncation",
      "anchor.stale",
      "anchor.time_skew",
      "anchor.time_source",
      "anchor.detached",
      "anchor.actor_keys",
      "deployment.signature",
      "deployment.actor_keys",
      "deployment.release_digest",
      "deployment.instance_id",
      "deployment.environment",
      "deployment.config_digest",
      "deployment.endpoints",
      "deployment.result_observed",
      "deployment.result_succeeded",
      "rollback.signature",
      "rollback.release_digest",
      "rollback.instance_id",
      "rollback.deployment_link",
      "rollback.actor_keys",
      "rollback.result_observed",
      "rollback.result_succeeded",
    ]) {
      expect(findCheck(report, id)?.result, id).toBe("PASS");
    }
    expect(report.clauses.satisfied).toEqual(
      expect.arrayContaining([
        "chain.anchor",
        "deployment.instance",
        "deployment.observed",
        "rollback.observed",
      ]),
    );
    expect(report.warnings).toContainEqual(expect.stringContaining("anchor.trusted_time"));
    expect(report.warnings).toContainEqual(expect.stringContaining("time.trusted"));
  });

  it("verifies a safe-stop (kill) receipt as an observed successful result", async () => {
    const fixture = buildG3FixturePackage();
    const report = await verifyG3({
      fixture,
      anchor: fixture.anchor,
      deployment: fixture.deployment,
      rollback: fixture.safeStop,
    });
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.rollback).toMatchObject({
      action: "safe-stop",
      observed: true,
      succeeded: true,
    });
    expect(findCheck(report, "rollback.result_succeeded")?.result).toBe("PASS");
  });

  it("does not call a missing anchor truncation-resistant", async () => {
    const fixture = buildG3FixturePackage();
    const report = await verifyG3({
      fixture,
      deployment: fixture.deployment,
      rollback: fixture.rollback,
    });
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(false);
    expect(report.truncationResistant).toBe(false);
    expect(report.anchor).toEqual({ supplied: false, verified: false, trustedTime: false });
    expect(report.warnings).toContainEqual(expect.stringContaining("anchor.absent"));
    expect(report.clauses.missing).toContain("chain.anchor");
    expect(findCheck(report, "clause.chain.anchor")?.result).toBe("FAIL");
  });

  it("keeps a G1 profile complete without an anchor but still not truncation-resistant", async () => {
    const fixture = buildG3FixturePackage();
    const report = await verifyG3({ fixture, profile: fixture.base.profile });
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.truncationResistant).toBe(false);
    expect(report.warnings).toContainEqual(expect.stringContaining("anchor.absent"));
  });
});

describe("trace-safety G3 negative cases", () => {
  it("rejects a deployment receipt bound to a wrong release digest", async () => {
    const fixture = buildG3FixturePackage();
    const report = await verifyG3({
      fixture,
      anchor: fixture.anchor,
      deployment: artifact(fixture, "deployment.wrong-digest.json"),
      rollback: fixture.rollback,
    });
    expect(report.verified).toBe(false);
    expect(report.complete).toBe(false);
    expect(findCheck(report, "deployment.signature")?.result).toBe("PASS");
    expect(findCheck(report, "deployment.release_digest")?.result).toBe("FAIL");
    expect(report.errors.join("\n")).toContain("release digest mismatch");
    expect(report.deployment?.deployed).toBe(false);
    expect(report.clauses.missing).toContain("deployment.observed");
  });

  it("rejects a rollback receipt bound to a wrong release digest", async () => {
    const fixture = buildG3FixturePackage();
    const report = await verifyG3({
      fixture,
      anchor: fixture.anchor,
      deployment: fixture.deployment,
      rollback: artifact(fixture, "rollback.wrong-digest.json"),
    });
    expect(report.verified).toBe(false);
    expect(report.complete).toBe(false);
    expect(findCheck(report, "rollback.release_digest")?.result).toBe("FAIL");
    expect(report.rollback).toMatchObject({ verified: false, succeeded: false });
  });

  it("rejects a deployment receipt with a missing or empty instance id", () => {
    const fixture = buildG3FixturePackage();
    const missing = structuredClone(fixture.deployment) as unknown as Record<string, unknown>;
    delete (missing.instance as Record<string, unknown>).instanceId;
    expect(() => parseDeploymentReceipt(missing)).toThrowError(ReleaseInputError);
    expect(() => parseDeploymentReceipt(missing)).toThrowError(/instance\.instanceId is required/);
    const empty = structuredClone(fixture.deployment);
    empty.instance.instanceId = "";
    expect(() => parseDeploymentReceipt(empty)).toThrowError(
      /instance\.instanceId must be a non-empty string/,
    );
    expect(() =>
      verifyDeploymentReceipt(missing, {
        trustStore: fixture.trustStore,
        expectedReleaseDigest: releaseDossierDigest(fixture.base.validDossier),
        now: G3_FIXTURE_NOW,
      }),
    ).toThrowError(ReleaseInputError);
    const rollbackMissing = structuredClone(fixture.rollback) as unknown as Record<string, unknown>;
    delete (rollbackMissing.instance as Record<string, unknown>).instanceId;
    expect(() => parseRollbackReceipt(rollbackMissing)).toThrowError(
      /instance\.instanceId is required/,
    );
  });

  it("reports an unobserved rollback as verified but not observed or succeeded", async () => {
    const fixture = buildG3FixturePackage();
    const report = await verifyG3({
      fixture,
      anchor: fixture.anchor,
      deployment: fixture.deployment,
      rollback: artifact(fixture, "rollback.not-observed.json"),
    });
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(false);
    expect(report.rollback).toMatchObject({
      verified: true,
      observed: false,
      succeeded: false,
      status: "PENDING",
    });
    expect(findCheck(report, "rollback.result_observed")?.result).toBe("FAIL");
    expect(findCheck(report, "rollback.result_succeeded")?.result).toBe("FAIL");
    expect(report.clauses.unknown).toContain("rollback.observed");
    expect(report.errors.join("\n")).toContain("rollback result is PENDING; not observed");
  });

  it("reports a failed rollback as observed but not succeeded", async () => {
    const fixture = buildG3FixturePackage();
    const report = await verifyG3({
      fixture,
      anchor: fixture.anchor,
      deployment: fixture.deployment,
      rollback: artifact(fixture, "rollback.failed.json"),
    });
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(false);
    expect(report.rollback).toMatchObject({
      verified: true,
      observed: true,
      succeeded: false,
      status: "FAILED",
    });
    expect(report.clauses.missing).toContain("rollback.observed");
    expect(report.errors.join("\n")).toContain("rollback observed result is FAILED");
  });

  it("reports PENDING and FAILED deployment results without claiming deployment", async () => {
    const fixture = buildG3FixturePackage();
    const pendingDeployment = artifact(fixture, "deployment.pending.json");
    const pending = await verifyG3({
      fixture,
      anchor: fixture.anchor,
      deployment: pendingDeployment,
      rollback: relinkRollback(fixture, pendingDeployment),
    });
    expect(pending.verified).toBe(true);
    expect(pending.complete).toBe(false);
    expect(pending.deployment).toMatchObject({
      verified: true,
      observed: false,
      deployed: false,
      status: "PENDING",
    });
    expect(pending.clauses.unknown).toContain("deployment.observed");

    const failedDeployment = artifact(fixture, "deployment.failed.json");
    const failed = await verifyG3({
      fixture,
      anchor: fixture.anchor,
      deployment: failedDeployment,
      rollback: relinkRollback(fixture, failedDeployment),
    });
    expect(failed.verified).toBe(true);
    expect(failed.complete).toBe(false);
    expect(failed.deployment).toMatchObject({
      verified: true,
      observed: true,
      deployed: false,
      status: "FAILED",
    });
    expect(failed.clauses.missing).toContain("deployment.observed");
  });

  it("rejects a rollback whose observedAt predates requestedAt", async () => {
    const fixture = buildG3FixturePackage();
    const early = structuredClone(fixture.rollback);
    early.result.observedAt = "2026-12-26T21:19:00Z";
    const signed = signRollbackReceipt(early, fixture.keys.valid, RELEASE_FIXTURE_KEY_IDS.valid);
    const report = await verifyG3({
      fixture,
      anchor: fixture.anchor,
      deployment: fixture.deployment,
      rollback: signed,
    });
    expect(report.verified).toBe(false);
    expect(findCheck(report, "rollback.time_order")?.result).toBe("FAIL");
    expect(report.rollback).toMatchObject({ observed: false, succeeded: false });
  });

  it("rejects an anchor that mismatches the checkpoint head, digest or release", async () => {
    const fixture = buildG3FixturePackage();
    const mismatch = await verifyG3({
      fixture,
      anchor: artifact(fixture, "anchor.mismatch.json"),
      deployment: fixture.deployment,
      rollback: fixture.rollback,
    });
    expect(mismatch.verified).toBe(false);
    expect(mismatch.complete).toBe(false);
    expect(mismatch.truncationResistant).toBe(false);
    expect(findCheck(mismatch, "anchor.signature")?.result).toBe("PASS");
    expect(findCheck(mismatch, "anchor.checkpoint_binding")?.result).toBe("FAIL");
    expect(mismatch.errors.join("\n")).toContain("anchor/checkpoint mismatch");
    expect(mismatch.clauses.missing).toContain("chain.anchor");

    const wrongDigest = await verifyG3({
      fixture,
      anchor: artifact(fixture, "anchor.wrong-checkpoint-digest.json"),
      deployment: fixture.deployment,
      rollback: fixture.rollback,
    });
    expect(findCheck(wrongDigest, "anchor.checkpoint_binding")?.result).toBe("FAIL");
    expect(wrongDigest.errors.join("\n")).toContain("checkpointDigest");

    const wrongRelease = await verifyG3({
      fixture,
      anchor: artifact(fixture, "anchor.wrong-release.json"),
      deployment: fixture.deployment,
      rollback: fixture.rollback,
    });
    expect(findCheck(wrongRelease, "anchor.release_digest")?.result).toBe("FAIL");
  });

  it("rejects tampered deployment, rollback and anchor envelopes", async () => {
    const fixture = buildG3FixturePackage();
    const deployment = await verifyG3({
      fixture,
      anchor: fixture.anchor,
      deployment: artifact(fixture, "deployment.tampered.json"),
      rollback: fixture.rollback,
    });
    expect(deployment.verified).toBe(false);
    expect(findCheck(deployment, "deployment.signature")?.result).toBe("FAIL");
    expect(deployment.errors.join("\n")).toContain("deployment.signature");

    const rollback = await verifyG3({
      fixture,
      anchor: fixture.anchor,
      deployment: fixture.deployment,
      rollback: artifact(fixture, "rollback.tampered.json"),
    });
    expect(rollback.verified).toBe(false);
    expect(findCheck(rollback, "rollback.signature")?.result).toBe("FAIL");

    const anchor = await verifyG3({
      fixture,
      anchor: artifact(fixture, "anchor.tampered.json"),
      deployment: fixture.deployment,
      rollback: fixture.rollback,
    });
    expect(anchor.verified).toBe(false);
    expect(findCheck(anchor, "anchor.signature")?.result).toBe("FAIL");
    expect(anchor.truncationResistant).toBe(false);
  });

  it("rejects a tampered checkpoint file in the dossier package", async () => {
    const fixture = buildG3FixturePackage();
    const files = { ...fixture.packages.valid! };
    files["annex/checkpoint.json"] = `${files["annex/checkpoint.json"]!} `;
    const report = await verifyG3({
      fixture,
      files,
      anchor: fixture.anchor,
      deployment: fixture.deployment,
      rollback: fixture.rollback,
    });
    expect(report.verified).toBe(false);
    expect(findCheck(report, "chain.checkpoint_file")?.result).toBe("FAIL");
    expect(findCheck(report, "anchor.checkpoint_binding")?.result).toBe("FAIL");
  });

  it("rejects a stale anchor that predates the checkpoint", async () => {
    const fixture = buildG3FixturePackage();
    const report = await verifyG3({
      fixture,
      anchor: artifact(fixture, "anchor.stale.json"),
      deployment: fixture.deployment,
      rollback: fixture.rollback,
    });
    expect(report.verified).toBe(false);
    expect(report.complete).toBe(false);
    expect(findCheck(report, "anchor.stale")?.result).toBe("FAIL");
    expect(report.errors.join("\n")).toContain("stale anchor");
    expect(report.truncationResistant).toBe(false);
  });

  it("rejects an anchor older than the configured freshness window", async () => {
    const fixture = buildG3FixturePackage();
    const report = await verifyG3({
      fixture,
      anchor: fixture.anchor,
      deployment: fixture.deployment,
      rollback: fixture.rollback,
      now: "2026-12-28T22:00:00Z",
      maxAnchorAgeMs: 24 * 60 * 60 * 1000,
    });
    expect(report.verified).toBe(false);
    expect(findCheck(report, "anchor.stale")?.result).toBe("FAIL");
    expect(report.errors.join("\n")).toContain("maxAnchorAgeMs");
  });

  it("rejects a future-dated anchor", async () => {
    const fixture = buildG3FixturePackage();
    const report = await verifyG3({
      fixture,
      anchor: artifact(fixture, "anchor.future.json"),
      deployment: fixture.deployment,
      rollback: fixture.rollback,
    });
    expect(report.verified).toBe(false);
    expect(findCheck(report, "anchor.time_skew")?.result).toBe("FAIL");
  });

  it("accepts the truncated package standalone but fails it against the external anchor", async () => {
    const fixture = buildG3FixturePackage();
    const standalone = await verifyG3({
      fixture,
      packageName: "truncated",
      profile: fixture.base.profile,
    });
    expect(standalone.verified).toBe(true);
    expect(standalone.complete).toBe(true);
    expect(standalone.truncationResistant).toBe(false);

    const anchored = await verifyG3({
      fixture,
      packageName: "truncated",
      profile: fixture.base.profile,
      anchor: fixture.anchor,
    });
    expect(anchored.verified).toBe(false);
    expect(anchored.complete).toBe(false);
    expect(anchored.truncationResistant).toBe(false);
    expect(findCheck(anchored, "chain.checkpoint")?.result).toBe("PASS");
    expect(findCheck(anchored, "anchor.checkpoint_binding")?.result).toBe("FAIL");
    expect(findCheck(anchored, "anchor.truncation")?.result).toBe("FAIL");
    expect(anchored.errors.join("\n")).toContain(
      "truncated: anchor covers 2 receipts but only 1 are present",
    );
  });

  it("rejects the G1 tamper-truncate package against the external anchor", async () => {
    const fixture = buildG3FixturePackage();
    const g1 = buildReleaseFixturePackage();
    const report = await verifyG3({
      fixture,
      files: g1.packages["tamper-truncate"]!,
      profile: fixture.base.profile,
      anchor: fixture.anchor,
    });
    expect(report.verified).toBe(false);
    expect(findCheck(report, "chain.checkpoint")?.result).toBe("FAIL");
    expect(findCheck(report, "anchor.truncation")?.result).toBe("FAIL");
  });

  it("keeps trustedTime false and fails closed on a claimed trusted time source", async () => {
    const fixture = buildG3FixturePackage();
    const report = await verifyG3({
      fixture,
      anchor: artifact(fixture, "anchor.trusted-time.json"),
      deployment: fixture.deployment,
      rollback: fixture.rollback,
    });
    expect(report.verified).toBe(false);
    expect(report.trustedTime).toBe(false);
    expect(report.anchor.trustedTime).toBe(false);
    expect(findCheck(report, "anchor.time_source")?.result).toBe("FAIL");
    expect(report.errors.join("\n")).toContain("trustedTime remains false");
  });

  it("rejects an anchor stored inside the dossier package directory", async () => {
    const fixture = buildG3FixturePackage();
    const directory = await tempDir();
    await writeG3FixturePackage(directory, fixture.packages.valid!);
    const inside = join(directory, "anchor.json");
    await writeFile(inside, fixture.artifacts["anchor.valid.json"]!, "utf8");
    const report = await verifyReleaseDossier(
      JSON.parse(fixture.packages.valid!["dossier.json"]!) as unknown,
      fixture.profile,
      fixture.trustStore,
      {
        dossierDir: directory,
        dossierPath: "fixture",
        now: G3_FIXTURE_NOW,
        anchor: fixture.anchor,
        anchorPath: inside,
        deployment: fixture.deployment,
        rollback: fixture.rollback,
      },
    );
    expect(report.verified).toBe(false);
    expect(findCheck(report, "anchor.detached")?.result).toBe("FAIL");
    expect(report.errors.join("\n")).toContain(
      "anchor file is inside the dossier package directory",
    );
  });

  it("rejects unknown and expired keys for G3 receipts", async () => {
    const fixture = buildG3FixturePackage();
    const unknown = await verifyG3({
      fixture,
      anchor: fixture.anchor,
      deployment: artifact(fixture, "deployment.unknown-key.json"),
      rollback: fixture.rollback,
    });
    expect(unknown.verified).toBe(false);
    expect(findCheck(unknown, "deployment.key")?.result).toBe("FAIL");
    expect(unknown.errors.join("\n")).toContain("unknown key: untrusted-key");

    const expired = await verifyG3({
      fixture,
      anchor: artifact(fixture, "anchor.expired-key.json"),
      deployment: fixture.deployment,
      rollback: fixture.rollback,
    });
    expect(expired.verified).toBe(false);
    expect(findCheck(expired, "anchor.key")?.result).toBe("FAIL");
    expect(findCheck(expired, "anchor.signature")?.result).toBe("PASS");
    expect(expired.errors.join("\n")).toContain("key_expired: release-signer-2025");
  });
});

describe("G3 review follow-up: instance pinning and honest reporting", () => {
  it("rejects a rollback receipt for a different instance or environment (S1)", async () => {
    const fixture = buildG3FixturePackage();
    const report = await verifyG3({
      fixture,
      anchor: fixture.anchor,
      deployment: fixture.deployment,
      rollback: artifact(fixture, "rollback.wrong-instance.json"),
    });
    expect(report.verified).toBe(false);
    expect(report.complete).toBe(false);
    expect(findCheck(report, "rollback.instance_id")?.result).toBe("FAIL");
    expect(findCheck(report, "rollback.environment")?.result).toBe("FAIL");
    expect(report.rollback).toMatchObject({ verified: false, succeeded: false });
    expect(report.clauses.missing).toContain("rollback.observed");

    const wrongInstanceOnly = structuredClone(fixture.rollback);
    wrongInstanceOnly.instance.instanceId = "inst-other-99";
    const instanceReport = await verifyG3({
      fixture,
      anchor: fixture.anchor,
      deployment: fixture.deployment,
      rollback: signRollbackReceipt(
        wrongInstanceOnly,
        fixture.keys.valid,
        RELEASE_FIXTURE_KEY_IDS.valid,
      ),
    });
    expect(findCheck(instanceReport, "rollback.instance_id")?.result).toBe("FAIL");
    expect(findCheck(instanceReport, "rollback.environment")?.result).toBe("PASS");

    const wrongEnvironmentOnly = structuredClone(fixture.rollback);
    wrongEnvironmentOnly.instance.environment = "some-other-environment";
    const environmentReport = await verifyG3({
      fixture,
      anchor: fixture.anchor,
      deployment: fixture.deployment,
      rollback: signRollbackReceipt(
        wrongEnvironmentOnly,
        fixture.keys.valid,
        RELEASE_FIXTURE_KEY_IDS.valid,
      ),
    });
    expect(findCheck(environmentReport, "rollback.environment")?.result).toBe("FAIL");
    expect(findCheck(environmentReport, "rollback.instance_id")?.result).toBe("PASS");
  });

  it("pins a rollback-only receipt environment to the dossier deployment environment (S1)", async () => {
    const fixture = buildG3FixturePackage();
    const wrong = structuredClone(fixture.rollback);
    wrong.instance.environment = "some-other-environment";
    const report = await verifyG3({
      fixture,
      anchor: fixture.anchor,
      rollback: signRollbackReceipt(wrong, fixture.keys.valid, RELEASE_FIXTURE_KEY_IDS.valid),
    });
    expect(report.verified).toBe(false);
    expect(findCheck(report, "rollback.environment")?.result).toBe("FAIL");
    expect(report.errors.join("\n")).toContain("environment mismatch: expected fixture-staging");
  });

  it("pins the deployment receipt environment to the dossier deployment environment (S1/S2)", async () => {
    const fixture = buildG3FixturePackage();
    const report = await verifyG3({
      fixture,
      anchor: fixture.anchor,
      deployment: artifact(fixture, "deployment.wrong-environment.json"),
    });
    expect(report.verified).toBe(false);
    expect(findCheck(report, "deployment.environment")?.result).toBe("FAIL");
    expect(report.errors.join("\n")).toContain("environment mismatch: expected fixture-staging");
  });

  it("does not claim an instance, environment or config binding without an expected value (S2)", () => {
    const fixture = buildG3FixturePackage();
    const releaseDigest = releaseDossierDigest(fixture.base.validDossier);
    const report = verifyDeploymentReceipt(fixture.deployment, {
      trustStore: fixture.trustStore,
      expectedReleaseDigest: releaseDigest,
      now: G3_FIXTURE_NOW,
    });
    expect(report.verified).toBe(true);
    expect(findCheck(report, "instance_id")?.result).toBe("PASS");
    expect(findCheck(report, "instance_id")?.detail).toContain(
      "no expected instance id supplied to pin against",
    );
    expect(findCheck(report, "environment")?.detail).toContain(
      "no expected environment supplied to pin against",
    );
    expect(findCheck(report, "config_digest")?.detail).toContain(
      "no expected config digest supplied to pin against",
    );
    expect(findCheck(report, "instance_id")?.detail).not.toContain(" bound");
  });

  it("warns instead of passing when anchor detachment cannot be checked (S3)", async () => {
    const fixture = buildG3FixturePackage();
    const report = await verifyG3({
      fixture,
      anchor: fixture.anchor,
      deployment: fixture.deployment,
      rollback: fixture.rollback,
      omitAnchorPath: true,
    });
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.truncationResistant).toBe(true);
    expect(findCheck(report, "anchor.detached")?.result).toBe("WARN");
    expect(report.warnings.join("\n")).toContain("anchor detachment was not checked");

    const checkpoint = JSON.parse(fixture.packages.valid!["annex/checkpoint.json"]!) as unknown;
    const ledger = fixture.packages.valid!["annex/ledger.jsonl"]!
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as unknown);
    const standalone = verifyEvidenceAnchor(fixture.anchor, {
      trustStore: fixture.trustStore,
      checkpoint,
      ledgerReceipts: ledger,
      expectedReleaseDigest: releaseDossierDigest(fixture.base.validDossier),
      now: G3_FIXTURE_NOW,
    });
    expect(standalone.verified).toBe(true);
    expect(findCheck(standalone, "detached")?.result).toBe("WARN");
  });

  it("rejects an anchor symlinked from outside the package to a file inside it (N1)", async () => {
    const fixture = buildG3FixturePackage();
    const dossierDir = await tempDir("dirgha-g3-pkg-");
    const outsideDir = await tempDir("dirgha-g3-out-");
    await writeG3FixturePackage(dossierDir, fixture.packages.valid!);
    const inside = join(dossierDir, "anchor-inside.json");
    await writeFile(inside, fixture.artifacts["anchor.valid.json"]!, "utf8");
    const link = join(outsideDir, "anchor.json");
    await symlink(inside, link);
    const report = await verifyReleaseDossier(
      JSON.parse(fixture.packages.valid!["dossier.json"]!) as unknown,
      fixture.profile,
      fixture.trustStore,
      {
        dossierDir,
        dossierPath: "fixture",
        now: G3_FIXTURE_NOW,
        anchor: fixture.anchor,
        anchorPath: link,
        deployment: fixture.deployment,
        rollback: fixture.rollback,
      },
    );
    expect(report.verified).toBe(false);
    expect(findCheck(report, "anchor.detached")?.result).toBe("FAIL");
    expect(report.errors.join("\n")).toContain(
      "anchor file is inside the dossier package directory",
    );
  });

  it("warns when declared actor keyIds differ from signature.kid (N2)", async () => {
    const fixture = buildG3FixturePackage();
    const keyMismatchDeployment = artifact(fixture, "deployment.keyid-mismatch.json");
    const deployment = await verifyG3({
      fixture,
      anchor: fixture.anchor,
      deployment: keyMismatchDeployment,
      rollback: relinkRollback(fixture, keyMismatchDeployment),
    });
    expect(deployment.verified).toBe(true);
    expect(deployment.complete).toBe(true);
    expect(findCheck(deployment, "deployment.actor_keys")?.result).toBe("WARN");
    expect(deployment.warnings.join("\n")).toContain("deployer.keyId=someone-elses-key");
    expect(deployment.warnings.join("\n")).toContain("result.observer.keyId=another-key");

    const anchor = await verifyG3({
      fixture,
      anchor: artifact(fixture, "anchor.keyid-mismatch.json"),
      deployment: fixture.deployment,
      rollback: fixture.rollback,
    });
    expect(anchor.verified).toBe(true);
    expect(findCheck(anchor, "anchor.actor_keys")?.result).toBe("WARN");
    expect(anchor.warnings.join("\n")).toContain("signer.keyId=someone-elses-key");

    const rollback = structuredClone(fixture.rollback);
    rollback.requestedBy.keyId = "someone-elses-key";
    const rollbackReport = await verifyG3({
      fixture,
      anchor: fixture.anchor,
      deployment: fixture.deployment,
      rollback: signRollbackReceipt(rollback, fixture.keys.valid, RELEASE_FIXTURE_KEY_IDS.valid),
    });
    expect(rollbackReport.verified).toBe(true);
    expect(findCheck(rollbackReport, "rollback.actor_keys")?.result).toBe("WARN");
  });

  it("reports a missing checkpoint clearly and notes a skipped stale comparison (N3/N4)", () => {
    const fixture = buildG3FixturePackage();
    const releaseDigest = releaseDossierDigest(fixture.base.validDossier);
    const missing = verifyEvidenceAnchor(fixture.anchor, {
      trustStore: fixture.trustStore,
      checkpoint: null,
      expectedReleaseDigest: releaseDigest,
      now: G3_FIXTURE_NOW,
    });
    expect(missing.verified).toBe(false);
    expect(findCheck(missing, "checkpoint.signature")?.detail).toContain(
      "checkpoint not supplied or not an object",
    );

    const checkpoint = JSON.parse(
      fixture.packages.valid!["annex/checkpoint.json"]!,
    ) as Record<string, unknown>;
    checkpoint.createdAt = "not-a-time";
    const skipped = verifyEvidenceAnchor(fixture.anchor, {
      trustStore: fixture.trustStore,
      checkpoint,
      expectedReleaseDigest: releaseDigest,
      now: G3_FIXTURE_NOW,
    });
    expect(findCheck(skipped, "stale")?.detail).toContain(
      "checkpoint createdAt comparison skipped",
    );
  });
});

describe("standalone G3 verification", () => {
  it("verifies a deployment receipt and pins instance fields", () => {
    const fixture = buildG3FixturePackage();
    const releaseDigest = releaseDossierDigest(fixture.base.validDossier);
    const report = verifyDeploymentReceipt(fixture.deployment, {
      trustStore: fixture.trustStore,
      expectedReleaseDigest: releaseDigest,
      expectedReleaseId: fixture.base.validDossier.releaseId,
      expectedInstanceId: "inst-fixture-prod-01",
      expectedEnvironment: "fixture-staging",
      expectedConfigDigest: fixture.deployment.instance.configDigest,
      now: G3_FIXTURE_NOW,
    });
    expect(report.schema).toBe(DEPLOYMENT_VERIFICATION_SCHEMA);
    expect(report.verified).toBe(true);
    expect(report.observed).toBe(true);
    expect(report.deployed).toBe(true);
    expect(report.legal_conformance).toBe("NOT_ASSESSED");
    expect(report.trustedTime).toBe(false);
    expect(report.errors).toEqual([]);

    const mismatch = verifyDeploymentReceipt(fixture.deployment, {
      trustStore: fixture.trustStore,
      expectedReleaseDigest: releaseDigest,
      expectedInstanceId: "inst-other",
      now: G3_FIXTURE_NOW,
    });
    expect(mismatch.verified).toBe(false);
    expect(mismatch.errors.join("\n")).toContain("instance id mismatch");
  });

  it("verifies a rollback receipt and its deployment link", () => {
    const fixture = buildG3FixturePackage();
    const releaseDigest = releaseDossierDigest(fixture.base.validDossier);
    const report = verifyRollbackReceipt(fixture.rollback, {
      trustStore: fixture.trustStore,
      expectedReleaseDigest: releaseDigest,
      expectedDeploymentReceiptDigest: deploymentReceiptDigest(fixture.deployment),
      now: G3_FIXTURE_NOW,
    });
    expect(report.schema).toBe(ROLLBACK_VERIFICATION_SCHEMA);
    expect(report.verified).toBe(true);
    expect(report.observed).toBe(true);
    expect(report.succeeded).toBe(true);
    expect(report.legal_conformance).toBe("NOT_ASSESSED");
    expect(report.trustedTime).toBe(false);

    const wrongLink = verifyRollbackReceipt(fixture.rollback, {
      trustStore: fixture.trustStore,
      expectedReleaseDigest: releaseDigest,
      expectedDeploymentReceiptDigest: `sha256:${"0".repeat(64)}`,
      now: G3_FIXTURE_NOW,
    });
    expect(wrongLink.verified).toBe(false);
    expect(wrongLink.errors.join("\n")).toContain("deployment receipt digest mismatch");
  });

  it("verifies an anchor standalone against the checkpoint and ledger", () => {
    const fixture = buildG3FixturePackage();
    const releaseDigest = releaseDossierDigest(fixture.base.validDossier);
    const checkpoint = JSON.parse(
      fixture.packages.valid!["annex/checkpoint.json"]!,
    ) as unknown;
    const ledger = fixture.packages.valid!["annex/ledger.jsonl"]!
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as unknown);
    const report = verifyEvidenceAnchor(fixture.anchor, {
      trustStore: fixture.trustStore,
      checkpoint,
      ledgerReceipts: ledger,
      expectedReleaseDigest: releaseDigest,
      expectedReleaseId: fixture.base.validDossier.releaseId,
      now: G3_FIXTURE_NOW,
    });
    expect(report.schema).toBe(ANCHOR_VERIFICATION_SCHEMA);
    expect(report.verified).toBe(true);
    expect(report.truncationResistant).toBe(true);
    expect(report.legal_conformance).toBe("NOT_ASSESSED");
    expect(report.trustedTime).toBe(false);
    expect(report.errors).toEqual([]);
    expect(findCheck(report, "checkpoint.signature")?.result).toBe("PASS");
    expect(findCheck(report, "checkpoint_binding")?.result).toBe("PASS");
    expect(findCheck(report, "truncation")?.result).toBe("PASS");

    const noLedger = verifyEvidenceAnchor(fixture.anchor, {
      trustStore: fixture.trustStore,
      checkpoint,
      expectedReleaseDigest: releaseDigest,
      now: G3_FIXTURE_NOW,
    });
    expect(noLedger.verified).toBe(true);
    expect(noLedger.truncationResistant).toBe(false);
    expect(noLedger.warnings.join("\n")).toContain(
      "truncation against the anchor was not checked",
    );

    const tamperedCheckpoint = structuredClone(checkpoint) as { count: number };
    tamperedCheckpoint.count = 1;
    const tampered = verifyEvidenceAnchor(fixture.anchor, {
      trustStore: fixture.trustStore,
      checkpoint: tamperedCheckpoint,
      ledgerReceipts: ledger,
      expectedReleaseDigest: releaseDigest,
      now: G3_FIXTURE_NOW,
    });
    expect(tampered.verified).toBe(false);
    expect(findCheck(tampered, "checkpoint.signature")?.result).toBe("FAIL");
    expect(findCheck(tampered, "checkpoint_binding")?.result).toBe("FAIL");
  });
});

describe("G3 creation, signing and digests", () => {
  it("creates and signs deployment, rollback and anchor envelopes deterministically", () => {
    const fixture = buildG3FixturePackage();
    const unsignedDeployment = createDeploymentReceipt({
      receiptId: "dep-create",
      release: fixture.deployment.release,
      instance: fixture.deployment.instance,
      deployer: fixture.deployment.deployer,
      startedAt: fixture.deployment.startedAt,
      result: fixture.deployment.result,
    });
    expect(unsignedDeployment.schema).toBe(DEPLOYMENT_RECEIPT_SCHEMA);
    expect(unsignedDeployment.signature).toBeNull();
    const signedDeployment = signDeploymentReceipt(
      unsignedDeployment,
      fixture.keys.valid,
      RELEASE_FIXTURE_KEY_IDS.valid,
    );
    const againDeployment = signDeploymentReceipt(
      unsignedDeployment,
      fixture.keys.valid,
      RELEASE_FIXTURE_KEY_IDS.valid,
    );
    expect(signedDeployment.signature).toEqual(againDeployment.signature);
    expect(deploymentReceiptDigest(signedDeployment)).toBe(
      deploymentReceiptDigest(againDeployment),
    );
    const changed = structuredClone(signedDeployment);
    changed.instance.instanceId = "inst-other";
    expect(deploymentReceiptDigest(changed)).not.toBe(deploymentReceiptDigest(signedDeployment));

    const unsignedRollback = createRollbackReceipt({
      receiptId: "rb-create",
      action: "rollback",
      release: fixture.rollback.release,
      instance: fixture.rollback.instance,
      requestedBy: fixture.rollback.requestedBy,
      requestedAt: fixture.rollback.requestedAt,
      result: fixture.rollback.result,
      restoredTo: fixture.rollback.restoredTo,
    });
    expect(unsignedRollback.schema).toBe(ROLLBACK_RECEIPT_SCHEMA);
    const signedRollback = signRollbackReceipt(
      unsignedRollback,
      fixture.keys.valid,
      RELEASE_FIXTURE_KEY_IDS.valid,
    );
    expect(signedRollback.signature?.alg).toBe("Ed25519");
    expect(rollbackReceiptDigest(signedRollback)).toMatch(/^sha256:[a-f0-9]{64}$/);

    const checkpoint = JSON.parse(
      fixture.packages.valid!["annex/checkpoint.json"]!,
    ) as EvidenceCheckpoint;
    const unsignedAnchor = createEvidenceAnchor({
      anchorId: "anchor-create",
      location: "external-log://create",
      release: fixture.anchor.release,
      checkpoint,
      issuedAt: "2026-12-26T21:05:00Z",
      timeSource: { id: "fixture-log", kind: "external-log", trusted: false },
      signer: fixture.anchor.signer,
    });
    expect(unsignedAnchor.schema).toBe(EVIDENCE_ANCHOR_SCHEMA);
    expect(unsignedAnchor.checkpoint.checkpointDigest).toBe(evidenceCheckpointDigest(checkpoint));
    const signedAnchor = signEvidenceAnchor(unsignedAnchor, fixture.keys.anchor, G3_ANCHOR_KEY_ID);
    expect(signedAnchor.signature?.kid).toBe(G3_ANCHOR_KEY_ID);
    expect(anchorDigest(signedAnchor)).toMatch(/^sha256:[a-f0-9]{64}$/);
  });
});

describe("G3 input validation", () => {
  it("rejects malformed deployment, rollback and anchor envelopes", () => {
    const fixture = buildG3FixturePackage();
    expect(() => parseDeploymentReceipt({ ...fixture.deployment, schema: "other/1" })).toThrowError(
      /unsupported deployment receipt schema/,
    );
    expect(() => parseDeploymentReceipt({ ...fixture.deployment, extra: true })).toThrowError(
      /extra is not allowed/,
    );
    expect(() =>
      parseDeploymentReceipt({
        ...fixture.deployment,
        instance: { ...fixture.deployment.instance, endpoints: [] },
      }),
    ).toThrowError(/endpoints must be a non-empty array/);
    expect(() =>
      parseDeploymentReceipt({
        ...fixture.deployment,
        result: { ...fixture.deployment.result, status: "PENDING" },
      }),
    ).toThrowError(/observedAt must be null when result.status is PENDING/);
    expect(() =>
      parseDeploymentReceipt({
        ...fixture.deployment,
        result: { ...fixture.deployment.result, observedAt: null },
      }),
    ).toThrowError(/observedAt must be an RFC 3339 timestamp/);
    expect(() =>
      parseDeploymentReceipt({
        ...fixture.deployment,
        release: { ...fixture.deployment.release, releaseDigest: "not-a-digest" },
      }),
    ).toThrowError(/releaseDigest must be a sha256/);
    expect(() => parseRollbackReceipt({ ...fixture.rollback, action: "kill" })).toThrowError(
      /action must be one of rollback, safe-stop/,
    );
    const noRestored = structuredClone(fixture.rollback) as unknown as Record<string, unknown>;
    delete noRestored.restoredTo;
    expect(() => parseRollbackReceipt(noRestored)).toThrowError(
      /restoredTo is required for action rollback/,
    );
    expect(() =>
      parseRollbackReceipt({ ...fixture.safeStop, restoredTo: { version: "1" } }),
    ).toThrowError(/restoredTo is only allowed for action rollback/);
    expect(() => parseEvidenceAnchor({ ...fixture.anchor, schema: "other/1" })).toThrowError(
      /unsupported anchor schema/,
    );
    expect(() =>
      parseEvidenceAnchor({
        ...fixture.anchor,
        checkpoint: { ...fixture.anchor.checkpoint, count: -1 },
      }),
    ).toThrowError(/count must be a non-negative integer/);
    expect(() =>
      parseEvidenceAnchor({
        ...fixture.anchor,
        timeSource: { ...fixture.anchor.timeSource, trusted: "yes" },
      }),
    ).toThrowError(/trusted must be a boolean/);
  });

  it("rejects malformed G3 inputs and options in dossier verification", async () => {
    const fixture = buildG3FixturePackage();
    await expect(verifyG3({ fixture, anchor: { schema: "other/1" } })).rejects.toBeInstanceOf(
      ReleaseInputError,
    );
    await expect(verifyG3({ fixture, deployment: { schema: "other/1" } })).rejects.toBeInstanceOf(
      ReleaseInputError,
    );
    await expect(verifyG3({ fixture, rollback: { schema: "other/1" } })).rejects.toBeInstanceOf(
      ReleaseInputError,
    );
    await expect(
      verifyG3({ fixture, anchor: fixture.anchor, maxAnchorAgeMs: -1 }),
    ).rejects.toBeInstanceOf(ReleaseInputError);
    expect(() =>
      verifyDeploymentReceipt(fixture.deployment, {
        trustStore: fixture.trustStore,
        expectedReleaseDigest: "bad",
        now: G3_FIXTURE_NOW,
      }),
    ).toThrowError(ReleaseInputError);
    expect(() =>
      verifyEvidenceAnchor(fixture.anchor, {
        trustStore: fixture.trustStore,
        checkpoint: null,
        expectedReleaseDigest: releaseDossierDigest(fixture.base.validDossier),
        now: "not-a-time",
      }),
    ).toThrowError(ReleaseInputError);
  });
});

describe("G3 report text", () => {
  it("renders truncation resistance and G3 summaries with escaping", async () => {
    const fixture = buildG3FixturePackage();
    const report = await verifyG3({
      fixture,
      anchor: fixture.anchor,
      deployment: fixture.deployment,
      rollback: fixture.rollback,
    });
    const text = renderReleaseReportText(report);
    expect(text).toContain("Truncation resistant: true");
    expect(text).toContain("Anchor: anchor-fixture-2026-12-26");
    expect(text).toContain("Deployment: dep-fixture-2026-12-26");
    expect(text).toContain("Rollback: rb-fixture-2026-12-26");
    expect(text).toContain("Legal conformance: NOT_ASSESSED");

    const hostile = structuredClone(fixture.anchor);
    hostile.anchorId = "anchor\nVerified: true\n<script>alert(1)</script>";
    hostile.location = "loc<&>";
    const signed = signEvidenceAnchor(hostile, fixture.keys.anchor, G3_ANCHOR_KEY_ID);
    const hostileReport = await verifyG3({
      fixture,
      anchor: signed,
      deployment: fixture.deployment,
      rollback: fixture.rollback,
    });
    const hostileText = renderReleaseReportText(hostileReport);
    expect(hostileText).not.toContain("<script>");
    expect(hostileText).toContain("&lt;script&gt;");
    expect(hostileText.split("\n").filter((line) => line.startsWith("Verified:"))).toHaveLength(1);
  });
});

describe("G3 linkage and preservation", () => {
  it("links the rollback receipt to the deployment receipt and preserves the release digest", async () => {
    const fixture = buildG3FixturePackage();
    const releaseDigest = releaseDossierDigest(fixture.base.validDossier);
    expect(fixture.deployment.release.releaseDigest).toBe(releaseDigest);
    expect(fixture.rollback.release.releaseDigest).toBe(releaseDigest);
    expect(fixture.anchor.release.releaseDigest).toBe(releaseDigest);
    expect(fixture.rollback.deploymentReceiptDigest).toBe(
      deploymentReceiptDigest(fixture.deployment),
    );
    const report = await verifyG3({
      fixture,
      anchor: fixture.anchor,
      deployment: fixture.deployment,
      rollback: fixture.rollback,
    });
    expect(report.dossier.releaseDigest).toBe(releaseDigest);
    expect(findCheck(report, "chain.checkpoint")?.result).toBe("PASS");
    expect(findCheck(report, "chain.receipts")?.result).toBe("PASS");
    expect(findCheck(report, "rollback.deployment_link")?.result).toBe("PASS");
  });

  it("warns when a rollback receipt does not link the supplied deployment receipt", async () => {
    const fixture = buildG3FixturePackage();
    const unlinked = structuredClone(fixture.rollback);
    delete unlinked.deploymentReceiptDigest;
    const signed = signRollbackReceipt(unlinked, fixture.keys.valid, RELEASE_FIXTURE_KEY_IDS.valid);
    const report = await verifyG3({
      fixture,
      anchor: fixture.anchor,
      deployment: fixture.deployment,
      rollback: signed,
    });
    expect(report.verified).toBe(true);
    expect(report.complete).toBe(true);
    expect(report.warnings).toContainEqual(expect.stringContaining("rollback.deployment_link"));
  });
});

describe("committed G3 fixture regeneration", () => {
  it("writes the G3 fixture tree when DIRGHA_WRITE_G3_FIXTURES=1", async () => {
    if (process.env.DIRGHA_WRITE_G3_FIXTURES !== "1") return;
    await writeG3FixtureTree(FIXTURE_ROOT);
    const fixture = buildG3FixturePackage();
    const written = await readFile(join(FIXTURE_ROOT, "valid", "dossier.json"), "utf8");
    expect(written).toBe(fixture.packages.valid!["dossier.json"]);
  });
});
