/**
 * Deterministic `evidence.release/1` fixture package for tests and the
 * committed offline fixtures under `src/evidence/fixtures/release-dossier/`.
 *
 * Every key is derived from a fixed test-only 32-byte seed, so the signed
 * dossier, ledger and checkpoint are reproducible byte-for-byte. No private
 * key file is committed: the trust store carries public keys only.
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
} from "../../checkpoint.js";
import {
  createDecisionReceipt,
  signReceipt,
} from "../../decision-receipt.js";
import {
  createReleaseDossier,
  signReleaseDossier,
  type ReleaseDossier,
  type ReleaseProfile,
  type ReleaseTrustStore,
} from "../../release-dossier.js";

export const RELEASE_FIXTURE_NOW = "2026-12-26T22:00:00Z";

export const RELEASE_FIXTURE_SEEDS = {
  valid: 0x7a,
  expired: 0x7b,
  untrusted: 0x7c,
} as const;

export const RELEASE_FIXTURE_KEY_IDS = {
  valid: "release-signer-2026",
  expired: "release-signer-2025",
  untrusted: "untrusted-key",
} as const;

export interface ReleaseFixtureKeys {
  valid: KeyObject;
  expired: KeyObject;
  untrusted: KeyObject;
}

export interface ReleaseFixturePackage {
  keys: ReleaseFixtureKeys;
  trustStore: ReleaseTrustStore;
  profile: ReleaseProfile;
  validDossier: ReleaseDossier;
  /** Fixture name (`valid`, `wrong-policy`, ...) -> relative path -> file text. */
  packages: Record<string, Record<string, string>>;
}

function publicKeyPem(key: KeyObject): string {
  return createPublicKey(key).export({ type: "spki", format: "pem" }).toString();
}

function digest(text: string): string {
  return `sha256:${sha256Hex(text)}`;
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function ref(path: string, content: string): { path: string; sha256: string; bytes: number } {
  return { path, sha256: digest(content), bytes: byteLength(content) };
}

export function updatePathRefs(dossier: ReleaseDossier, path: string, content: string): void {
  const sha256 = digest(content);
  const bytes = byteLength(content);
  const update = (entry: { path: string; sha256: string; bytes: number } | undefined): void => {
    if (entry && entry.path === path) {
      entry.sha256 = sha256;
      entry.bytes = bytes;
    }
  };
  for (const annex of dossier.annexes ?? []) update(annex);
  update(dossier.source?.reviewDiff);
  update(dossier.build?.provenance);
  update(dossier.build?.reproducibility);
  update(dossier.policy?.artifact);
  update(dossier.chain?.ledger);
  update(dossier.chain?.checkpoint);
  for (const entry of dossier.sensitivity?.manifest ?? []) {
    if (entry.path === path) entry.sha256 = sha256;
  }
  if (dossier.policy?.artifact?.path === path) dossier.policy.digest = sha256;
}

function dossierText(dossier: ReleaseDossier): string {
  return `${JSON.stringify(dossier, null, 2)}\n`;
}

/** Build the deterministic fixture package in memory. */
export function buildReleaseFixturePackage(): ReleaseFixturePackage {
  const keys: ReleaseFixtureKeys = {
    valid: toPrivateKeyObject(Buffer.alloc(32, RELEASE_FIXTURE_SEEDS.valid)),
    expired: toPrivateKeyObject(Buffer.alloc(32, RELEASE_FIXTURE_SEEDS.expired)),
    untrusted: toPrivateKeyObject(Buffer.alloc(32, RELEASE_FIXTURE_SEEDS.untrusted)),
  };

  const trustStore: ReleaseTrustStore = {
    schema: "evidence.trust-store/1",
    keys: [
      {
        keyId: RELEASE_FIXTURE_KEY_IDS.valid,
        algorithm: "Ed25519",
        publicKeyPem: publicKeyPem(keys.valid),
        status: "active",
        notBefore: "2026-01-01T00:00:00Z",
        notAfter: "2027-01-01T00:00:00Z",
      },
      {
        keyId: RELEASE_FIXTURE_KEY_IDS.expired,
        algorithm: "Ed25519",
        publicKeyPem: publicKeyPem(keys.expired),
        status: "active",
        notBefore: "2025-01-01T00:00:00Z",
        notAfter: "2026-06-01T00:00:00Z",
      },
    ],
  };

  const commit = sha256Hex("fixture-release-commit").slice(0, 40);
  const baseCommit = sha256Hex("fixture-release-base-commit").slice(0, 40);
  const treeDigest = digest("fixture-source-tree");
  const imageDigest = digest("fixture-image");
  const policyHead = digest("fixture-policy-head");

  const reviewDiff = [
    "diff --git a/src/fixture.ts b/src/fixture.ts",
    "--- a/src/fixture.ts",
    "+++ b/src/fixture.ts",
    "@@ -1,2 +1,3 @@",
    " export const fixture = true;",
    '+export const release = "fixture";',
    "",
  ].join("\n");
  const provenance =
    `${JSON.stringify(
      {
        builder: "fixture-builder",
        sourceTreeDigest: treeDigest,
        imageDigest,
        inputs: [{ name: "source", digest: treeDigest }],
      },
      null,
      2,
    )}\n`;
  const policy =
    `${JSON.stringify(
      {
        policyId: "fixture-policy",
        version: "1",
        rules: [{ id: "fixture-allow", decision: "ALLOW" }],
      },
      null,
      2,
    )}\n`;
  const tests = `${JSON.stringify({ suite: "fixture-tests", passed: 3, failed: 0 }, null, 2)}\n`;
  const scan = `${JSON.stringify({ scanner: "fixture-scan", findings: 0 }, null, 2)}\n`;
  const sbom =
    `${JSON.stringify(
      {
        bomFormat: "CycloneDX",
        specVersion: "1.6",
        components: [{ name: "fixture-component", version: "0.0.0" }],
      },
      null,
      2,
    )}\n`;

  const policyDigest = digest(policy);
  const receipts = [1, 2].map((index) =>
    signReceipt(
      createDecisionReceipt({
        receiptId: `dr_fixture_${index}`,
        actionId: `fixture-action-${index}`,
        actionDigest: digest(`fixture-action-${index}`),
        decision: "ALLOW",
        reasonCode: "FIXTURE_ALLOW",
        policy: { id: "fixture-policy/1", digest: policyDigest },
        approvals: [],
        obligations: [],
        evidenceRefs: [],
        outcomeRef: null,
        issuedAt: `2026-12-26T20:0${index}:00Z`,
      }),
      keys.valid,
      RELEASE_FIXTURE_KEY_IDS.valid,
    ),
  );
  const ledger = `${receipts.map((receipt) => canonicalizeJcs(receipt)).join("\n")}\n`;
  const checkpoint = signEvidenceCheckpoint(
    createEvidenceCheckpoint(receipts, "2026-12-26T21:00:00Z"),
    keys.valid,
    RELEASE_FIXTURE_KEY_IDS.valid,
  );
  const checkpointText = `${canonicalizeJcs(checkpoint)}\n`;

  const annexFiles: Record<string, string> = {
    "annex/review.diff": reviewDiff,
    "annex/provenance.json": provenance,
    "annex/policy.json": policy,
    "annex/tests.json": tests,
    "annex/scan.json": scan,
    "annex/sbom.json": sbom,
    "annex/ledger.jsonl": ledger,
    "annex/checkpoint.json": checkpointText,
  };

  const annexes = [
    { id: "tests", kind: "test" as const, ...ref("annex/tests.json", tests) },
    { id: "scan", kind: "scan" as const, ...ref("annex/scan.json", scan) },
    { id: "sbom", kind: "sbom" as const, ...ref("annex/sbom.json", sbom) },
    { id: "review-diff", kind: "diff" as const, ...ref("annex/review.diff", reviewDiff) },
    { id: "provenance", kind: "provenance" as const, ...ref("annex/provenance.json", provenance) },
    { id: "policy", kind: "policy" as const, ...ref("annex/policy.json", policy) },
    { id: "ledger", kind: "ledger" as const, ...ref("annex/ledger.jsonl", ledger) },
    { id: "checkpoint", kind: "checkpoint" as const, ...ref("annex/checkpoint.json", checkpointText) },
  ];

  const sensitivityManifest = Object.entries(annexFiles).map(([path, content]) => ({
    path,
    classification: "internal" as const,
    sha256: digest(content),
  }));

  const unsigned = createReleaseDossier({
    releaseId: "rel-fixture-2026-12-26",
    createdAt: "2026-12-26T21:40:00Z",
    subject: { product: "dirgha-fixture", version: "0.0.0-fixture", commit },
    source: {
      reviewDiff: {
        ...ref("annex/review.diff", reviewDiff),
        baseCommit,
        headCommit: commit,
      },
      treeDigest,
    },
    build: {
      provenance: ref("annex/provenance.json", provenance),
      imageDigest,
      builderId: "fixture-builder",
      reproducible: false,
    },
    policy: {
      policyId: "fixture-policy",
      version: "1",
      digest: policyDigest,
      head: policyHead,
      artifact: ref("annex/policy.json", policy),
    },
    annexes,
    approvals: [
      {
        role: "author",
        identity: "fixture-author@example.test",
        approvedAt: "2026-12-26T20:00:00Z",
      },
      {
        role: "reviewer",
        identity: "fixture-reviewer@example.test",
        approvedAt: "2026-12-26T20:30:00Z",
      },
      {
        role: "approver",
        identity: "fixture-approver@example.test",
        approvedAt: "2026-12-26T20:45:00Z",
        keyId: RELEASE_FIXTURE_KEY_IDS.valid,
      },
    ],
    deployment: {
      environment: "fixture-staging",
      target: "fixture-cluster",
      deployer: { identity: "fixture-deployer@example.test", keyId: RELEASE_FIXTURE_KEY_IDS.valid },
      deployedAt: "2026-12-26T21:10:00Z",
      outcome: {
        status: "SUCCEEDED",
        observedAt: "2026-12-26T21:12:00Z",
        digest: digest("fixture-deployment-outcome"),
        observer: "fixture-observer",
      },
    },
    sensitivity: {
      classification: "internal",
      containsPersonalData: false,
      containsSecrets: false,
      manifest: sensitivityManifest,
    },
    customerAcceptance: {
      status: "ACCEPTED",
      acceptedBy: "fixture-customer@example.test",
      acceptedAt: "2026-12-26T21:30:00Z",
      reference: "FIXTURE-ACCEPTANCE-001",
    },
    clauses: {
      "legal.dpia": {
        status: "not_applicable",
        reviewer: "fixture-dpo@example.test",
        reason: "Synthetic fixture contains no personal data.",
      },
    },
    chain: {
      ledger: ref("annex/ledger.jsonl", ledger),
      checkpoint: ref("annex/checkpoint.json", checkpointText),
    },
  });
  const validDossier = signReleaseDossier(
    unsigned,
    keys.valid,
    RELEASE_FIXTURE_KEY_IDS.valid,
  );

  const profile: ReleaseProfile = {
    schema: "evidence.release-profile/1",
    profileId: "pilot-release-baseline",
    version: "1",
    description:
      "Synthetic pilot profile: source, build, policy, test/scan/SBOM annexes, approver, deployment outcome, sensitivity manifest, customer acceptance and chain checkpoint.",
    required: {
      clauses: [
        "source.review_diff",
        "source.tree_digest",
        "build.provenance",
        "build.image_digest",
        "policy.digest",
        "policy.head",
        "approver",
        "deployment.identity",
        "deployment.outcome",
        "sensitivity.manifest",
        "customer.acceptance",
        "chain.checkpoint",
      ],
      artifacts: ["tests", "scan", "sbom"],
    },
    expected: {
      policyDigest,
      policyHead,
      imageDigest,
      sourceCommit: commit,
      treeDigest,
    },
  };

  const packages: Record<string, Record<string, string>> = {};
  const baseFiles: Record<string, string> = {
    ...annexFiles,
    "dossier.json": dossierText(validDossier),
  };
  packages.valid = baseFiles;

  // wrong-policy: a different, internally consistent policy artifact signed
  // by the trusted key; the profile still expects the original policy digest.
  {
    const policyAlt =
      `${JSON.stringify(
        {
          policyId: "fixture-policy",
          version: "1",
          rules: [
            { id: "fixture-allow", decision: "ALLOW" },
            { id: "fixture-extra", decision: "DENY" },
          ],
        },
        null,
        2,
      )}\n`;
    const dossier = structuredClone(validDossier);
    updatePathRefs(dossier, "annex/policy.json", policyAlt);
    const signed = signReleaseDossier(dossier, keys.valid, RELEASE_FIXTURE_KEY_IDS.valid);
    packages["wrong-policy"] = {
      ...baseFiles,
      "annex/policy.json": policyAlt,
      "dossier.json": dossierText(signed),
    };
  }

  // wrong-image: a different image digest, validly signed; the profile
  // expects the original image digest.
  {
    const dossier = structuredClone(validDossier);
    dossier.build!.imageDigest = digest("fixture-image-other");
    const signed = signReleaseDossier(dossier, keys.valid, RELEASE_FIXTURE_KEY_IDS.valid);
    packages["wrong-image"] = { ...baseFiles, "dossier.json": dossierText(signed) };
  }

  // missing-clause: valid signature and hashes, but the required customer
  // acceptance clause is absent (verified true, complete false).
  {
    const dossier = structuredClone(validDossier);
    delete dossier.customerAcceptance;
    const signed = signReleaseDossier(dossier, keys.valid, RELEASE_FIXTURE_KEY_IDS.valid);
    packages["missing-clause"] = { ...baseFiles, "dossier.json": dossierText(signed) };
  }

  // unknown-key: signed with a key absent from the trust store.
  {
    const signed = signReleaseDossier(
      structuredClone(validDossier),
      keys.untrusted,
      RELEASE_FIXTURE_KEY_IDS.untrusted,
    );
    packages["unknown-key"] = { ...baseFiles, "dossier.json": dossierText(signed) };
  }

  // expired-key: signed with a key whose notAfter is before the fixture clock.
  {
    const signed = signReleaseDossier(
      structuredClone(validDossier),
      keys.expired,
      RELEASE_FIXTURE_KEY_IDS.expired,
    );
    packages["expired-key"] = { ...baseFiles, "dossier.json": dossierText(signed) };
  }

  // tamper-edit: one dossier field edited after signing.
  {
    const dossier = structuredClone(validDossier);
    dossier.deployment!.target = "fixture-cluster-other";
    packages["tamper-edit"] = { ...baseFiles, "dossier.json": dossierText(dossier) };
  }

  // tamper-annex: one annex byte changed after signing.
  {
    packages["tamper-annex"] = {
      ...baseFiles,
      "annex/tests.json": `${tests} `,
    };
  }

  // tamper-reorder: ledger lines swapped, refs updated and dossier re-signed;
  // every receipt still verifies, but the checkpoint chain/head digest fails.
  {
    const lines = ledger.trim().split("\n");
    const reordered = `${[lines[1], lines[0]].join("\n")}\n`;
    const dossier = structuredClone(validDossier);
    updatePathRefs(dossier, "annex/ledger.jsonl", reordered);
    const signed = signReleaseDossier(dossier, keys.valid, RELEASE_FIXTURE_KEY_IDS.valid);
    packages["tamper-reorder"] = {
      ...baseFiles,
      "annex/ledger.jsonl": reordered,
      "dossier.json": dossierText(signed),
    };
  }

  // tamper-truncate: last ledger line removed, refs updated and dossier
  // re-signed; the checkpoint covers two receipts but only one is present.
  {
    const lines = ledger.trim().split("\n");
    const truncated = `${lines.slice(0, 1).join("\n")}\n`;
    const dossier = structuredClone(validDossier);
    updatePathRefs(dossier, "annex/ledger.jsonl", truncated);
    const signed = signReleaseDossier(dossier, keys.valid, RELEASE_FIXTURE_KEY_IDS.valid);
    packages["tamper-truncate"] = {
      ...baseFiles,
      "annex/ledger.jsonl": truncated,
      "dossier.json": dossierText(signed),
    };
  }

  return { keys, trustStore, profile, validDossier, packages };
}

/** Write one fixture package (relative path -> text) under `root`. */
export async function writeReleaseFixturePackage(
  root: string,
  files: Record<string, string>,
): Promise<void> {
  for (const [relativePath, content] of Object.entries(files)) {
    const target = join(root, relativePath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }
}

/** Write the complete committed fixture tree (trust store, profile, valid + negative packages). */
export async function writeReleaseFixtureTree(root: string): Promise<ReleaseFixturePackage> {
  const fixture = buildReleaseFixturePackage();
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
    await writeReleaseFixturePackage(join(root, name), files);
  }
  return fixture;
}
