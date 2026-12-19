/**
 * Deterministic solo-vs-relay benchmark self-test.
 *
 * Both arms run through the real control plane over HTTP and the real
 * DurableRunner with MockExecutor scripted agents; both are scored host-side by
 * the same `bench/relay-swarm/eval-score.mjs` evaluator on a bumpy numeric
 * landscape (six idea basins, each a penalized quadratic with its own local
 * optimum and ceiling; minimize).
 *
 * - Relay arm: real relay loop, one fresh leg at a time, clean workspace seeded
 *   only with the best artifact, one numeric target, host-side evaluator,
 *   promotion/rejection, auto-advance up to maxLegs / target / budget.
 * - Solo arm: one long-running automation run whose scripted agent keeps its
 *   initial idea and only local-tweaks x inside that basin (lock-in).
 *
 * This is an honest mechanism self-test, NOT an LLM result. See
 * bench/relay-swarm/README.md for limitations. Evidence JSON is written to
 * `surface-excellence/evidence/relay-bench-2026-12-19.json` on Windows (or a
 * temp directory elsewhere / DIRGHA_RELAY_EVIDENCE_DIR when set).
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import { api, startTestServer } from "./support.ts";
import { createWorkspace, mintTokenOrFail, registerUser, type AuthSession } from "./auth-helpers.ts";
import { DurableRunner, HttpRunnerApi } from "../src/runner/worker.ts";
import { MockExecutor } from "../src/runner/executors.ts";
import { runEvaluator } from "../src/avatars/relay-evaluator.ts";

const ROOT = resolve(import.meta.dirname, "../../..");
const EVAL_SCORE = resolve(ROOT, "bench/relay-swarm/eval-score.mjs");
const POLICIES_URL = pathToFileURL(resolve(ROOT, "bench/relay-swarm/policies.mjs")).href;

interface PoliciesModule {
  SEED_JSON: string;
  SEED_SCORE: number;
  BEST_KNOWN_SCORE: number;
  IDEAS: Record<string, { center: number; ceiling: number; step: number }>;
  relayLegPolicy(seed: number, legNumber: number, baseArtifactContent: string): string;
  soloPolicy(seed: number, steps: number, seedArtifactContent?: string): string;
}

const SEEDS = [1, 2, 3, 4, 5, 6];
const MAX_LEGS = 6;
const LEG_BUDGET_CENTS = 10;
const BUDGET_CENTS = MAX_LEGS * LEG_BUDGET_CENTS;
const TARGET_SCORE = 2.5;

interface RelaySummary {
  id: string;
  bestScore: number | null;
  bestArtifact: string | null;
  status: string;
  legsUsed: number;
  spentCents: number;
}

interface RelayLegRow {
  legNumber: number;
  baseScore: number | null;
  baseArtifact: string | null;
  targetScore: number | null;
  resultScore: number | null;
  verdict: string | null;
  status: string;
}

interface RelayDetail {
  relay: RelaySummary;
  legs: RelayLegRow[];
}

interface SeedResult {
  seed: number;
  solo: {
    bestScore: number;
    artifact: string;
    steps: number;
    spentCents: number;
  };
  relay: {
    bestScore: number;
    targetHit: boolean;
    status: string;
    legsUsed: number;
    spentCents: number;
    trajectory: Array<{
      leg: number;
      baseScore: number | null;
      targetScore: number | null;
      resultScore: number | null;
      verdict: string | null;
    }>;
  };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] as number;
  return ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

async function runSeed(
  server: Awaited<ReturnType<typeof startTestServer>>,
  owner: AuthSession,
  policies: PoliciesModule,
  evalTmpRoot: string,
  relayWorkspaceRoot: string,
  seed: number,
): Promise<SeedResult> {
  const base = server.baseUrl;
  const workspace = await createWorkspace(server, owner, `Relay Bench seed ${seed}`);
  const wid = workspace.id;
  const token = (await mintTokenOrFail(server, owner, wid, `bench-runner-${seed}`, "approver")).token;
  const runnerApi = new HttpRunnerApi({ baseUrl: base, workspaceId: wid, token });

  // ── Solo arm: one long-running automation run, locked to its initial idea ──
  const soloAutomation = await api<{ automation: { id: string } }>(base, "POST", `/api/v1/workspaces/${wid}/automations`, {
    cookie: owner.cookie,
    csrf: owner.csrfToken,
    body: {
      name: "Solo long-running optimizer",
      prompt: "Locally tune the numeric artifact.",
      triggerType: "webhook",
    },
  });
  assert.equal(soloAutomation.status, 201, JSON.stringify(soloAutomation.body));
  const soloQueued = await api(base, "POST", `/api/v1/workspaces/${wid}/automations/${soloAutomation.body.automation.id}/run`, {
    cookie: owner.cookie,
    csrf: owner.csrfToken,
  });
  assert.equal(soloQueued.status, 202);

  let soloArtifact = "";
  const soloExecutor = new MockExecutor(async (input) => {
    assert.equal(input.relay ?? null, null, "solo arm is a non-relay run");
    assert.equal(input.workspaceDir, undefined);
    soloArtifact = policies.soloPolicy(seed, MAX_LEGS, policies.SEED_JSON);
    return { status: "succeeded", output: soloArtifact };
  });
  const soloRunner = new DurableRunner(runnerApi, soloExecutor, {
    baseUrl: base,
    workspaceId: wid,
    owner: `solo-bench-${seed}`,
    leaseMs: 30_000,
    heartbeatIntervalMs: 5_000,
    pollIntervalMs: 5,
    autoRegister: false,
  });
  const soloOutcome = await soloRunner.runOnce();
  assert.equal(soloOutcome.outcome, "succeeded", JSON.stringify(soloOutcome));
  const soloEvaluation = await runEvaluator(
    { command: process.execPath, args: [EVAL_SCORE, "artifact.txt"], artifactPath: "artifact.txt" },
    { candidate: soloArtifact, tmpRoot: evalTmpRoot },
  );
  assert.equal(soloEvaluation.ok, true, `solo evaluation failed: ${soloEvaluation.error}`);
  const soloScore = soloEvaluation.score as number;

  // ── Relay arm: real relay loop + runner + clean workspaces + host evaluator ──
  const relayRes = await api<{ relay: RelaySummary; leg: { id: string } | null }>(
    base,
    "POST",
    `/api/v1/workspaces/${wid}/avatar-relays`,
    {
      cookie: owner.cookie,
      csrf: owner.csrfToken,
      body: {
        name: `Relay bench seed ${seed}`,
        goalPrompt: "Improve the JSON artifact to minimize the host score.",
        direction: "minimize",
        evaluatorCmd: process.execPath,
        evaluatorArgs: [EVAL_SCORE, "artifact.txt"],
        artifactPath: "artifact.txt",
        seedArtifact: policies.SEED_JSON,
        targetScore: TARGET_SCORE,
        budgetCents: BUDGET_CENTS,
        legBudgetCents: LEG_BUDGET_CENTS,
        maxLegs: MAX_LEGS,
      },
    },
  );
  assert.equal(relayRes.status, 201, JSON.stringify(relayRes.body));
  const relayId = relayRes.body.relay.id;
  assert.equal(relayRes.body.relay.bestScore, policies.SEED_SCORE);

  const legWorkspaces: string[] = [];
  const relayExecutor = new MockExecutor(async (input) => {
    assert.ok(input.relay, "relay arm leg has a relay brief");
    assert.ok(input.workspaceDir, "relay arm leg has a clean workspace");
    legWorkspaces.push(input.workspaceDir);
    const baseContent = readFileSync(join(input.workspaceDir, input.relay.artifactPath), "utf8");
    assert.equal(baseContent, input.relay.baseArtifact?.content);
    assert.equal(input.relay.direction, "minimize");
    const candidate = policies.relayLegPolicy(seed, input.relay.legNumber, baseContent);
    return { status: "succeeded", artifact: { content: candidate, filename: input.relay.artifactPath } };
  });
  const relayRunner = new DurableRunner(runnerApi, relayExecutor, {
    baseUrl: base,
    workspaceId: wid,
    owner: `relay-bench-${seed}`,
    leaseMs: 30_000,
    heartbeatIntervalMs: 5_000,
    pollIntervalMs: 5,
    autoRegister: false,
    relayWorkspaceRoot: relayWorkspaceRoot,
  });
  for (let guard = 0; guard < MAX_LEGS + 2; guard += 1) {
    const outcome = await relayRunner.runOnce();
    for (const dir of legWorkspaces) assert.equal(existsSync(dir), false, "leg workspace cleaned after each leg");
    if (outcome.outcome === "idle") break;
    assert.equal(outcome.outcome, "succeeded", JSON.stringify(outcome));
  }

  const detailRes = await api<RelayDetail>(base, "GET", `/api/v1/workspaces/${wid}/avatar-relays/${relayId}`, {
    cookie: owner.cookie,
  });
  assert.equal(detailRes.status, 200);
  const relay = detailRes.body.relay;
  assert.ok(relay.bestScore !== null);
  assert.equal(relay.legsUsed, detailRes.body.legs.length);

  return {
    seed,
    solo: {
      bestScore: soloScore,
      artifact: soloArtifact,
      steps: MAX_LEGS,
      spentCents: BUDGET_CENTS,
    },
    relay: {
      bestScore: relay.bestScore as number,
      targetHit: relay.status === "target_hit",
      status: relay.status,
      legsUsed: relay.legsUsed,
      spentCents: relay.spentCents,
      trajectory: detailRes.body.legs.map((leg) => ({
        leg: leg.legNumber,
        baseScore: leg.baseScore,
        targetScore: leg.targetScore,
        resultScore: leg.resultScore,
        verdict: leg.verdict,
      })),
    },
  };
}

describe("relay benchmark self-test (scripted agents, real relay loop)", () => {
  it("relay beats locked-in solo across seeds on the bumpy numeric landscape and writes evidence", async (t) => {
    const policies = (await import(POLICIES_URL)) as PoliciesModule;
    const server = await startTestServer();
    t.after(() => server.close());
    const owner = await registerUser(server, "owner-relay-bench@example.com");
    const evalTmpRoot = mkdtempSync(join(tmpdir(), "dirgha-bench-eval-"));
    const relayWorkspaceRoot = mkdtempSync(join(tmpdir(), "dirgha-bench-relay-"));
    t.after(() => {
      rmSync(evalTmpRoot, { recursive: true, force: true });
      rmSync(relayWorkspaceRoot, { recursive: true, force: true });
    });

    const results: SeedResult[] = [];
    for (const seed of SEEDS) {
      results.push(await runSeed(server, owner, policies, evalTmpRoot, relayWorkspaceRoot, seed));
    }

    const relayWins = results.filter((r) => r.relay.bestScore < r.solo.bestScore).length;
    const ties = results.filter((r) => r.relay.bestScore === r.solo.bestScore).length;
    const soloWins = results.filter((r) => r.relay.bestScore > r.solo.bestScore).length;
    const medianSoloBest = median(results.map((r) => r.solo.bestScore));
    const medianRelayBest = median(results.map((r) => r.relay.bestScore));
    const relayTargetHits = results.filter((r) => r.relay.targetHit).length;
    const medianRelaySpentCents = median(results.map((r) => r.relay.spentCents));
    const medianRelayLegsUsed = median(results.map((r) => r.relay.legsUsed));
    const summary = {
      n: results.length,
      relayWins,
      ties,
      soloWins,
      medianSoloBest,
      medianRelayBest,
      soloTargetHits: results.filter((r) => r.solo.bestScore <= TARGET_SCORE).length,
      relayTargetHits,
      medianRelaySpentCents,
      medianRelayLegsUsed,
      budgetCents: BUDGET_CENTS,
      maxLegs: MAX_LEGS,
      targetScore: TARGET_SCORE,
    };

    const evidence = {
      kind: "deterministic-scripted-self-test",
      date: "2026-12-19",
      title: "Solo vs relay on a bumpy numeric landscape (scripted agents; real relay loop, runner and host evaluator)",
      notAnLlmResult: true,
      landscape: {
        direction: "minimize",
        artifact: "JSON {x: number in [0,100], idea: string}",
        seedArtifact: policies.SEED_JSON,
        seedScore: policies.SEED_SCORE,
        bestKnownScore: policies.BEST_KNOWN_SCORE,
        targetScore: TARGET_SCORE,
        ideas: policies.IDEAS,
      },
      arms: {
        solo: {
          description: "One long-running automation run; scripted agent keeps its initial idea (grid_search) and only locally tweaks x.",
          stepsPerRun: MAX_LEGS,
          spentCentsPerRun: BUDGET_CENTS,
        },
        relay: {
          description: "Real relay loop via HTTP control plane + DurableRunner + MockExecutor; clean per-leg workspace seeded only with best artifact; host-side eval-score evaluator; auto-advance.",
          maxLegs: MAX_LEGS,
          legBudgetCents: LEG_BUDGET_CENTS,
          budgetCents: BUDGET_CENTS,
          targetScore: TARGET_SCORE,
        },
      },
      seeds: results,
      summary,
      limitations: [
        "Scripted deterministic policies, not language models; lock-in is encoded by the solo policy, not measured from model behavior.",
        "n = 6 seeds on one synthetic landscape with a fixed budget; no statistical significance claim.",
        "Tests relay control-plane mechanics end to end offline; a real-model pilot requires TokenRouter models and its own evidence.",
      ],
    };

    const evidenceRawDir = process.env.DIRGHA_RELAY_EVIDENCE_DIR;
    const evidenceDir =
      evidenceRawDir && evidenceRawDir.trim().length > 0
        ? evidenceRawDir.trim()
        : process.platform === "win32"
          ? "D:\\Programs\\Capy\\workspace\\surface-excellence\\evidence"
          : join(tmpdir(), "dirgha-relay-bench");
    mkdirSync(evidenceDir, { recursive: true });
    const evidencePath = join(evidenceDir, "relay-bench-2026-12-19.json");
    writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
    assert.equal(existsSync(evidencePath), true);
    const written = JSON.parse(readFileSync(evidencePath, "utf8")) as { summary: typeof summary };
    assert.deepEqual(written.summary, summary);

    console.log(`[relay-benchmark] evidence: ${evidencePath}`);
    console.log(`[relay-benchmark] deterministic scripted summary: ${JSON.stringify(summary)}`);
    for (const result of results) {
      console.log(
        `[relay-benchmark] seed=${result.seed} solo=${result.solo.bestScore} relay=${result.relay.bestScore} legs=${result.relay.legsUsed} spent=${result.relay.spentCents} status=${result.relay.status}`,
      );
    }

    // Honest deterministic expectations for the scripted self-test.
    assert.equal(results.length, SEEDS.length);
    assert.equal(relayWins, 6, "relay should beat locked-in solo on every seed of this scripted landscape");
    assert.equal(soloWins, 0);
    assert.equal(ties, 0);
    assert.ok(medianRelayBest < medianSoloBest, "relay median best score beats solo median best score");
    assert.ok(relayTargetHits >= 1, "at least one relay seed reaches the numeric target");
    assert.equal(summary.soloTargetHits, 0, "locked-in solo never reaches the target");
    assert.ok(medianRelayLegsUsed <= MAX_LEGS);
    // Every relay leg was promoted or rejected with a real score, never evaluator_error.
    for (const result of results) {
      assert.ok(result.relay.trajectory.every((leg) => leg.verdict === "promoted" || leg.verdict === "not_improved"));
      assert.ok(result.relay.trajectory.every((leg) => typeof leg.resultScore === "number"));
      assert.ok(result.relay.bestScore <= result.solo.bestScore);
    }
  });
});
