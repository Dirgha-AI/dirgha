/**
 * Deterministic Trace-Safety G3 fixture package for tests and the committed
 * offline fixtures under `src/evidence/fixtures/trace-safety-g3/`.
 *
 * Builds on the deterministic `evidence.release/1` fixture: the same release
 * dossier, ledger and checkpoint, plus a separately signed external anchor
 * (signed by a distinct anchor-authority key), a deployed-instance receipt, a
 * rollback receipt, a safe-stop receipt and the negative variants used by the
 * tests. Every key is derived from a fixed test-only 32-byte seed; no private
 * key file is committed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createPublicKey, type KeyObject } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { toPrivateKeyObject } from "../../../receipts/index.js";
import { canonicalizeJcs, sha256Hex } from "../../canonical.js";
import {
  createEvidenceCheckpoint,
  signEvidenceCheckpoint,
  type EvidenceCheckpoint,
} from "../../checkpoint.js";
import {
  createDeploymentReceipt,
  createEvidenceAnchor,
  createRollbackReceipt,
  deploymentReceiptDigest,
  signDeploymentReceipt,
  signEvidenceAnchor,
  signRollbackReceipt,
  type DeploymentReceipt,
  type EvidenceAnchor,
  type RollbackReceipt,
} from "../../deployment-receipt.js";
import {
  releaseDossierDigest,
  signReleaseDossier,
  type ReleaseProfile,
  type ReleaseTrustStore,
} from "../../release-dossier.js";
import {
  RELEASE_FIXTURE_KEY_IDS,
  RELEASE_FIXTURE_NOW,
  buildReleaseFixturePackage,
  updatePathRefs,
  type ReleaseFixturePackage,
} from "./release-fixtures.js";

export const G3_FIXTURE_NOW = RELEASE_FIXTURE_NOW;
export const G3_ANCHOR_KEY_ID = "anchor-authority-2026";
export const G3_ANCHOR_SEED = 0x7d;

export type G3FixtureKeys = ReleaseFixturePackage["keys"] & { anchor: KeyObject };

export interface G3FixturePackage {
  base: ReleaseFixturePackage;
  keys: G3FixtureKeys;
  trustStore: ReleaseTrustStore;
  profile: ReleaseProfile;
  anchor: EvidenceAnchor;
  deployment: DeploymentReceipt;
  rollback: RollbackReceipt;
  safeStop: RollbackReceipt;
  /** Artifact filename (`anchor.valid.json`, ...) -> JSON text. */
  artifacts: Record<string, string>;
  /** Package name (`valid`, `truncated`) -> relative path -> file text. */
  packages: Record<string, Record<string, string>>;
}

function publicKeyPem(key: KeyObject): string {
  return createPublicKey(key).export({ type: "spki", format: "pem" }).toString();
}

function digest(text: string): string {
  return `sha256:${sha256Hex(text)}`;
}

function artifactText(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** Build the deterministic G3 fixture package in memory. */
export function buildG3FixturePackage(): G3FixturePackage {
  const base = buildReleaseFixturePackage();
  const keys: G3FixtureKeys = {
    ...base.keys,
    anchor: toPrivateKeyObject(Buffer.alloc(32, G3_ANCHOR_SEED)),
  };
  const trustStore: ReleaseTrustStore = {
    schema: base.trustStore.schema,
    keys: [
      ...base.trustStore.keys,
      {
        keyId: G3_ANCHOR_KEY_ID,
        algorithm: "Ed25519",
        publicKeyPem: publicKeyPem(keys.anchor),
        status: "active",
        notBefore: "2026-01-01T00:00:00Z",
        notAfter: "2027-01-01T00:00:00Z",
      },
    ],
  };

  const validDossier = base.validDossier;
  const releaseDigest = releaseDossierDigest(validDossier);
  const release = { releaseId: validDossier.releaseId, releaseDigest };
  const validFiles = base.packages.valid!;
  const checkpoint = JSON.parse(validFiles["annex/checkpoint.json"]!) as EvidenceCheckpoint;

  const profile: ReleaseProfile = {
    schema: "evidence.release-profile/1",
    profileId: "pilot-release-baseline-g3",
    version: "1",
    description:
      "Synthetic pilot profile with deployed-instance receipt, rollback/safe-stop receipt and an externally anchored chain head.",
    required: {
      clauses: [
        ...(base.profile.required.clauses ?? []),
        "chain.anchor",
        "deployment.instance",
        "deployment.observed",
        "rollback.observed",
      ],
      artifacts: [...(base.profile.required.artifacts ?? [])],
    },
    ...(base.profile.expected ? { expected: base.profile.expected } : {}),
  };

  const anchorUnsigned = createEvidenceAnchor({
    anchorId: "anchor-fixture-2026-12-26",
    location: "customer-controlled-store://fixture/anchor",
    release,
    checkpoint,
    issuedAt: "2026-12-26T21:05:00Z",
    timeSource: { id: "fixture-external-log", kind: "external-log", trusted: false },
    signer: { identity: "fixture-anchor-authority@example.test", keyId: G3_ANCHOR_KEY_ID },
  });
  const anchor = signEvidenceAnchor(anchorUnsigned, keys.anchor, G3_ANCHOR_KEY_ID);

  const deploymentUnsigned = createDeploymentReceipt({
    receiptId: "dep-fixture-2026-12-26",
    release,
    instance: {
      instanceId: "inst-fixture-prod-01",
      environment: "fixture-staging",
      configDigest: digest("fixture-instance-config"),
      endpoints: [
        "https://fixture-prod-01.example.test",
        "fixture-prod-01.internal.example.test",
      ],
      region: "eu-central-1",
    },
    deployer: { identity: "fixture-deployer@example.test", keyId: RELEASE_FIXTURE_KEY_IDS.valid },
    startedAt: "2026-12-26T21:10:00Z",
    result: {
      status: "SUCCEEDED",
      observedAt: "2026-12-26T21:12:00Z",
      digest: digest("fixture-deployment-result"),
      observer: { identity: "fixture-observer@example.test", keyId: RELEASE_FIXTURE_KEY_IDS.valid },
      detail: "fixture deployment observed healthy",
    },
  });
  const deployment = signDeploymentReceipt(
    deploymentUnsigned,
    keys.valid,
    RELEASE_FIXTURE_KEY_IDS.valid,
  );
  const deploymentDigest = deploymentReceiptDigest(deployment);

  const rollbackUnsigned = createRollbackReceipt({
    receiptId: "rb-fixture-2026-12-26",
    action: "rollback",
    release,
    instance: {
      instanceId: "inst-fixture-prod-01",
      environment: "fixture-staging",
      endpoints: ["https://fixture-prod-01.example.test"],
    },
    deploymentReceiptDigest: deploymentDigest,
    requestedBy: { identity: "fixture-deployer@example.test", keyId: RELEASE_FIXTURE_KEY_IDS.valid },
    requestedAt: "2026-12-26T21:20:00Z",
    result: {
      status: "SUCCEEDED",
      observedAt: "2026-12-26T21:21:00Z",
      digest: digest("fixture-rollback-result"),
      observer: { identity: "fixture-observer@example.test", keyId: RELEASE_FIXTURE_KEY_IDS.valid },
      detail: "fixture rollback observed",
    },
    restoredTo: { releaseId: "rel-fixture-2026-12-25", version: "0.0.0-fixture-prev" },
  });
  const rollback = signRollbackReceipt(
    rollbackUnsigned,
    keys.valid,
    RELEASE_FIXTURE_KEY_IDS.valid,
  );

  const safeStopUnsigned = createRollbackReceipt({
    receiptId: "ss-fixture-2026-12-26",
    action: "safe-stop",
    release,
    instance: {
      instanceId: "inst-fixture-prod-01",
      environment: "fixture-staging",
      endpoints: ["https://fixture-prod-01.example.test"],
    },
    deploymentReceiptDigest: deploymentDigest,
    requestedBy: { identity: "fixture-deployer@example.test", keyId: RELEASE_FIXTURE_KEY_IDS.valid },
    requestedAt: "2026-12-26T21:22:00Z",
    result: {
      status: "SUCCEEDED",
      observedAt: "2026-12-26T21:22:30Z",
      digest: digest("fixture-safe-stop-result"),
      observer: { identity: "fixture-observer@example.test", keyId: RELEASE_FIXTURE_KEY_IDS.valid },
      detail: "fixture safe-stop observed",
    },
  });
  const safeStop = signRollbackReceipt(
    safeStopUnsigned,
    keys.valid,
    RELEASE_FIXTURE_KEY_IDS.valid,
  );

  const artifacts: Record<string, string> = {};
  artifacts["anchor.valid.json"] = artifactText(anchor);
  artifacts["deployment.valid.json"] = artifactText(deployment);
  artifacts["rollback.valid.json"] = artifactText(rollback);
  artifacts["safe-stop.valid.json"] = artifactText(safeStop);

  // deployment.wrong-digest: validly signed but bound to a different release.
  {
    const wrong = structuredClone(deployment);
    wrong.release.releaseDigest = digest("fixture-other-release");
    artifacts["deployment.wrong-digest.json"] = artifactText(
      signDeploymentReceipt(wrong, keys.valid, RELEASE_FIXTURE_KEY_IDS.valid),
    );
  }
  // deployment.tampered: one field edited after signing.
  {
    const tampered = structuredClone(deployment);
    tampered.instance.instanceId = "inst-fixture-prod-02";
    artifacts["deployment.tampered.json"] = artifactText(tampered);
  }
  // deployment.failed: observed failure.
  {
    const failed = structuredClone(deployment);
    failed.result.status = "FAILED";
    failed.result.detail = "fixture deployment observed unhealthy";
    artifacts["deployment.failed.json"] = artifactText(
      signDeploymentReceipt(failed, keys.valid, RELEASE_FIXTURE_KEY_IDS.valid),
    );
  }
  // deployment.pending: not observed yet.
  {
    const pending = structuredClone(deployment);
    pending.result.status = "PENDING";
    pending.result.observedAt = null;
    delete pending.result.detail;
    artifacts["deployment.pending.json"] = artifactText(
      signDeploymentReceipt(pending, keys.valid, RELEASE_FIXTURE_KEY_IDS.valid),
    );
  }
  // deployment.unknown-key / deployment.expired-key.
  {
    artifacts["deployment.unknown-key.json"] = artifactText(
      signDeploymentReceipt(structuredClone(deployment), keys.untrusted, RELEASE_FIXTURE_KEY_IDS.untrusted),
    );
    artifacts["deployment.expired-key.json"] = artifactText(
      signDeploymentReceipt(structuredClone(deployment), keys.expired, RELEASE_FIXTURE_KEY_IDS.expired),
    );
  }
  // deployment.wrong-environment: validly signed but a different environment
  // than the dossier's declared deployment environment.
  {
    const wrong = structuredClone(deployment);
    wrong.instance.environment = "fixture-production-other";
    artifacts["deployment.wrong-environment.json"] = artifactText(
      signDeploymentReceipt(wrong, keys.valid, RELEASE_FIXTURE_KEY_IDS.valid),
    );
  }
  // deployment.keyid-mismatch: declared actor keyIds differ from signature.kid.
  {
    const mismatch = structuredClone(deployment);
    mismatch.deployer.keyId = "someone-elses-key";
    mismatch.result.observer.keyId = "another-key";
    artifacts["deployment.keyid-mismatch.json"] = artifactText(
      signDeploymentReceipt(mismatch, keys.valid, RELEASE_FIXTURE_KEY_IDS.valid),
    );
  }

  // rollback.not-observed: PENDING with no observedAt.
  {
    const pending = structuredClone(rollback);
    pending.result.status = "PENDING";
    pending.result.observedAt = null;
    delete pending.result.detail;
    artifacts["rollback.not-observed.json"] = artifactText(
      signRollbackReceipt(pending, keys.valid, RELEASE_FIXTURE_KEY_IDS.valid),
    );
  }
  // rollback.failed: observed failure.
  {
    const failed = structuredClone(rollback);
    failed.result.status = "FAILED";
    failed.result.detail = "fixture rollback observed failed";
    artifacts["rollback.failed.json"] = artifactText(
      signRollbackReceipt(failed, keys.valid, RELEASE_FIXTURE_KEY_IDS.valid),
    );
  }
  // rollback.tampered: one field edited after signing.
  {
    const tampered = structuredClone(rollback);
    tampered.result.status = "FAILED";
    artifacts["rollback.tampered.json"] = artifactText(tampered);
  }
  // rollback.wrong-digest: validly signed but bound to a different release.
  {
    const wrong = structuredClone(rollback);
    wrong.release.releaseDigest = digest("fixture-other-release");
    artifacts["rollback.wrong-digest.json"] = artifactText(
      signRollbackReceipt(wrong, keys.valid, RELEASE_FIXTURE_KEY_IDS.valid),
    );
  }
  // rollback.wrong-deployment-link: links a different deployment receipt digest.
  {
    const wrong = structuredClone(rollback);
    wrong.deploymentReceiptDigest = digest("fixture-other-deployment");
    artifacts["rollback.wrong-deployment-link.json"] = artifactText(
      signRollbackReceipt(wrong, keys.valid, RELEASE_FIXTURE_KEY_IDS.valid),
    );
  }
  // rollback.wrong-instance: links the real deployment receipt digest but
  // names a different instance and environment.
  {
    const wrong = structuredClone(rollback);
    wrong.instance.instanceId = "inst-completely-different-99";
    wrong.instance.environment = "some-other-environment";
    artifacts["rollback.wrong-instance.json"] = artifactText(
      signRollbackReceipt(wrong, keys.valid, RELEASE_FIXTURE_KEY_IDS.valid),
    );
  }

  // anchor.mismatch: validly signed but binds a different checkpoint head.
  {
    const mismatch = structuredClone(anchor);
    mismatch.checkpoint.headDigest = digest("fixture-other-head");
    artifacts["anchor.mismatch.json"] = artifactText(
      signEvidenceAnchor(mismatch, keys.anchor, G3_ANCHOR_KEY_ID),
    );
  }
  // anchor.wrong-checkpoint-digest: binds a different checkpoint digest.
  {
    const wrong = structuredClone(anchor);
    wrong.checkpoint.checkpointDigest = digest("fixture-other-checkpoint");
    artifacts["anchor.wrong-checkpoint-digest.json"] = artifactText(
      signEvidenceAnchor(wrong, keys.anchor, G3_ANCHOR_KEY_ID),
    );
  }
  // anchor.wrong-release: validly signed but bound to a different release.
  {
    const wrong = structuredClone(anchor);
    wrong.release.releaseDigest = digest("fixture-other-release");
    artifacts["anchor.wrong-release.json"] = artifactText(
      signEvidenceAnchor(wrong, keys.anchor, G3_ANCHOR_KEY_ID),
    );
  }
  // anchor.stale: issued before the checkpoint it claims to anchor.
  {
    const stale = structuredClone(anchor);
    stale.issuedAt = "2026-12-26T20:59:00Z";
    artifacts["anchor.stale.json"] = artifactText(
      signEvidenceAnchor(stale, keys.anchor, G3_ANCHOR_KEY_ID),
    );
  }
  // anchor.tampered: one field edited after signing.
  {
    const tampered = structuredClone(anchor);
    tampered.location = "customer-controlled-store://fixture/other";
    artifacts["anchor.tampered.json"] = artifactText(tampered);
  }
  // anchor.trusted-time: claims a qualified trusted time source.
  {
    const trusted = structuredClone(anchor);
    trusted.timeSource = { id: "fixture-tsa", kind: "rfc3161", trusted: true };
    artifacts["anchor.trusted-time.json"] = artifactText(
      signEvidenceAnchor(trusted, keys.anchor, G3_ANCHOR_KEY_ID),
    );
  }
  // anchor.future: issued in the future of the fixture verification clock.
  {
    const future = structuredClone(anchor);
    future.issuedAt = "2026-12-26T22:30:00Z";
    artifacts["anchor.future.json"] = artifactText(
      signEvidenceAnchor(future, keys.anchor, G3_ANCHOR_KEY_ID),
    );
  }
  // anchor.unknown-key / anchor.expired-key.
  {
    artifacts["anchor.unknown-key.json"] = artifactText(
      signEvidenceAnchor(structuredClone(anchor), keys.untrusted, RELEASE_FIXTURE_KEY_IDS.untrusted),
    );
    artifacts["anchor.expired-key.json"] = artifactText(
      signEvidenceAnchor(structuredClone(anchor), keys.expired, RELEASE_FIXTURE_KEY_IDS.expired),
    );
  }
  // anchor.keyid-mismatch: declared signer.keyId differs from signature.kid.
  {
    const mismatch = structuredClone(anchor);
    mismatch.signer.keyId = "someone-elses-key";
    artifacts["anchor.keyid-mismatch.json"] = artifactText(
      signEvidenceAnchor(mismatch, keys.anchor, G3_ANCHOR_KEY_ID),
    );
  }

  // truncated: ledger cut to one receipt and the checkpoint re-signed to cover
  // that one receipt, so the standalone chain is valid; the original external
  // anchor still covers two receipts and catches the truncation.
  const packages: Record<string, Record<string, string>> = {
    valid: { ...validFiles },
  };
  {
    const lines = validFiles["annex/ledger.jsonl"]!.trim().split("\n");
    const truncatedLedger = `${lines[0]}\n`;
    const truncatedReceipts = [JSON.parse(lines[0]!) as unknown];
    const truncatedCheckpoint = signEvidenceCheckpoint(
      createEvidenceCheckpoint(truncatedReceipts, "2026-12-26T21:00:00Z"),
      keys.valid,
      RELEASE_FIXTURE_KEY_IDS.valid,
    );
    const truncatedCheckpointText = `${canonicalizeJcs(truncatedCheckpoint)}\n`;
    const dossier = structuredClone(validDossier);
    updatePathRefs(dossier, "annex/ledger.jsonl", truncatedLedger);
    updatePathRefs(dossier, "annex/checkpoint.json", truncatedCheckpointText);
    const signed = signReleaseDossier(dossier, keys.valid, RELEASE_FIXTURE_KEY_IDS.valid);
    packages.truncated = {
      ...validFiles,
      "annex/ledger.jsonl": truncatedLedger,
      "annex/checkpoint.json": truncatedCheckpointText,
      "dossier.json": artifactText(signed),
    };
  }

  return {
    base,
    keys,
    trustStore,
    profile,
    anchor,
    deployment,
    rollback,
    safeStop,
    artifacts,
    packages,
  };
}

/** Write one fixture package (relative path -> text) under `root`. */
export async function writeG3FixturePackage(
  root: string,
  files: Record<string, string>,
): Promise<void> {
  for (const [relativePath, content] of Object.entries(files)) {
    const target = join(root, relativePath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }
}

/** Write the complete committed G3 fixture tree. */
export async function writeG3FixtureTree(root: string): Promise<G3FixturePackage> {
  const fixture = buildG3FixturePackage();
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, "trust-store.json"),
    `${JSON.stringify(fixture.trustStore, null, 2)}\n`,
    "utf8",
  );
  await writeFile(
    join(root, "profile.json"),
    `${JSON.stringify(fixture.profile, null, 2)}\n`,
    "utf8",
  );
  for (const [name, files] of Object.entries(fixture.packages)) {
    await writeG3FixturePackage(join(root, name), files);
  }
  for (const [name, content] of Object.entries(fixture.artifacts)) {
    const target = join(root, "artifacts", name);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }
  return fixture;
}
