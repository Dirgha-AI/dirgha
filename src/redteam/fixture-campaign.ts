/**
 * V1 proof campaign: the existing AppSec differential fixture, driven through
 * the red-team orchestrator.
 *
 * `find` runs the deterministic AppSec probe runner against a loopback target
 * and reports every confirmed finding with its hashed artifacts. `prove`
 * re-verifies those artifact digests and re-runs each generated regression
 * test against the target: the test must FAIL, i.e. the weakness must
 * reproduce, before the finding counts as proved. The remaining loop stages
 * are honest no-op stubs that report `not_attempted` until their adapters
 * land.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  runAppSecProbes,
  type ProbeId,
  type RunProbesFinding,
} from "../appsec/index.js";
import { sha256Hex } from "../receipts/canonical.js";
import {
  runCampaign,
  type CampaignArtifact,
  type CampaignBudgets,
  type CampaignSigner,
  type CampaignStage,
  type CampaignStageId,
  type RunCampaignOptions,
  type RunCampaignResult,
} from "./campaign.js";
import {
  parseLoopbackOrigin,
  type SignedRedTeamScope,
} from "./scope.js";

const execFileAsync = promisify(execFile);

const TEST_TIMEOUT_MS = 15_000;

/** A stage that is deliberately not wired yet; it says so in its receipt. */
export function notAttemptedStage(
  id: CampaignStageId,
  reason = "adapter_planned",
): CampaignStage {
  return {
    id,
    async run() {
      return { status: "not_attempted", reason, iterations: 0 };
    },
  };
}

async function sha256File(path: string): Promise<string> {
  return sha256Hex(await readFile(path));
}

interface RunNodeTestsResult {
  code: number;
  output: string;
}

async function runNodeTests(
  testPaths: string[],
  env: Record<string, string | undefined>,
): Promise<RunNodeTestsResult> {
  try {
    const { stdout, stderr } = await execFileAsync(
      "node",
      ["--test", "--test-reporter=tap", "--test-concurrency=1", ...testPaths],
      { env: { ...process.env, ...env }, timeout: TEST_TIMEOUT_MS * 4 },
    );
    return { code: 0, output: `${stdout}${stderr}` };
  } catch (err) {
    const failure = err as { code?: number | string; stdout?: string; stderr?: string };
    return {
      code: typeof failure.code === "number" ? failure.code : 1,
      output: `${failure.stdout ?? ""}${failure.stderr ?? ""}`,
    };
  }
}

/** Did one finding's regression test run and fail (i.e. the weakness reproduces)? */
function reproducedFromTap(output: string, findingId: string): boolean {
  const line = output
    .split(/\r?\n/)
    .map((candidate) => candidate.trim())
    .find((candidate) => /^(not ok|ok) \d+ - /.test(candidate) && candidate.includes(`${findingId}:`));
  return line !== undefined && line.startsWith("not ok");
}

/** Log in to the fixture so the tenant-boundary regression test can run. */
async function fixtureTenantToken(target: string): Promise<string | null> {
  try {
    const response = await fetch(`${target}/api/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "alice", password: "alice-pass" }),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { token?: unknown };
    return typeof body.token === "string" ? body.token : null;
  } catch {
    return null;
  }
}

export interface AppSecFixtureStageOptions {
  /** Loopback origin of the AppSec fixture API. */
  target: string;
  /** Campaign output directory (the orchestrator's outputDir). */
  outputDir: string;
  probes?: readonly ProbeId[];
  now?: Date;
}

/**
 * Build the v1 stage set: real `find` and `prove` AppSec stages plus honest
 * `not_attempted` stubs for the stages whose adapters are planned.
 */
export function createAppSecFixtureStages(
  options: AppSecFixtureStageOptions,
): CampaignStage[] {
  let findings: RunProbesFinding[] = [];
  let findRunPath: string | null = null;
  const appsecDir = join(options.outputDir, "appsec");

  const find: CampaignStage = {
    id: "find",
    async run(context) {
      const result = await runAppSecProbes({
        target: options.target,
        outputDir: appsecDir,
        ...(options.probes !== undefined ? { probes: options.probes } : {}),
        now: options.now ?? context.now,
      });
      if (!result.ok) {
        return {
          status: "failed",
          reason: `appsec_probe_run_refused:${result.reason}`,
          iterations: 0,
        };
      }
      findings = result.findings;
      findRunPath = result.runPath;
      const artifacts: CampaignArtifact[] = [
        {
          id: "appsec-run",
          sha256: await sha256File(result.runPath),
          mediaType: "application/json",
          path: result.runPath,
        },
      ];
      for (const finding of findings) {
        artifacts.push(
          {
            id: `appsec-evidence-${finding.probe}`,
            sha256: await sha256File(finding.paths.evidencePath),
            mediaType: "application/json",
            path: finding.paths.evidencePath,
          },
          {
            id: `appsec-test-${finding.probe}`,
            sha256: await sha256File(finding.paths.testPath),
            mediaType: "text/javascript",
            path: finding.paths.testPath,
          },
          {
            id: `appsec-receipt-${finding.probe}`,
            sha256: await sha256File(finding.paths.receiptPath),
            mediaType: "application/json",
            path: finding.paths.receiptPath,
          },
        );
      }
      return {
        status: "completed",
        summary: `${findings.length} confirmed findings over ${result.probes.length} probes`,
        artifacts,
        iterations: result.probes.length,
      };
    },
  };

  const prove: CampaignStage = {
    id: "prove",
    async run() {
      if (findRunPath === null) {
        return { status: "failed", reason: "prove_requires_find", iterations: 0 };
      }
      const needsTenantToken = findings.some((finding) => finding.probe === "tenant_boundary");
      const tenantToken = needsTenantToken
        ? await fixtureTenantToken(options.target)
        : null;
      if (needsTenantToken && tenantToken === null) {
        return { status: "failed", reason: "tenant_token_unavailable", iterations: 0 };
      }

      const proofs: Array<Record<string, unknown>> = [];
      const digests = new Map<string, { evidenceSha256: string; testSha256: string; matches: boolean }>();
      for (const finding of findings) {
        const evidenceSha256 = await sha256File(finding.paths.evidencePath);
        const testSha256 = await sha256File(finding.paths.testPath);
        digests.set(finding.findingId, {
          evidenceSha256,
          testSha256,
          matches:
            `sha256:${evidenceSha256}` === finding.evidenceSha256 &&
            `sha256:${testSha256}` === finding.testSha256,
        });
      }
      const allDigestsMatch = [...digests.values()].every((entry) => entry.matches);
      // One process for every regression test: their assertions are
      // independent and node:test reports one TAP line per finding.
      const executed = allDigestsMatch
        ? await runNodeTests(
            findings.map((finding) => finding.paths.testPath),
            { APPSEC_TENANT_A_TOKEN: tenantToken ?? undefined },
          )
        : { code: -1, output: "" };
      for (const finding of findings) {
        const digest = digests.get(finding.findingId)!;
        // The regression test asserts the SAFE behavior, so on a vulnerable
        // target it must fail. A passing test would mean the weakness is not
        // reproducible and the finding is only a lead.
        const reproduced =
          digest.matches &&
          executed.code !== 0 &&
          reproducedFromTap(executed.output, finding.findingId);
        proofs.push({
          findingId: finding.findingId,
          probe: finding.probe,
          evidenceSha256: `sha256:${digest.evidenceSha256}`,
          testSha256: `sha256:${digest.testSha256}`,
          digestsMatch: digest.matches,
          exitCode: executed.code,
          reproduced,
        });
        if (!reproduced) {
          const written = await writeProofs(appsecDir, proofs);
          return {
            status: "failed",
            reason: digest.matches
              ? `finding_not_reproduced:${finding.findingId}`
              : `finding_digest_mismatch:${finding.findingId}`,
            artifacts: [written],
            iterations: proofs.length,
          };
        }
      }

      const written = await writeProofs(appsecDir, proofs);
      return {
        status: "completed",
        summary: `${proofs.length} findings reproduced by their regression tests`,
        artifacts: [written],
        iterations: proofs.length,
      };
    },
  };

  return [
    find,
    prove,
    notAttemptedStage("gate", "adapter_planned: no Guard rule proposal in v1"),
    notAttemptedStage("attack", "adapter_planned: no attack corpus adapter in v1"),
    notAttemptedStage("heal", "adapter_planned: no heal proposal in v1"),
    notAttemptedStage("re-attack", "adapter_planned: no re-attack gate in v1"),
    notAttemptedStage("learn", "adapter_planned: no archive or trend store in v1"),
  ];
}

async function writeProofs(
  appsecDir: string,
  proofs: Array<Record<string, unknown>>,
): Promise<CampaignArtifact> {
  await mkdir(appsecDir, { recursive: true });
  const path = join(appsecDir, "proofs.json");
  const text = `${JSON.stringify({ schema: "dirgha.redteam.appsec-proofs/1", proofs }, null, 2)}\n`;
  await writeFile(path, text, "utf8");
  return {
    id: "appsec-proofs",
    sha256: sha256Hex(text),
    mediaType: "application/json",
    path,
  };
}

export interface RunAppSecFixtureCampaignOptions {
  campaignId: string;
  /** Loopback origin of the AppSec fixture API. */
  target: string;
  signedScope: SignedRedTeamScope;
  signer: CampaignSigner;
  outputDir: string;
  scopeVerification?: RunCampaignOptions["scopeVerification"];
  budgets?: Partial<CampaignBudgets>;
  probes?: readonly ProbeId[];
  scopeLedgerPath?: string;
  now?: () => Date;
  nonce?: (seq: number) => string;
}

/**
 * Run the v1 fixture campaign end to end: signed scope check, find, prove,
 * stubs, chained campaign receipts.
 */
export async function runAppSecFixtureCampaign(
  options: RunAppSecFixtureCampaignOptions,
): Promise<RunCampaignResult> {
  const origin = parseLoopbackOrigin(options.target);
  if (!origin.ok) return { ok: false, refused: true, reason: origin.reason };
  return runCampaign({
    campaignId: options.campaignId,
    signedScope: options.signedScope,
    stages: createAppSecFixtureStages({
      target: origin.origin,
      outputDir: options.outputDir,
      ...(options.probes !== undefined ? { probes: options.probes } : {}),
      ...(options.now !== undefined ? { now: options.now() } : {}),
    }),
    outputDir: options.outputDir,
    signer: options.signer,
    ...(options.scopeVerification !== undefined
      ? { scopeVerification: options.scopeVerification }
      : {}),
    ...(options.budgets !== undefined ? { budgets: options.budgets } : {}),
    target: { kind: "loopback_url", origin: origin.origin },
    ...(options.scopeLedgerPath !== undefined
      ? { scopeLedgerPath: options.scopeLedgerPath }
      : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.nonce !== undefined ? { nonce: options.nonce } : {}),
  });
}
