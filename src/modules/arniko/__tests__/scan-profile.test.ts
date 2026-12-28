/**
 * Tests for the single Arniko scan-profile definition and version doctor.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, describe, expect, it } from "vitest";
import { verify as cryptoVerify } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  ARNIKO_BUILTIN_SCANNER_VERSION,
  ARNIKO_MODULE_VERSION,
  ARNIKO_SCAN_PROFILES,
  auditArnikoVersionDrift,
  dirghaPackageVersion,
  resolveArnikoScanProfile,
} from "../scan-profile.js";
import {
  ARNIKO_FINDINGS_SCHEMA,
  createArnikoModule,
  validateArnikoFindingsDocument,
} from "../index.js";
import {
  ARNIKO_RELEASE_ARTIFACT,
  ARNIKO_RELEASE_SIGNATURE_REF,
  arnikoArtifactDigest,
  buildArnikoArtifactBytes,
  stageArnikoArtifactSigning,
} from "../artifact.js";
import { generateEd25519Keypair } from "../../../safety/lokahi-crypto.js";
import { hostBundleToCanonicalReceiptInput } from "../../index.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const hosts: Array<{ shutdown(): Promise<unknown> }> = [];

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((h) => h.shutdown()));
});

describe("single scan-profile definition", () => {
  it("defines exactly the local and service profiles", () => {
    expect(Object.keys(ARNIKO_SCAN_PROFILES).sort()).toEqual(["local", "service"]);
    expect(ARNIKO_SCAN_PROFILES.local.transport).toBe("local-cli");
    expect(ARNIKO_SCAN_PROFILES.local.scanners).toContain("dirgha-builtin-secrets");
    expect(ARNIKO_SCAN_PROFILES.service.transport).toBe("http-service");
    expect(ARNIKO_SCAN_PROFILES.service.tools).toEqual([
      "opengrep",
      "trufflehog",
      "trivy",
      "bandit",
      "betterleaks",
    ]);
  });

  it("resolves profiles by name and defaults to local", () => {
    expect(resolveArnikoScanProfile()?.name).toBe("local");
    expect(resolveArnikoScanProfile(" local ")?.name).toBe("local");
    expect(resolveArnikoScanProfile("service")?.name).toBe("service");
    expect(resolveArnikoScanProfile("bogus")).toBeNull();
  });

  it("records the live package version for the built-in scanner", () => {
    expect(dirghaPackageVersion()).not.toBe("0.0.0-unknown");
    expect(ARNIKO_BUILTIN_SCANNER_VERSION).toBe(dirghaPackageVersion());
  });
});

describe("arniko version doctor", () => {
  it("reports zero drifts for the aligned in-repo surfaces", () => {
    const audit = auditArnikoVersionDrift({ sarifDriverVersion: dirghaPackageVersion() });
    expect(audit.ok).toBe(true);
    expect(audit.drifts).toEqual([]);
  });

  it("catches the pre-L4 stale SARIF driver version 2.1.2", () => {
    const audit = auditArnikoVersionDrift({ sarifDriverVersion: "2.1.2" });
    expect(audit.ok).toBe(false);
    expect(audit.drifts.some((d) => d.includes("SARIF driver version 2.1.2"))).toBe(true);
  });

  it("catches module, built-in scanner, and stack-preset drift", () => {
    expect(
      auditArnikoVersionDrift({ moduleVersion: "0.2.0" }).drifts.some((d) =>
        d.includes("module manifest version 0.2.0"),
      ),
    ).toBe(true);
    expect(
      auditArnikoVersionDrift({ builtinScannerVersion: "9.9.9" }).drifts.some((d) =>
        d.includes("dirgha-builtin-secrets scanner version 9.9.9"),
      ),
    ).toBe(true);
    expect(
      auditArnikoVersionDrift({ stackPresetVersion: "^0.2.0" }).drifts.some((d) =>
        d.includes("stack preset arniko constraint"),
      ),
    ).toBe(true);
    // "none" is the disabled sentinel in stack presets, not drift.
    expect(auditArnikoVersionDrift({ stackPresetVersion: "none" }).ok).toBe(true);
    expect(auditArnikoVersionDrift({ stackPresetVersion: "^0.3.0" }).ok).toBe(true);
  });
});

describe("signed arniko artifact", () => {
  it("pins a deterministic digest over the exact artifact bytes", () => {
    const bytes = buildArnikoArtifactBytes();
    expect(arnikoArtifactDigest(bytes)).toBe(ARNIKO_RELEASE_ARTIFACT.digest);
    expect(ARNIKO_RELEASE_ARTIFACT.bytesLength).toBe(bytes.length);
    expect(ARNIKO_RELEASE_ARTIFACT.signatureRef).toBe(ARNIKO_RELEASE_SIGNATURE_REF);
    expect(ARNIKO_RELEASE_ARTIFACT.signature).toMatch(/^[A-Za-z0-9_-]{86}$/);
    const tampered = Buffer.from(bytes);
    tampered[tampered.length - 2] = tampered[tampered.length - 2]! ^ 0x01;
    expect(arnikoArtifactDigest(tampered)).not.toBe(ARNIKO_RELEASE_ARTIFACT.digest);
  });

  it("verifies the recorded release signature with the pinned public key", () => {
    const publicKey = readFileSync(
      fileURLToPath(new URL("../../../../profiles/arniko-release-2026-12.pub.pem", import.meta.url)),
      "utf8",
    );
    expect(
      cryptoVerify(
        null,
        buildArnikoArtifactBytes(),
        publicKey,
        Buffer.from(ARNIKO_RELEASE_ARTIFACT.signature, "base64url"),
      ),
    ).toBe(true);
    const tampered = Buffer.from(buildArnikoArtifactBytes());
    tampered[tampered.length - 2] = tampered[tampered.length - 2]! ^ 0x01;
    expect(
      cryptoVerify(
        null,
        tampered,
        publicKey,
        Buffer.from(ARNIKO_RELEASE_ARTIFACT.signature, "base64url"),
      ),
    ).toBe(false);
  });

  it("pins the findings schema literal used in the artifact bytes", () => {
    expect(JSON.parse(buildArnikoArtifactBytes().toString("utf8")).evidenceSchemas).toEqual([
      ARNIKO_FINDINGS_SCHEMA,
    ]);
  });

  it("signs with a release key following the L1 stack pattern when given one", () => {
    const keys = generateEd25519Keypair();
    const signed = stageArnikoArtifactSigning({
      privateKey: keys.privateKeyPem,
      keyId: "arniko-release-test",
    });
    expect(signed.digest).toBe(ARNIKO_RELEASE_ARTIFACT.digest);
    expect(signed.signatureRef).toBe("arniko-release-test");
    expect(signed.signature).toMatch(/^[A-Za-z0-9_-]{86}$/);
  });

  it("defaults the module manifest to the release digest pin", async () => {
    const mod = createArnikoModule({
      backend: { getEvidence: () => null },
    });
    const manifest = mod.manifest();
    expect(manifest.version).toBe(ARNIKO_MODULE_VERSION);
    expect(manifest.artifact.digest).toBe(ARNIKO_RELEASE_ARTIFACT.digest);
    expect(manifest.artifact.signatureRef).toBe(ARNIKO_RELEASE_ARTIFACT.signatureRef);
    // Host-bundle conversion stays compatible with the default manifest digest.
    expect(
      hostBundleToCanonicalReceiptInput({
        schema: "test.bundle/1",
        actionId: "act_1",
        evidenceRefs: [{ type: ARNIKO_FINDINGS_SCHEMA, digest: DIGEST, state: "present" }],
      }).evidenceRefs[0]?.digest,
    ).toBe(DIGEST);
  });
});

describe("tightened findings validation (lane L4)", () => {
  const base = {
    schema: ARNIKO_FINDINGS_SCHEMA,
    scanners: [{ id: "semgrep", version: "1.2.3", status: "completed", findings: 0 }],
    coverage: {
      requested: 1,
      completed: 1,
      skipped: 0,
      failed: 0,
      skippedScanners: [] as string[],
      failedScanners: [] as string[],
    },
    findings: [] as unknown[],
    summary: { total: 0 },
    states: {},
  };

  it("refuses a completed scanner with a null version", () => {
    const doc = {
      ...base,
      scanners: [{ id: "semgrep", version: null, status: "completed", findings: 0 }],
    };
    expect(
      validateArnikoFindingsDocument(doc).some((e) => e.includes("must be a non-empty string for completed")),
    ).toBe(true);
  });

  it("refuses a skipped scanner with no recorded reason", () => {
    const doc = {
      ...base,
      scanners: [{ id: "semgrep", version: null, status: "skipped", findings: 0 }],
      coverage: { ...base.coverage, completed: 0, skipped: 1, skippedScanners: ["semgrep"] },
    };
    expect(
      validateArnikoFindingsDocument(doc).some((e) => e.includes("records no skip reason")),
    ).toBe(true);
  });

  it("refuses a failed scanner with no recorded failure", () => {
    const doc = {
      ...base,
      scanners: [{ id: "semgrep", version: null, status: "failed", findings: 0 }],
      coverage: { ...base.coverage, completed: 0, failed: 1, failedScanners: ["semgrep"] },
    };
    expect(
      validateArnikoFindingsDocument(doc).some((e) => e.includes("records no failure kind")),
    ).toBe(true);
  });

  it("refuses a coverage list that drops a skipped scanner", () => {
    const doc = {
      ...base,
      scanners: [
        { id: "semgrep", version: null, status: "skipped", skipReason: "cli_missing", findings: 0 },
      ],
      coverage: { ...base.coverage, completed: 0, skipped: 1, skippedScanners: [] },
    };
    expect(
      validateArnikoFindingsDocument(doc).some((e) => e.includes("coverage.skippedScanners does not match")),
    ).toBe(true);
  });

  it("preserves graph paths: reachable without a path is invalid, with one is valid", () => {
    const reachableNoPath = {
      ...base,
      findings: [{ ruleId: "x", state: "reachable", path: null }],
      summary: { total: 1 },
      states: { reachable: 1 },
    };
    expect(
      validateArnikoFindingsDocument(reachableNoPath).some((e) =>
        e.includes("requires a recorded graph path"),
      ),
    ).toBe(true);

    const reachableWithPath = {
      ...base,
      findings: [
        {
          ruleId: "x",
          state: "reachable",
          path: { hops: [{ file: "a.ts", line: 1 }], sinkConfirmed: true, inferredEdges: 0 },
        },
      ],
      summary: { total: 1 },
      states: { reachable: 1 },
    };
    expect(validateArnikoFindingsDocument(reachableWithPath)).toEqual([]);
  });

  it("refuses an unrecognized finding state instead of downgrading it", () => {
    const doc = {
      ...base,
      findings: [{ ruleId: "x", state: "kinda-reachable" }],
      summary: { total: 1 },
      states: {},
    };
    expect(
      validateArnikoFindingsDocument(doc).some((e) => e.includes("state is invalid")),
    ).toBe(true);
  });
});
