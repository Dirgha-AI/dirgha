/**
 * AppSec exploit/auth tester loop slice.
 *
 * Deterministic probes run only against loopback targets by default. Any
 * non-local target requires an explicit allowlist entry AND a valid approval
 * record bound to the target origin and probe plan, on top of the existing
 * Lokahi policy/WASM gate. Each finding writes a reproducible `node:test`
 * file, a hashed evidence artifact with no raw headers/bodies/secrets, a
 * receipt, and an entry in the hash-chained audit log.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAuditLog, type AuditLog } from "../safety/audit-log.js";
import { sha256Hex } from "../evidence/canonical.js";
import {
  executeProbe,
  sendProbeHttp,
  type ProbeTransport,
} from "./probes.js";
import {
  APPSEC_RUN_SCHEMA,
  buildEvidence,
  buildReceipt,
  findingIdForProbe,
  renderReproducibleTest,
  writeFindingArtifacts,
  type AppSecReceipt,
  type FindingArtifactPaths,
} from "./report.js";
import {
  PROBE_IDS,
  authorizeProbeTarget,
  isProbeId,
  type ProbeApprovalRecord,
  type ProbeId,
} from "./target-policy.js";

export * from "./fixture-api.js";
export * from "./heal.js";
export * from "./target-policy.js";
export * from "./probes.js";
export * from "./report.js";

export interface RunAppSecProbesOptions {
  target: string;
  outputDir: string;
  probes?: readonly ProbeId[];
  allowNonLocal?: readonly string[];
  approval?: ProbeApprovalRecord | null;
  auditDirectory?: string;
  auditLog?: AuditLog;
  sessionId?: string;
  cwd?: string;
  now?: Date;
  transport?: ProbeTransport;
}

export interface RunProbesFinding {
  findingId: string;
  probe: ProbeId;
  evidenceSha256: string;
  testSha256: string;
  summary: string;
  paths: FindingArtifactPaths;
  receipt: AppSecReceipt;
}

export interface RunProbesProbeSummary {
  probe: ProbeId;
  verdict: "finding" | "clean";
  summary: string;
}

export type RunAppSecProbesResult =
  | {
      ok: true;
      refused: false;
      target: string;
      loopback: boolean;
      policyReason: string;
      findings: RunProbesFinding[];
      probes: RunProbesProbeSummary[];
      outputDir: string;
      auditDirectory: string;
      runPath: string;
    }
  | {
      ok: false;
      refused: true;
      reason: string;
      target?: string;
    }
  | {
      ok: false;
      refused: false;
      reason: string;
      target: string;
    };

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function runAppSecProbes(
  opts: RunAppSecProbesOptions,
): Promise<RunAppSecProbesResult> {
  const now = opts.now ?? new Date();
  const requestedProbes = opts.probes ?? PROBE_IDS;
  if (requestedProbes.length === 0) {
    return { ok: false, refused: true, reason: "no_probes_selected" };
  }
  const selectedProbes: ProbeId[] = [];
  for (const probe of requestedProbes) {
    if (!isProbeId(probe)) {
      return { ok: false, refused: true, reason: `invalid_probe:${String(probe)}` };
    }
    selectedProbes.push(probe);
  }

  const authorization = authorizeProbeTarget({
    target: opts.target,
    probes: selectedProbes,
    allowNonLocal: opts.allowNonLocal,
    approval: opts.approval,
    cwd: opts.cwd,
    now,
  });
  if (!authorization.allowed) {
    return {
      ok: false,
      refused: true,
      reason: authorization.reason,
      ...(authorization.origin ? { target: authorization.origin } : {}),
    };
  }

  const origin = authorization.origin;
  const transport = opts.transport ?? ((req) => sendProbeHttp(req));
  const auditDirectory = opts.auditDirectory ?? join(opts.outputDir, "audit");
  const audit = opts.auditLog ?? createAuditLog({ directory: auditDirectory });
  const collectedAt = now.toISOString();

  const findings: RunProbesFinding[] = [];
  const probeSummaries: RunProbesProbeSummary[] = [];

  for (const probe of selectedProbes) {
    let outcome;
    try {
      outcome = await executeProbe(probe, origin, transport);
    } catch (err) {
      const reason = `probe_error:${probe}:${errorMessage(err)}`;
      await audit.record(
        "appsec_probe",
        {
          probe,
          target: origin,
          verdict: "error",
          reason,
          collectedAt,
        },
        opts.sessionId,
      );
      return { ok: false, refused: false, reason, target: origin };
    }

    if (outcome.verdict === "finding") {
      const findingId = findingIdForProbe(probe);
      const testSource = renderReproducibleTest(probe, origin);
      const evidence = buildEvidence({
        probe,
        origin,
        summary: outcome.summary,
        exchanges: outcome.exchanges,
        collectedAt,
      });
      const evidenceText = `${JSON.stringify(evidence, null, 2)}\n`;
      const evidenceSha256 = `sha256:${sha256Hex(evidenceText)}`;
      const testSha256 = `sha256:${sha256Hex(testSource)}`;
      const receipt = buildReceipt({
        probe,
        origin,
        evidenceSha256,
        testSha256,
        policyReason: authorization.policyReason,
        issuedAt: collectedAt,
      });
      const paths = await writeFindingArtifacts({
        outputDir: opts.outputDir,
        probe,
        testSource,
        evidence,
        receipt,
      });
      await audit.record("appsec_finding", receipt, opts.sessionId);
      findings.push({
        findingId,
        probe,
        evidenceSha256,
        testSha256,
        summary: outcome.summary,
        paths,
        receipt,
      });
    } else {
      await audit.record(
        "appsec_probe",
        {
          probe,
          target: origin,
          verdict: "clean",
          summary: outcome.summary,
          collectedAt,
        },
        opts.sessionId,
      );
    }

    probeSummaries.push({
      probe,
      verdict: outcome.verdict,
      summary: outcome.summary,
    });
  }

  const runPath = join(opts.outputDir, "run.json");
  await mkdir(opts.outputDir, { recursive: true });
  await writeFile(
    runPath,
    `${JSON.stringify(
      {
        schema: APPSEC_RUN_SCHEMA,
        target: origin,
        loopback: authorization.loopback,
        policyReason: authorization.policyReason,
        collectedAt,
        probes: probeSummaries,
        findings: findings.map((finding) => ({
          findingId: finding.findingId,
          probe: finding.probe,
          verdict: "finding",
          evidenceSha256: finding.evidenceSha256,
          testSha256: finding.testSha256,
        })),
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  return {
    ok: true,
    refused: false,
    target: origin,
    loopback: authorization.loopback,
    policyReason: authorization.policyReason,
    findings,
    probes: probeSummaries,
    outputDir: opts.outputDir,
    auditDirectory,
    runPath,
  };
}
