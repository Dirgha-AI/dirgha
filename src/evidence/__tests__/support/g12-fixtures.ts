/**
 * Deterministic Trace-Safety G12 fixture package for tests and the committed
 * offline fixtures under `src/evidence/fixtures/trace-safety-g12/`.
 *
 * Builds a synthetic actively exploited vulnerability report bound to a G1
 * release dossier, a five-year support-period commitment, a signed advisory,
 * signed CRA Art. 14 early-warning / 72h / final report pack drafts, and the
 * negative variants used by the tests. Every key is derived from a fixed
 * test-only 32-byte seed; no private key file is committed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createPublicKey, type KeyObject } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { toPrivateKeyObject } from "../../../receipts/index.js";
import { sha256Hex } from "../../canonical.js";
import {
  buildCraReportPack,
  buildSecurityAdvisory,
  createSupportPeriod,
  createVulnerabilityReport,
  renderSecurityAdvisoryHtml,
  renderSecurityAdvisoryText,
  signCraReportPack,
  signSecurityAdvisory,
  signSupportPeriod,
  signVulnerabilityReport,
  type CraReportPack,
  type CraReportStage,
  type SecurityAdvisory,
  type SupportPeriod,
  type SupportPeriodInput,
  type VulnerabilityReport,
  type VulnerabilityReportInput,
} from "../../vulnerability.js";
import type { ReleaseTrustStore } from "../../release-dossier.js";

export const G12_FIXTURE_NOW = "2026-12-27T10:00:00Z";

export const G12_KEY_IDS = {
  report: "vulnerability-report-2026",
  support: "support-period-2026",
  advisory: "security-advisory-2026",
  pack: "cra-report-pack-2026",
  expired: "vulnerability-expired-2025",
  untrusted: "untrusted-vulnerability-key",
} as const;

export const G12_SEEDS = {
  report: 0x9a,
  support: 0x9b,
  advisory: 0x9c,
  pack: 0x9d,
  expired: 0x9e,
  untrusted: 0x9f,
} as const;

export type G12FixtureKeys = Record<keyof typeof G12_SEEDS, KeyObject>;

export interface G12FixturePackage {
  keys: G12FixtureKeys;
  trustStore: ReleaseTrustStore;
  supportPeriod: SupportPeriod;
  report: VulnerabilityReport;
  advisory: SecurityAdvisory;
  notAffectedAdvisory: SecurityAdvisory;
  publishedAdvisory: SecurityAdvisory;
  packs: Record<CraReportStage, CraReportPack>;
  missingCustomerReport: VulnerabilityReport;
  missingCustomerPacks: Record<CraReportStage, CraReportPack>;
  outOfSupportReport: VulnerabilityReport;
  outOfSupportPeriod: SupportPeriod;
  /** Artifact filename (`report.tampered.json`, ...) -> JSON text. */
  artifacts: Record<string, string>;
}

function publicKeyPem(key: KeyObject): string {
  return createPublicKey(key).export({ type: "spki", format: "pem" }).toString();
}

function digest(text: string): string {
  return `sha256:${sha256Hex(text)}`;
}

function jsonText(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

const EVIDENCE_REFS: VulnerabilityReportInput["evidenceRefs"] = [
  {
    id: "ev-release-dossier",
    kind: "release-dossier",
    digest: digest("fixture-release-dossier"),
    ref: "evidence/release-dossier.json",
  },
  {
    id: "ev-customer-report",
    kind: "customer-report",
    digest: digest("fixture-customer-report"),
    ref: "evidence/customer-report.json",
    description: "Customer-supplied vulnerability report and reproduction steps",
  },
  {
    id: "ev-customer-log",
    kind: "log",
    digest: digest("fixture-customer-log"),
    ref: "evidence/customer-log.txt",
    description: "Customer host log showing the crafted policy file was loaded",
  },
  {
    id: "ev-scan",
    kind: "scan",
    digest: digest("fixture-scan"),
    ref: "evidence/scan.json",
  },
  {
    id: "ev-fix-commit",
    kind: "fix-commit",
    digest: digest("fixture-fix-commit"),
    ref: "evidence/fix-commit.json",
  },
  {
    id: "ev-test-report",
    kind: "test-report",
    digest: digest("fixture-test-report"),
    ref: "evidence/test-report.json",
  },
  {
    id: "ev-support-period",
    kind: "support-period",
    digest: digest("fixture-support-period"),
    ref: "evidence/support-period.json",
  },
  {
    id: "ev-advisory",
    kind: "advisory",
    digest: digest("fixture-advisory"),
    ref: "evidence/advisory.json",
  },
];

const SUPPORT_PERIOD_INPUT: SupportPeriodInput = {
  supportPeriodId: "SUP-2026-001",
  createdAt: "2026-12-01T00:00:00Z",
  product: { name: "dirgha-fixture", version: "2.2.8" },
  supportStart: "2026-01-01T00:00:00Z",
  supportEnd: "2031-01-01T00:00:00Z",
  updateChannel: {
    name: "stable",
    url: "https://updates.example.test/dirgha",
    instructions: "Install security updates through the stable channel.",
  },
  endOfSupportNotice: {
    issuedAt: "2026-12-01T00:00:00Z",
    summary:
      "Security updates for dirgha-fixture 2.2.x are provided until 2031-01-01.",
    url: "https://example.test/support-policy",
  },
  owner: { identity: "psirt@example.test", role: "psirt_owner", keyId: G12_KEY_IDS.support },
};

const OUT_OF_SUPPORT_PERIOD_INPUT: SupportPeriodInput = {
  ...SUPPORT_PERIOD_INPUT,
  supportPeriodId: "SUP-2021-001",
  createdAt: "2021-12-01T00:00:00Z",
  supportStart: "2021-12-01T00:00:00Z",
  supportEnd: "2026-12-01T00:00:00Z",
  endOfSupportNotice: {
    issuedAt: "2026-11-01T00:00:00Z",
    summary: "Security updates for dirgha-fixture 2.2.x ended on 2026-12-01.",
    url: "https://example.test/support-policy",
  },
};

function baseReportInput(): VulnerabilityReportInput {
  return {
    reportId: "VR-2026-12-27-001",
    createdAt: "2026-12-27T06:20:00Z",
    title: "Remote command execution through crafted workspace policy file",
    summary:
      "A crafted workspace policy file can trigger command execution during release verification; a fix is available in 2.2.9.",
    product: { name: "dirgha-fixture", version: "2.2.8" },
    release: {
      releaseId: "rel-fixture-2026-12-26",
      releaseDigest: digest("fixture-release-dossier"),
    },
    affectedVersionRange: ">=2.0.0 <2.2.9",
    severity: "HIGH",
    exploitation: "ACTIVELY_EXPLOITED",
    track: "VULNERABILITY",
    reporter: {
      channel: "coordinated_disclosure",
      name: "Fixture Researcher",
      contact: "researcher@example.test",
      reference: "CD-2026-0042",
    },
    owner: { identity: "psirt@example.test", role: "psirt_owner", keyId: G12_KEY_IDS.report },
    reportedAt: "2026-12-27T06:00:00Z",
    awarenessAt: "2026-12-27T06:10:00Z",
    acknowledgment: {
      acknowledgedAt: "2026-12-27T06:30:00Z",
      acknowledgedBy: "psirt@example.test",
      note: "Acknowledged within 30 minutes of receipt.",
    },
    remediation: {
      fixedVersion: "2.2.9",
      remedyAvailableAt: "2026-12-27T08:20:00Z",
      workaround:
        "Disable the workspace policy auto-load flag until 2.2.9 is installed.",
      description:
        "Fixed in 2.2.9 by validating the policy file path and rejecting untrusted workspace policies.",
    },
    customerEvidenceRefs: ["ev-customer-report", "ev-customer-log"],
    customerImpact:
      "Two fixture customers reported the issue; logs confirm the crafted policy file was loaded on one host.",
    memberStates: ["DE", "FR"],
    notifications: [
      {
        id: "notif-cra-early",
        stage: "early_warning",
        submittedAt: "2026-12-27T06:40:00Z",
        recipient: "CSIRT coordinator (fixture)",
        channel: "single reporting platform (fixture)",
        receiptRef: "evidence/notification-early.json",
        receiptDigest: digest("fixture-notification-early"),
      },
      {
        id: "notif-cra-72h",
        stage: "notification_72h",
        submittedAt: "2026-12-27T09:00:00Z",
        recipient: "CSIRT coordinator (fixture)",
        channel: "single reporting platform (fixture)",
        receiptRef: "evidence/notification-72h.json",
        receiptDigest: digest("fixture-notification-72h"),
      },
      { id: "notif-cra-final", stage: "final", submittedAt: null },
    ],
    evidenceRefs: EVIDENCE_REFS,
    unknowns: [],
  };
}

function buildPacks(
  report: VulnerabilityReport,
  keys: G12FixtureKeys,
): Record<CraReportStage, CraReportPack> {
  const packs = {} as Record<CraReportStage, CraReportPack>;
  for (const stage of ["early_warning", "notification_72h", "final"] as const) {
    const unsigned = buildCraReportPack(report, {
      stage,
      generatedAt: G12_FIXTURE_NOW,
      now: G12_FIXTURE_NOW,
    });
    packs[stage] = signCraReportPack(unsigned, keys.pack, G12_KEY_IDS.pack);
  }
  return packs;
}

/** Build the deterministic G12 fixture package in memory. */
export function buildG12FixturePackage(): G12FixturePackage {
  const keys: G12FixtureKeys = {
    report: toPrivateKeyObject(Buffer.alloc(32, G12_SEEDS.report)),
    support: toPrivateKeyObject(Buffer.alloc(32, G12_SEEDS.support)),
    advisory: toPrivateKeyObject(Buffer.alloc(32, G12_SEEDS.advisory)),
    pack: toPrivateKeyObject(Buffer.alloc(32, G12_SEEDS.pack)),
    expired: toPrivateKeyObject(Buffer.alloc(32, G12_SEEDS.expired)),
    untrusted: toPrivateKeyObject(Buffer.alloc(32, G12_SEEDS.untrusted)),
  };
  const trustStore: ReleaseTrustStore = {
    schema: "evidence.trust-store/1",
    keys: [
      {
        keyId: G12_KEY_IDS.report,
        algorithm: "Ed25519",
        publicKeyPem: publicKeyPem(keys.report),
        status: "active",
        notBefore: "2026-01-01T00:00:00Z",
        notAfter: "2027-01-01T00:00:00Z",
      },
      {
        keyId: G12_KEY_IDS.support,
        algorithm: "Ed25519",
        publicKeyPem: publicKeyPem(keys.support),
        status: "active",
        notBefore: "2026-01-01T00:00:00Z",
        notAfter: "2027-01-01T00:00:00Z",
      },
      {
        keyId: G12_KEY_IDS.advisory,
        algorithm: "Ed25519",
        publicKeyPem: publicKeyPem(keys.advisory),
        status: "active",
        notBefore: "2026-01-01T00:00:00Z",
        notAfter: "2027-01-01T00:00:00Z",
      },
      {
        keyId: G12_KEY_IDS.pack,
        algorithm: "Ed25519",
        publicKeyPem: publicKeyPem(keys.pack),
        status: "active",
        notBefore: "2026-01-01T00:00:00Z",
        notAfter: "2027-01-01T00:00:00Z",
      },
      {
        keyId: G12_KEY_IDS.expired,
        algorithm: "Ed25519",
        publicKeyPem: publicKeyPem(keys.expired),
        status: "active",
        notBefore: "2025-01-01T00:00:00Z",
        notAfter: "2026-01-01T00:00:00Z",
      },
    ],
  };

  const supportPeriod = signSupportPeriod(
    createSupportPeriod(SUPPORT_PERIOD_INPUT),
    keys.support,
    G12_KEY_IDS.support,
  );
  const outOfSupportPeriod = signSupportPeriod(
    createSupportPeriod(OUT_OF_SUPPORT_PERIOD_INPUT),
    keys.support,
    G12_KEY_IDS.support,
  );
  const report = signVulnerabilityReport(
    createVulnerabilityReport({ ...baseReportInput(), supportPeriod }),
    keys.report,
    G12_KEY_IDS.report,
  );
  const outOfSupportReport = signVulnerabilityReport(
    createVulnerabilityReport({
      ...baseReportInput(),
      reportId: "VR-2026-12-27-002",
      supportPeriod: outOfSupportPeriod,
    }),
    keys.report,
    G12_KEY_IDS.report,
  );

  const advisory = signSecurityAdvisory(
    buildSecurityAdvisory(report, {
      advisoryId: "ADV-2026-001",
      createdAt: "2026-12-27T09:30:00Z",
      now: G12_FIXTURE_NOW,
    }),
    keys.advisory,
    G12_KEY_IDS.advisory,
  );
  const notAffectedAdvisory = signSecurityAdvisory(
    buildSecurityAdvisory(report, {
      advisoryId: "ADV-2026-002",
      createdAt: "2026-12-27T09:35:00Z",
      now: G12_FIXTURE_NOW,
      notAffected: {
        statement:
          "The vulnerable code path is not reachable in the fixture build; scan and test report evidence are attached.",
        evidenceRefs: ["ev-scan", "ev-test-report"],
      },
    }),
    keys.advisory,
    G12_KEY_IDS.advisory,
  );
  const publishedAdvisory = signSecurityAdvisory(
    buildSecurityAdvisory(report, {
      advisoryId: "ADV-2026-003",
      createdAt: "2026-12-27T09:40:00Z",
      publicationState: "PUBLISHED",
      publishedAt: "2026-12-27T09:45:00Z",
      now: G12_FIXTURE_NOW,
    }),
    keys.advisory,
    G12_KEY_IDS.advisory,
  );
  const packs = buildPacks(report, keys);

  const missingCustomerInput = baseReportInput();
  missingCustomerInput.reportId = "VR-2026-12-27-003";
  missingCustomerInput.customerEvidenceRefs = [];
  missingCustomerInput.customerImpact = null;
  missingCustomerInput.unknowns = [
    {
      field: "3.7",
      reason: "customer evidence not yet collected",
      owner: "psirt@example.test",
    },
    {
      field: "3.8",
      reason: "customer impact assessment pending",
      owner: "psirt@example.test",
    },
  ];
  const missingCustomerReport = signVulnerabilityReport(
    createVulnerabilityReport({ ...missingCustomerInput, supportPeriod }),
    keys.report,
    G12_KEY_IDS.report,
  );
  const missingCustomerPacks = buildPacks(missingCustomerReport, keys);

  const artifacts: Record<string, string> = {};

  const tampered = structuredClone(report);
  tampered.title = "Tampered vulnerability title";
  artifacts["report.tampered.json"] = jsonText(tampered);

  const unsigned = structuredClone(report);
  unsigned.signature = null;
  artifacts["report.unsigned.json"] = jsonText(unsigned);

  const expired = structuredClone(report);
  expired.signature = signVulnerabilityReport(
    { ...report, signature: null },
    keys.expired,
    G12_KEY_IDS.expired,
  ).signature;
  artifacts["report.expired-key.json"] = jsonText(expired);

  const unknownKey = structuredClone(report);
  unknownKey.signature = signVulnerabilityReport(
    { ...report, signature: null },
    keys.untrusted,
    G12_KEY_IDS.untrusted,
  ).signature;
  artifacts["report.unknown-key.json"] = jsonText(unknownKey);

  const future = structuredClone(report);
  future.createdAt = "2027-01-01T00:00:00Z";
  artifacts["report.future.json"] = jsonText(
    signVulnerabilityReport(future, keys.report, G12_KEY_IDS.report),
  );

  const badOrder = structuredClone(report);
  badOrder.awarenessAt = "2026-12-27T05:00:00Z";
  artifacts["report.bad-order.json"] = jsonText(
    signVulnerabilityReport(badOrder, keys.report, G12_KEY_IDS.report),
  );

  artifacts["report.out-of-support.json"] = jsonText(outOfSupportReport);
  artifacts["report.missing-customer.json"] = jsonText(missingCustomerReport);

  const tamperedSupport = structuredClone(supportPeriod);
  tamperedSupport.supportEnd = "2032-01-01T00:00:00Z";
  artifacts["support.tampered.json"] = jsonText(tamperedSupport);

  const tamperedAdvisory = structuredClone(advisory);
  tamperedAdvisory.advisoryHtml = `${tamperedAdvisory.advisoryHtml}<!-- tampered -->`;
  artifacts["advisory.tampered.json"] = jsonText(tamperedAdvisory);

  const notAffectedNoEvidence = structuredClone(advisory);
  notAffectedNoEvidence.advisoryId = "ADV-2026-004";
  notAffectedNoEvidence.status = "NOT_AFFECTED";
  notAffectedNoEvidence.notAffected = {
    statement: "Claimed not affected without supporting evidence.",
    evidenceRefs: ["ev-missing"],
  };
  notAffectedNoEvidence.advisoryText = renderSecurityAdvisoryText(notAffectedNoEvidence);
  notAffectedNoEvidence.advisoryHtml = renderSecurityAdvisoryHtml(notAffectedNoEvidence);
  artifacts["advisory.not-affected-unresolved.json"] = jsonText(
    signSecurityAdvisory(notAffectedNoEvidence, keys.advisory, G12_KEY_IDS.advisory),
  );

  const tamperedPack = structuredClone(packs.final);
  tamperedPack.draftText = `${tamperedPack.draftText}tampered\n`;
  artifacts["pack.final.tampered.json"] = jsonText(tamperedPack);

  const unsignedPack = structuredClone(packs.final);
  unsignedPack.signature = null;
  artifacts["pack.final.unsigned.json"] = jsonText(unsignedPack);

  const wrongReportPack = structuredClone(packs.final);
  wrongReportPack.reportId = "VR-OTHER-001";
  artifacts["pack.final.wrong-report.json"] = jsonText(
    signCraReportPack(wrongReportPack, keys.pack, G12_KEY_IDS.pack),
  );

  const externalFilingPack = structuredClone(packs.final) as unknown as Record<string, unknown>;
  externalFilingPack.externalFiling = true;
  artifacts["pack.final.external-filing.json"] = jsonText(externalFilingPack);

  artifacts["pack.final.missing-customer.json"] = jsonText(missingCustomerPacks.final);
  artifacts["pack.early-warning.missing-customer.json"] = jsonText(
    missingCustomerPacks.early_warning,
  );

  return {
    keys,
    trustStore,
    supportPeriod,
    report,
    advisory,
    notAffectedAdvisory,
    publishedAdvisory,
    packs,
    missingCustomerReport,
    missingCustomerPacks,
    outOfSupportReport,
    outOfSupportPeriod,
    artifacts,
  };
}

/** Write the complete committed G12 fixture tree. */
export async function writeG12FixtureTree(root: string): Promise<G12FixturePackage> {
  const fixture = buildG12FixturePackage();
  await mkdir(root, { recursive: true });
  const write = async (relativePath: string, content: string): Promise<void> => {
    const target = join(root, relativePath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  };
  await write("trust-store.json", jsonText(fixture.trustStore));
  await write("support-period.json", jsonText(fixture.supportPeriod));
  await write("report.json", jsonText(fixture.report));
  await write("advisory.json", jsonText(fixture.advisory));
  await write("advisory-not-affected.json", jsonText(fixture.notAffectedAdvisory));
  await write("advisory-published.json", jsonText(fixture.publishedAdvisory));
  await write("report-early-warning.json", jsonText(fixture.packs.early_warning));
  await write("report-notification-72h.json", jsonText(fixture.packs.notification_72h));
  await write("report-final.json", jsonText(fixture.packs.final));
  for (const [name, content] of Object.entries(fixture.artifacts)) {
    await write(join("artifacts", name), content);
  }
  return fixture;
}
