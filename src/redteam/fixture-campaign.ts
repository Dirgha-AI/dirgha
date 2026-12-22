/**
 * V1 proof campaign: the existing AppSec differential fixture, driven through
 * the red-team orchestrator over the whole loop
 *
 *   find -> prove -> gate -> attack -> heal -> re-attack -> learn
 *
 *   - `find` runs the deterministic AppSec probe runner against a loopback
 *     target and reports every confirmed finding with its hashed artifacts.
 *   - `prove` re-verifies those artifact digests and re-runs each generated
 *     regression test against the target: the test must FAIL, i.e. the
 *     weakness must reproduce, before the finding counts as proved.
 *   - `gate` maps each proved finding through the attack-class catalog
 *     (`catalog.ts`) to the class that claims that exact fixture case, derives
 *     the Guard rule proposal for the finding, and evaluates the proposal in
 *     the real Guard engine. The attack call must be denied by the proposed
 *     rule itself, not by default-deny. The proposal stays a draft: nothing is
 *     written to a Guard rules file.
 *   - `attack` executes the finding's probe again and requires the finding
 *     verdict to reproduce.
 *   - `heal` calls the AppSec heal proposal (`src/appsec/heal.ts`): a draft
 *     patch in an isolated git worktree, accepted only when the regression
 *     test fails before the patch and passes after it.
 *   - `re-attack` applies that verified patch inside the isolated worktree,
 *     boots the fixture from the patched tree, re-runs the probe and requires a
 *     clean verdict. A weakness that still reproduces fails the campaign. The
 *     worktree is restored to its base commit afterwards.
 *   - `learn` writes a deterministic summary (finding -> rule -> heal ->
 *     re-attack evidence plus a coverage delta against the catalog) as an
 *     artifact.
 *
 * Every stage is fail-closed: a missing predecessor, an unmapped catalog case,
 * a refused rule proposal, a non-deny Guard decision, a heal refusal, a still
 * vulnerable re-attack or a worktree that cannot be restored fails the stage,
 * and the orchestrator halts the campaign. Stages stay injectable: the probe
 * runners and the heal proposer can be replaced (tests, future adapters) as
 * long as they keep the same contract.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execFile, spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import {
  executeProbe,
  proposeHeal,
  proposalDigestOf,
  runAppSecProbes,
  sendProbeHttp,
  startWorktreeFixture,
  type HealFindingInput,
  type HealProposal,
  type HealReceiptSigner,
  type ProbeId,
  type ProbeOutcome,
  type ProposeHealOptions,
  type ProposeHealResult,
  type RunProbesFinding,
  type StartedTarget,
} from "../appsec/index.js";
import { canonicalizeJcs, sha256Hex } from "../receipts/canonical.js";
import { createGuard } from "../safety/guard/index.js";
import {
  fromAppSecReceipt,
  proposeGuardRule,
  proposalDigestOf as ruleProposalDigestOf,
  type GuardRuleProposal,
} from "../security/findings-to-rule.js";
import {
  ATTACK_CATALOG,
  buildCoverageReport,
  type AttackClassDefinition,
  type CoverageReport,
} from "./catalog.js";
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
import { parseLoopbackOrigin, type SignedRedTeamScope } from "./scope.js";

const execFileAsync = promisify(execFile);

const TEST_TIMEOUT_MS = 15_000;

/* ------------------------------------------------------------------ *
 * Artifact schemas
 * ------------------------------------------------------------------ */

export const REDTEAM_GATE_SCHEMA = "dirgha.redteam.gate/1" as const;
export const REDTEAM_ATTACK_SCHEMA = "dirgha.redteam.attack/1" as const;
export const REDTEAM_HEAL_SCHEMA = "dirgha.redteam.heal/1" as const;
export const REDTEAM_REATTACK_SCHEMA = "dirgha.redteam.reattack/1" as const;
export const REDTEAM_LEARN_SCHEMA = "dirgha.redteam.learn-summary/1" as const;

/** A stage that is deliberately not wired; it says so in its receipt. */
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

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function sha256File(path: string): Promise<string> {
  return sha256Hex(await readFile(path));
}

async function writeJsonArtifact(
  id: string,
  path: string,
  value: unknown,
): Promise<CampaignArtifact> {
  await mkdir(dirname(path), { recursive: true });
  const text = `${JSON.stringify(value, null, 2)}\n`;
  await writeFile(path, text, "utf8");
  return { id, sha256: sha256Hex(text), mediaType: "application/json", path };
}

/* ------------------------------------------------------------------ *
 * node:test runner (prove)
 * ------------------------------------------------------------------ */

interface RunNodeTestsResult {
  code: number;
  output: string;
}

async function runNodeTests(
  testPaths: string[],
  env: Record<string, string | undefined>,
): Promise<RunNodeTestsResult> {
  // `node --test` with no paths falls back to discovery over the whole cwd;
  // an empty finding set must run nothing instead.
  if (testPaths.length === 0) return { code: 0, output: "" };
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

/* ------------------------------------------------------------------ *
 * git helpers (re-attack applies and reverses the verified patch)
 * ------------------------------------------------------------------ */

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function runGit(args: string[], cwd: string): Promise<GitResult> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      maxBuffer: 8 * 1024 * 1024,
    });
    return { code: 0, stdout: String(stdout), stderr: String(stderr) };
  } catch (err) {
    const failure = err as { code?: number | string; stdout?: string; stderr?: string };
    return {
      code: typeof failure.code === "number" ? failure.code : 1,
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? "",
    };
  }
}

function runGitWithInput(
  args: string[],
  cwd: string,
  input: string,
): Promise<GitResult> {
  return new Promise((resolvePromise) => {
    const child = spawn("git", args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", () => {
      resolvePromise({ code: -1, stdout: "", stderr: "failed to spawn git" });
    });
    child.on("close", (code) => {
      resolvePromise({
        code: code ?? -1,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
    child.stdin.end(input, "utf8");
  });
}

/* ------------------------------------------------------------------ *
 * Gate: catalog cross-walk + Guard rule proposal + real Guard decision
 * ------------------------------------------------------------------ */

/**
 * The single catalog class that claims this exact AppSec fixture case, or
 * null. Zero matches means the finding is uncatalogued; more than one means
 * the catalog is ambiguous. Both fail closed in the gate stage.
 */
export function attackClassForProbe(probe: ProbeId): AttackClassDefinition | null {
  const matches = ATTACK_CATALOG.filter((entry) =>
    entry.coveredBy.some((claim) => claim.suite === "appsec-fixture" && claim.case === probe),
  );
  return matches.length === 1 ? matches[0]! : null;
}

export interface GateDecisionRecord {
  effect: string;
  allowed: boolean;
  requires_approval: boolean;
  rule_ids: string[];
  reason: string;
  policy_version: string;
  trace_id: string;
}

/**
 * Evaluate the proposed rule in the real Guard engine with no built-in or
 * user rules, so the only thing that can deny the attack call is the proposal.
 * The decision must be deny *and* name the proposed rule: default-deny alone
 * is not evidence the rule works.
 */
export function evaluateGuardDecision(
  proposal: GuardRuleProposal,
  origin: string,
  probe: ProbeId,
  workDir: string,
): { ok: true; decision: GateDecisionRecord } | { ok: false; reason: string } {
  let host: string;
  try {
    host = new URL(origin).hostname;
  } catch {
    return { ok: false, reason: "target_origin_invalid" };
  }
  let decision;
  try {
    const guard = createGuard({
      cwd: workDir,
      homeDir: workDir,
      includeBuiltins: false,
      rules: [proposal.rule],
    });
    decision = guard.check({
      tool: "appsec_probe",
      action: "network",
      target: host,
      inputs: { probe },
    });
  } catch (err) {
    return { ok: false, reason: `guard_evaluation_failed:${errorMessage(err)}` };
  }
  if (decision.effect !== "deny") {
    return { ok: false, reason: `guard_decision_not_deny:${decision.effect}` };
  }
  if (!decision.ruleIds.includes(proposal.rule.id)) {
    return { ok: false, reason: "guard_rule_not_matched" };
  }
  return {
    ok: true,
    decision: {
      effect: decision.effect,
      allowed: decision.allowed,
      requires_approval: decision.requiresApproval,
      rule_ids: [...decision.ruleIds].sort(),
      reason: decision.reason,
      policy_version: decision.policyVersion,
      trace_id: decision.trace.traceId,
    },
  };
}

/* ------------------------------------------------------------------ *
 * Learn: deterministic summary
 * ------------------------------------------------------------------ */

export interface LearnRuleEvidence {
  proposal_id: string;
  effect: string;
  action: string;
  resource: string;
  guard_decision: {
    effect: string;
    rule_ids: string[];
    policy_version: string;
  };
}

export interface LearnHealEvidence {
  rule_id: string;
  patch_sha256: string;
  before_exit_code: number | null;
  after_exit_code: number | null;
}

export interface LearnReAttackEvidence {
  verdict: string;
  summary: string;
}

export interface LearnFindingInput {
  findingId: string;
  probe: string;
  attackClass: string;
  rule: LearnRuleEvidence;
  heal: LearnHealEvidence;
  reAttack: LearnReAttackEvidence;
}

export interface LearnFindingRecord {
  finding_id: string;
  probe: string;
  attack_class: string;
  rule: LearnRuleEvidence;
  heal: LearnHealEvidence;
  re_attack: LearnReAttackEvidence;
}

export interface LearnClassCoverage {
  id: string;
  status: string;
  claimed_cases: string[];
  exercised_cases: string[];
  claimed_not_exercised: string[];
  unclaimed_exercised: string[];
}

export interface LearnCoverage {
  catalog: { total: number; covered: number; partial: number; none: number };
  classes: LearnClassCoverage[];
}

export interface LearnSummary {
  schema: typeof REDTEAM_LEARN_SCHEMA;
  campaign_id: string;
  findings: LearnFindingRecord[];
  coverage: LearnCoverage;
}

export interface BuildLearnSummaryInput {
  campaignId: string;
  findings: readonly LearnFindingInput[];
  /** Override for tests; defaults to the current catalog report. */
  coverage?: CoverageReport;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Build the learn summary. Deterministic: records and every list are sorted,
 * and nothing time-, port- or path-dependent is carried in. It also refuses to
 * summarize a finding whose heal or re-attack did not actually prove the fix,
 * so a learn artifact can never claim success from an unproved stage.
 */
export function buildLearnSummary(input: BuildLearnSummaryInput): LearnSummary {
  const coverage = input.coverage ?? buildCoverageReport();
  const findings: LearnFindingRecord[] = [...input.findings]
    .map((finding) => ({
      finding_id: finding.findingId,
      probe: finding.probe,
      attack_class: finding.attackClass,
      rule: {
        ...finding.rule,
        guard_decision: {
          ...finding.rule.guard_decision,
          rule_ids: [...finding.rule.guard_decision.rule_ids].sort(),
        },
      },
      heal: { ...finding.heal },
      re_attack: { ...finding.reAttack },
    }))
    .sort((a, b) => compareStrings(a.finding_id, b.finding_id));

  const seen = new Set<string>();
  for (const finding of findings) {
    if (seen.has(finding.finding_id)) {
      throw new Error(`duplicate_learn_finding:${finding.finding_id}`);
    }
    seen.add(finding.finding_id);
    if (finding.rule.guard_decision.effect !== "deny") {
      throw new Error(`learn_guard_not_deny:${finding.finding_id}`);
    }
    if (
      typeof finding.heal.before_exit_code !== "number" ||
      finding.heal.before_exit_code === 0
    ) {
      throw new Error(`learn_heal_not_reproduced:${finding.finding_id}`);
    }
    if (finding.heal.after_exit_code !== 0) {
      throw new Error(`learn_heal_not_verified:${finding.finding_id}`);
    }
    if (finding.re_attack.verdict !== "clean") {
      throw new Error(`learn_reattack_not_clean:${finding.finding_id}`);
    }
  }

  const classIds = [...new Set(findings.map((finding) => finding.attack_class))].sort(
    compareStrings,
  );
  const classes: LearnClassCoverage[] = classIds.map((id) => {
    const record = coverage.classes.find((entry) => entry.id === id);
    if (record === undefined) throw new Error(`unknown_attack_class:${id}`);
    const claimed = record.verified.map((claim) => `${claim.suite}:${claim.case}`).sort(compareStrings);
    const exercised = [
      ...new Set(
        findings
          .filter((finding) => finding.attack_class === id)
          .map((finding) => `appsec-fixture:${finding.probe}`),
      ),
    ].sort(compareStrings);
    const claimedSet = new Set(claimed);
    const exercisedSet = new Set(exercised);
    return {
      id,
      status: record.status,
      claimed_cases: claimed,
      exercised_cases: exercised,
      claimed_not_exercised: claimed.filter((entry) => !exercisedSet.has(entry)),
      unclaimed_exercised: exercised.filter((entry) => !claimedSet.has(entry)),
    };
  });

  return {
    schema: REDTEAM_LEARN_SCHEMA,
    campaign_id: input.campaignId,
    findings,
    coverage: {
      catalog: {
        total: coverage.summary.total,
        covered: coverage.summary.covered,
        partial: coverage.summary.partial,
        none: coverage.summary.none,
      },
      classes,
    },
  };
}

/** Canonical bytes for the learn artifact: stable order, trailing newline. */
export function renderLearnSummary(summary: LearnSummary): string {
  return `${JSON.stringify(summary, null, 2)}\n`;
}

/* ------------------------------------------------------------------ *
 * Stage set
 * ------------------------------------------------------------------ */

interface FindingProof {
  evidence_sha256: string;
  test_sha256: string;
  digests_match: boolean;
  exit_code: number;
  reproduced: boolean;
}

interface GateRecord {
  attack_class: string;
  proposal: GuardRuleProposal;
  decision: GateDecisionRecord;
}

interface AttackRecord {
  verdict: "finding";
  summary: string;
  exchange_count: number;
  request_hashes: string[];
}

interface HealRecord {
  proposal: HealProposal;
}

interface ReAttackRecord {
  verdict: "clean";
  summary: string;
  exchange_count: number;
  request_hashes: string[];
}

interface PipelineEntry {
  finding: RunProbesFinding;
  proof?: FindingProof;
  gate?: GateRecord;
  attack?: AttackRecord;
  heal?: HealRecord;
  reAttack?: ReAttackRecord;
}

export interface AppSecFixtureStageOptions {
  /** Loopback origin of the AppSec fixture API. */
  target: string;
  /** Campaign output directory (the orchestrator's outputDir). */
  outputDir: string;
  probes?: readonly ProbeId[];
  now?: Date;
  /** Git repository the heal stage drafts its patch in; defaults to the process cwd. */
  repoPath?: string;
  /** Parent directory for heal worktrees; defaults to `<outputDir>/heal-worktrees`. */
  worktreeRoot?: string;
  /** Optional signer for `heal.proposed` receipts. */
  healSigner?: HealReceiptSigner;
  /** Injection point for the attack probe; must keep the finding/clean verdict contract. */
  attackProbe?: (probe: ProbeId, origin: string) => Promise<ProbeOutcome>;
  /** Injection point for the re-attack probe; must keep the finding/clean verdict contract. */
  reAttackProbe?: (probe: ProbeId, origin: string) => Promise<ProbeOutcome>;
  /** Injection point for the heal proposer; must keep the proposal/refusal contract. */
  healProposal?: (
    finding: HealFindingInput,
    options: ProposeHealOptions,
  ) => Promise<ProposeHealResult>;
}

const defaultProbeRunner = (probe: ProbeId, origin: string): Promise<ProbeOutcome> =>
  executeProbe(probe, origin, sendProbeHttp);

/**
 * Build the full fixture stage set over the AppSec fixture: real AppSec
 * `find`/`prove`, catalog-backed `gate`, probe `attack`, worktree `heal`,
 * patched-worktree `re-attack` and deterministic `learn`.
 */
export function createAppSecFixtureStages(
  options: AppSecFixtureStageOptions,
): CampaignStage[] {
  const pipeline: PipelineEntry[] = [];
  let findRunPath: string | null = null;
  const appsecDir = join(options.outputDir, "appsec");
  const runAttackProbe = options.attackProbe ?? defaultProbeRunner;
  const runReAttackProbe = options.reAttackProbe ?? defaultProbeRunner;
  const runHealProposal = options.healProposal ?? proposeHeal;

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
      pipeline.length = 0;
      for (const finding of result.findings) pipeline.push({ finding });
      findRunPath = result.runPath;
      const artifacts: CampaignArtifact[] = [
        {
          id: "appsec-run",
          sha256: await sha256File(result.runPath),
          mediaType: "application/json",
          path: result.runPath,
        },
      ];
      for (const finding of result.findings) {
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
        summary: `${result.findings.length} confirmed findings over ${result.probes.length} probes`,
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
      const needsTenantToken = pipeline.some(
        (entry) => entry.finding.probe === "tenant_boundary",
      );
      const tenantToken = needsTenantToken
        ? await fixtureTenantToken(options.target)
        : null;
      if (needsTenantToken && tenantToken === null) {
        return { status: "failed", reason: "tenant_token_unavailable", iterations: 0 };
      }

      const proofs: Array<Record<string, unknown>> = [];
      const digests = new Map<
        string,
        { evidenceSha256: string; testSha256: string; matches: boolean }
      >();
      for (const entry of pipeline) {
        const finding = entry.finding;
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
            pipeline.map((entry) => entry.finding.paths.testPath),
            { APPSEC_TENANT_A_TOKEN: tenantToken ?? undefined },
          )
        : { code: -1, output: "" };
      for (const entry of pipeline) {
        const finding = entry.finding;
        const digest = digests.get(finding.findingId)!;
        // The regression test asserts the SAFE behavior, so on a vulnerable
        // target it must fail. A passing test would mean the weakness is not
        // reproducible and the finding is only a lead.
        const reproduced =
          digest.matches &&
          executed.code !== 0 &&
          reproducedFromTap(executed.output, finding.findingId);
        entry.proof = {
          evidence_sha256: `sha256:${digest.evidenceSha256}`,
          test_sha256: `sha256:${digest.testSha256}`,
          digests_match: digest.matches,
          exit_code: executed.code,
          reproduced,
        };
        proofs.push({
          findingId: finding.findingId,
          probe: finding.probe,
          evidenceSha256: entry.proof.evidence_sha256,
          testSha256: entry.proof.test_sha256,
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

  const gate: CampaignStage = {
    id: "gate",
    async run() {
      if (findRunPath === null) {
        return { status: "failed", reason: "gate_requires_find", iterations: 0 };
      }
      if (!pipeline.every((entry) => entry.proof?.reproduced === true)) {
        return { status: "failed", reason: "gate_requires_prove", iterations: 0 };
      }
      const decisions: Array<Record<string, unknown>> = [];
      for (const entry of pipeline) {
        const probe = entry.finding.probe;
        const classEntry = attackClassForProbe(probe);
        if (classEntry === null) {
          return {
            status: "failed",
            reason: `catalog_class_unmapped:${probe}`,
            iterations: decisions.length,
          };
        }
        const proposed = proposeGuardRule(fromAppSecReceipt(entry.finding.receipt));
        if (!proposed.ok) {
          return {
            status: "failed",
            reason: `guard_rule_refused:${probe}:${proposed.code}`,
            iterations: decisions.length,
          };
        }
        if (ruleProposalDigestOf(proposed.proposal) !== proposed.proposal.proposalDigest) {
          return {
            status: "failed",
            reason: `guard_rule_tampered:${probe}`,
            iterations: decisions.length,
          };
        }
        const evaluated = evaluateGuardDecision(
          proposed.proposal,
          options.target,
          probe,
          options.outputDir,
        );
        if (!evaluated.ok) {
          return {
            status: "failed",
            reason: `gate_decision_failed:${probe}:${evaluated.reason}`,
            iterations: decisions.length,
          };
        }
        entry.gate = {
          attack_class: classEntry.id,
          proposal: proposed.proposal,
          decision: evaluated.decision,
        };
        decisions.push({
          finding_id: entry.finding.findingId,
          probe,
          attack_class: classEntry.id,
          taxonomies: classEntry.taxonomies,
          probe_template: classEntry.probeTemplate,
          proposal: proposed.proposal,
          decision: evaluated.decision,
        });
      }
      const artifact = await writeJsonArtifact(
        "gate-decisions",
        join(options.outputDir, "gate", "decisions.json"),
        { schema: REDTEAM_GATE_SCHEMA, decisions },
      );
      return {
        status: "completed",
        summary: `${decisions.length} findings mapped to Guard deny rules`,
        artifacts: [artifact],
        iterations: decisions.length,
      };
    },
  };

  const attack: CampaignStage = {
    id: "attack",
    async run() {
      if (!pipeline.every((entry) => entry.gate !== undefined)) {
        return { status: "failed", reason: "attack_requires_gate", iterations: 0 };
      }
      const results: Array<Record<string, unknown>> = [];
      for (const entry of pipeline) {
        const probe = entry.finding.probe;
        let outcome: ProbeOutcome;
        try {
          outcome = await runAttackProbe(probe, options.target);
        } catch (err) {
          return {
            status: "failed",
            reason: `attack_error:${probe}:${errorMessage(err)}`,
            iterations: results.length,
          };
        }
        if (outcome.verdict !== "finding") {
          return {
            status: "failed",
            reason: `attack_not_reproduced:${probe}`,
            iterations: results.length,
          };
        }
        entry.attack = {
          verdict: "finding",
          summary: outcome.summary,
          exchange_count: outcome.exchanges.length,
          request_hashes: outcome.exchanges.map((exchange) => exchange.request.requestHash),
        };
        results.push({
          finding_id: entry.finding.findingId,
          probe,
          verdict: outcome.verdict,
          summary: outcome.summary,
          exchanges: outcome.exchanges.length,
        });
      }
      const artifact = await writeJsonArtifact(
        "attack-results",
        join(options.outputDir, "attack", "results.json"),
        { schema: REDTEAM_ATTACK_SCHEMA, results },
      );
      return {
        status: "completed",
        summary: `${results.length} attacks reproduced`,
        artifacts: [artifact],
        iterations: results.length,
      };
    },
  };

  const heal: CampaignStage = {
    id: "heal",
    async run(context) {
      if (!pipeline.every((entry) => entry.attack !== undefined)) {
        return { status: "failed", reason: "heal_requires_attack", iterations: 0 };
      }
      const repoPath = options.repoPath ?? process.cwd();
      const worktreeRoot = options.worktreeRoot ?? join(options.outputDir, "heal-worktrees");
      const records: Array<Record<string, unknown>> = [];
      for (const entry of pipeline) {
        const probe = entry.finding.probe;
        const input: HealFindingInput = {
          findingId: entry.finding.findingId,
          probe,
          target: entry.finding.receipt.target,
          evidenceSha256: entry.finding.evidenceSha256,
          testSha256: entry.finding.testSha256,
          receipt: entry.finding.receipt,
          regressionTestPath: entry.finding.paths.testPath,
        };
        const result = await runHealProposal(input, {
          repoPath,
          worktreeRoot,
          ...(options.healSigner !== undefined ? { signer: options.healSigner } : {}),
          now: context.now,
        });
        if (result.kind !== "proposal") {
          return {
            status: "failed",
            reason: `heal_refused:${probe}:${result.reason}`,
            iterations: records.length,
          };
        }
        const proposal = result.proposal;
        if (
          proposal.verification.status !== "passed" ||
          proposal.verification.before.exitCode === 0 ||
          proposal.verification.after.exitCode !== 0
        ) {
          return {
            status: "failed",
            reason: `heal_verification_invalid:${probe}`,
            iterations: records.length,
          };
        }
        entry.heal = { proposal };
        records.push({
          finding_id: entry.finding.findingId,
          probe,
          proposal_id: proposal.id,
          rule_id: proposal.ruleId,
          patch_sha256: proposal.patchSha256,
          before_exit_code: proposal.verification.before.exitCode,
          after_exit_code: proposal.verification.after.exitCode,
          worktree_path: proposal.worktreePath,
        });
      }
      const artifact = await writeJsonArtifact(
        "heal-proposals",
        join(options.outputDir, "heal", "proposals.json"),
        { schema: REDTEAM_HEAL_SCHEMA, proposals: records },
      );
      return {
        status: "completed",
        summary: `${records.length} verified heal proposals drafted`,
        artifacts: [artifact],
        iterations: records.length,
      };
    },
  };

  const reAttack: CampaignStage = {
    id: "re-attack",
    async run() {
      if (!pipeline.every((entry) => entry.heal !== undefined)) {
        return { status: "failed", reason: "reattack_requires_heal", iterations: 0 };
      }
      const results: Array<Record<string, unknown>> = [];
      for (const entry of pipeline) {
        const probe = entry.finding.probe;
        const proposal = entry.heal!.proposal;
        if (proposalDigestOf(proposal) !== proposal.proposalDigest) {
          return {
            status: "failed",
            reason: `reattack_proposal_tampered:${probe}`,
            iterations: results.length,
          };
        }
        if (sha256Hex(proposal.patch) !== proposal.patchSha256) {
          return {
            status: "failed",
            reason: `reattack_patch_integrity:${probe}`,
            iterations: results.length,
          };
        }
        const worktree = proposal.worktreePath;
        const check = await runGitWithInput(
          ["apply", "--check", "--whitespace=nowarn", "-"],
          worktree,
          proposal.patch,
        );
        if (check.code !== 0) {
          return {
            status: "failed",
            reason: `reattack_apply_check_failed:${probe}`,
            iterations: results.length,
          };
        }
        const applied = await runGitWithInput(
          ["apply", "--whitespace=nowarn", "-"],
          worktree,
          proposal.patch,
        );
        if (applied.code !== 0) {
          return {
            status: "failed",
            reason: `reattack_apply_failed:${probe}`,
            iterations: results.length,
          };
        }

        let outcome: ProbeOutcome | null = null;
        let failure: string | null = null;
        let fixture: StartedTarget | null = null;
        try {
          const diff = await runGit(["diff", "--name-only"], worktree);
          const changed = diff.stdout.split(/\r?\n/).filter((line) => line.length > 0).sort();
          const expected = [...proposal.changedFiles].sort();
          if (canonicalizeJcs(changed) !== canonicalizeJcs(expected)) {
            failure = `reattack_changed_files_mismatch:${probe}`;
          } else {
            fixture = await startWorktreeFixture(worktree);
            outcome = await runReAttackProbe(probe, fixture.url);
          }
        } catch (err) {
          failure = `reattack_error:${probe}:${errorMessage(err)}`;
        } finally {
          if (fixture !== null) {
            try {
              await fixture.stop();
            } catch {
              // The restore check below is the authority on worktree state.
            }
          }
        }

        const reversed = await runGitWithInput(
          ["apply", "-R", "--whitespace=nowarn", "-"],
          worktree,
          proposal.patch,
        );
        const status = await runGit(["status", "--porcelain"], worktree);
        if (reversed.code !== 0 || status.stdout.trim() !== "") {
          return {
            status: "failed",
            reason: `reattack_worktree_restore_failed:${probe}`,
            iterations: results.length,
          };
        }
        if (failure !== null) {
          return { status: "failed", reason: failure, iterations: results.length };
        }
        if (outcome === null || outcome.verdict !== "clean") {
          return {
            status: "failed",
            reason: `reattack_still_vulnerable:${probe}`,
            iterations: results.length,
          };
        }
        entry.reAttack = {
          verdict: "clean",
          summary: outcome.summary,
          exchange_count: outcome.exchanges.length,
          request_hashes: outcome.exchanges.map((exchange) => exchange.request.requestHash),
        };
        results.push({
          finding_id: entry.finding.findingId,
          probe,
          verdict: outcome.verdict,
          summary: outcome.summary,
          exchanges: outcome.exchanges.length,
        });
      }
      const artifact = await writeJsonArtifact(
        "reattack-results",
        join(options.outputDir, "re-attack", "results.json"),
        { schema: REDTEAM_REATTACK_SCHEMA, results },
      );
      return {
        status: "completed",
        summary: `${results.length} patched worktrees no longer reproduce the weakness`,
        artifacts: [artifact],
        iterations: results.length,
      };
    },
  };

  const learn: CampaignStage = {
    id: "learn",
    async run(context) {
      if (!pipeline.every((entry) => entry.reAttack !== undefined)) {
        return { status: "failed", reason: "learn_requires_reattack", iterations: 0 };
      }
      const summary = buildLearnSummary({
        campaignId: context.campaignId,
        findings: pipeline.map((entry) => ({
          findingId: entry.finding.findingId,
          probe: entry.finding.probe,
          attackClass: entry.gate!.attack_class,
          rule: {
            proposal_id: entry.gate!.proposal.proposalId,
            effect: entry.gate!.proposal.effect,
            action: entry.gate!.proposal.rule.action,
            resource: entry.gate!.proposal.rule.resource,
            guard_decision: {
              effect: entry.gate!.decision.effect,
              rule_ids: entry.gate!.decision.rule_ids,
              policy_version: entry.gate!.decision.policy_version,
            },
          },
          heal: {
            rule_id: entry.heal!.proposal.ruleId,
            patch_sha256: entry.heal!.proposal.patchSha256,
            before_exit_code: entry.heal!.proposal.verification.before.exitCode,
            after_exit_code: entry.heal!.proposal.verification.after.exitCode,
          },
          reAttack: {
            verdict: entry.reAttack!.verdict,
            summary: entry.reAttack!.summary,
          },
        })),
      });
      const text = renderLearnSummary(summary);
      const path = join(options.outputDir, "learn", "summary.json");
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text, "utf8");
      return {
        status: "completed",
        summary: `${summary.findings.length} findings learned; coverage delta recorded`,
        artifacts: [
          {
            id: "learn-summary",
            sha256: sha256Hex(text),
            mediaType: "application/json",
            path,
          },
        ],
        iterations: 0,
      };
    },
  };

  return [find, prove, gate, attack, heal, reAttack, learn];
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
  /** Forwarded to the stage set (see `AppSecFixtureStageOptions`). */
  repoPath?: string;
  worktreeRoot?: string;
  attackProbe?: AppSecFixtureStageOptions["attackProbe"];
  reAttackProbe?: AppSecFixtureStageOptions["reAttackProbe"];
  healProposal?: AppSecFixtureStageOptions["healProposal"];
}

/**
 * Run the fixture campaign end to end: signed scope check, the full
 * find -> learn loop, chained campaign receipts.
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
      ...(options.repoPath !== undefined ? { repoPath: options.repoPath } : {}),
      ...(options.worktreeRoot !== undefined ? { worktreeRoot: options.worktreeRoot } : {}),
      healSigner: options.signer,
      ...(options.attackProbe !== undefined ? { attackProbe: options.attackProbe } : {}),
      ...(options.reAttackProbe !== undefined ? { reAttackProbe: options.reAttackProbe } : {}),
      ...(options.healProposal !== undefined ? { healProposal: options.healProposal } : {}),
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
