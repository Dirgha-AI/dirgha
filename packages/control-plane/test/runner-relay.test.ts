/**
 * Relay leg execution through the real control plane, real DurableRunner and
 * MockExecutor: clean per-leg workspace seeded only with the best artifact,
 * artifact-only brief (no memory/chat/evaluator), host-side evaluation,
 * auto-queued next leg, memory write-back skipped on relay legs, workspace
 * cleanup on success/failure, and non-relay memory write-back unchanged.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { api, startTestServer } from "./support.ts";
import { createWorkspace, mintTokenOrFail, registerUser } from "./auth-helpers.ts";
import { DurableRunner, HttpRunnerApi } from "../src/runner/worker.ts";
import { MockExecutor } from "../src/runner/executors.ts";
import {
  buildCommandBrief,
  buildRelayHttpMessages,
  extractRelayHttpArtifact,
  type RelayBriefLeg,
} from "../src/avatars/relay-brief.ts";
import { runEvaluator } from "../src/avatars/relay-evaluator.ts";
import { redactArtifactContent } from "../src/avatars/relay-store.ts";
import { sha256Hex } from "../src/lib/crypto.ts";

const EVAL_NUMBER = resolve(import.meta.dirname, "../../..", "bench/relay-swarm/eval-number.mjs");

interface RelayLegDto {
  id: string;
  legNumber: number;
  runId: string;
  baseArtifact: string | null;
  baseScore: number | null;
  targetScore: number | null;
  baseSha256: string | null;
  verdict: string | null;
  status: string;
}

interface RelayDetail {
  relay: {
    id: string;
    bestScore: number | null;
    bestArtifact: string | null;
    status: string;
    legsUsed: number;
    spentCents: number;
  };
  legs: RelayLegDto[];
  events: Array<{ kind: string }>;
}

describe("DurableRunner relay legs end to end", () => {
  it("runs a relay avatar through clean workspaces, host evaluation, auto-advance and no memory write-back", async (t) => {
    const server = await startTestServer();
    t.after(() => server.close());
    const owner = await registerUser(server, "owner-runner-relay@example.com");
    const workspace = await createWorkspace(server, owner, "Runner Relay WS");
    const wid = workspace.id;
    const base = server.baseUrl;
    const runnerToken = (await mintTokenOrFail(server, owner, wid, "relay-runner-token", "approver")).token;

    // Avatar with a long-lived memory row and a team chat message that must
    // never leak into a relay leg brief.
    const avatarRes = await api<{ avatar: { id: string } }>(base, "POST", `/api/v1/workspaces/${wid}/avatars`, {
      cookie: owner.cookie,
      csrf: owner.csrfToken,
      body: {
        name: "Relay Optimizer",
        role: "Hill climber",
        instructions: "Improve the artifact and replace it in place.",
        model: "test/relay-optimizer",
      },
    });
    assert.equal(avatarRes.status, 201);
    const avatarId = avatarRes.body.avatar.id;

    const memoryRes = await api(base, "POST", `/api/v1/workspaces/${wid}/avatars/${avatarId}/memories`, {
      cookie: owner.cookie,
      csrf: owner.csrfToken,
      body: { content: "SECRET-MEMORY: old tuning script grid_search is always best", category: "fact" },
    });
    assert.equal(memoryRes.status, 201, JSON.stringify(memoryRes.body));

    const teamRes = await api<{ team: { id: string } }>(base, "POST", `/api/v1/workspaces/${wid}/avatar-teams`, {
      cookie: owner.cookie,
      csrf: owner.csrfToken,
      body: { name: "Relay Crew", leadAvatarId: avatarId },
    });
    assert.equal(teamRes.status, 201, JSON.stringify(teamRes.body));
    const chatRes = await api(base, "POST", `/api/v1/workspaces/${wid}/avatar-teams/${teamRes.body.team.id}/messages`, {
      cookie: owner.cookie,
      csrf: owner.csrfToken,
      body: { content: "SECRET-CHAT: keep tuning grid_search, do not reset context" },
    });
    assert.equal(chatRes.status, 201, JSON.stringify(chatRes.body));

    // Relay with a deterministic host evaluator.
    const relayRes = await api<{ relay: { id: string }; leg: { id: string; runId: string } }>(
      base,
      "POST",
      `/api/v1/workspaces/${wid}/avatar-relays`,
      {
        cookie: owner.cookie,
        csrf: owner.csrfToken,
        body: {
          name: "Baseline relay",
          goalPrompt: "Make the numeric artifact as small as possible.",
          evaluatorCmd: process.execPath,
          evaluatorArgs: [EVAL_NUMBER, "artifact.txt"],
          artifactPath: "artifact.txt",
          seedArtifact: "100",
          targetScore: 88,
          budgetCents: 100,
          legBudgetCents: 10,
          maxLegs: 3,
          avatarId,
        },
      },
    );
    assert.equal(relayRes.status, 201, JSON.stringify(relayRes.body));
    const relayId = relayRes.body.relay.id;

    const relayRoot = mkdtempSync(join(tmpdir(), "dirgha-runner-relay-"));
    t.after(() => rmSync(relayRoot, { recursive: true, force: true }));

    const seenRelays: Array<{
      legNumber: number;
      baseArtifact: string | null;
      baseScore: number | null;
      targetScore: number | null;
      goalPrompt: string;
      direction: string;
      workspaceDir: string;
      instructions: string | null | undefined;
    }> = [];
    const workspacesSeen: string[] = [];
    const outputs = [
      { status: "succeeded" as const, output: "stdout should not win", artifact: { content: "95", filename: "artifact.txt" } },
      { status: "succeeded" as const, output: "85" },
    ];
    let call = 0;
    const executor = new MockExecutor(async (input) => {
      assert.ok(input.relay, `relay context present on call ${call + 1}`);
      assert.ok(input.workspaceDir, "runner created a leg workspace");
      const workDir = input.workspaceDir as string;
      workspacesSeen.push(workDir);
      assert.equal(existsSync(workDir), true, "workspace exists while the executor runs");
      assert.deepEqual(readdirSync(workDir), ["artifact.txt"], "only the best artifact is seeded");
      const fileContent = readFileSync(join(workDir, "artifact.txt"), "utf8");
      assert.equal(fileContent, input.relay.baseArtifact?.content);
      assert.equal(input.relay.baseArtifact?.sha256, sha256Hex(fileContent));
      assert.equal(input.relay.artifactPath, "artifact.txt");
      assert.equal(input.relay.goalPrompt, "Make the numeric artifact as small as possible.");
      assert.equal(input.relay.direction, "minimize");
      assert.equal(input.relay.targetScore, 88);
      assert.equal(input.avatar?.id, avatarId);
      assert.equal(input.avatar?.instructions, "Improve the artifact and replace it in place.");
      assert.equal(input.avatar?.model, "test/relay-optimizer");
      assert.equal("evaluatorCmd" in (input.relay as unknown as Record<string, unknown>), false);
      assert.equal("evaluatorArgs" in (input.relay as unknown as Record<string, unknown>), false);
      const briefJson = JSON.stringify(input.relay);
      assert.equal(briefJson.includes("SECRET-MEMORY"), false, "avatar memory never reaches the leg");
      assert.equal(briefJson.includes("SECRET-CHAT"), false, "team chat never reaches the leg");
      assert.equal(briefJson.includes(EVAL_NUMBER), false, "evaluator command never reaches the leg");
      seenRelays.push({
        legNumber: input.relay.legNumber,
        baseArtifact: input.relay.baseArtifact?.content ?? null,
        baseScore: input.relay.baseScore,
        targetScore: input.relay.targetScore,
        goalPrompt: input.relay.goalPrompt,
        direction: input.relay.direction,
        workspaceDir: workDir,
        instructions: input.relay.instructions ?? input.avatar?.instructions,
      });
      const result = outputs[call];
      call += 1;
      assert.ok(result);
      return result;
    });

    const runnerApi = new HttpRunnerApi({ baseUrl: base, workspaceId: wid, token: runnerToken });
    const runner = new DurableRunner(runnerApi, executor, {
      baseUrl: base,
      workspaceId: wid,
      owner: "runner-relay-e2e",
      leaseMs: 30_000,
      heartbeatIntervalMs: 100,
      pollIntervalMs: 5,
      relayWorkspaceRoot: relayRoot,
    });

    // ── Leg 1: 95 beats 100 -> promoted, next leg auto-queued from 95 ──────
    const outcome1 = await runner.runOnce();
    assert.equal(outcome1.outcome, "succeeded", JSON.stringify(outcome1));
    assert.equal(seenRelays.length, 1);
    assert.equal(seenRelays[0]?.legNumber, 1);
    assert.equal(seenRelays[0]?.baseArtifact, "100");
    assert.equal(seenRelays[0]?.baseScore, 100);
    assert.equal(seenRelays[0]?.targetScore, 88);
    assert.equal(existsSync(workspacesSeen[0] as string), false, "leg workspace removed after success");

    const afterLeg1 = await api<RelayDetail>(base, "GET", `/api/v1/workspaces/${wid}/avatar-relays/${relayId}`, {
      cookie: owner.cookie,
    });
    assert.equal(afterLeg1.status, 200);
    assert.equal(afterLeg1.body.relay.bestScore, 95);
    assert.equal(afterLeg1.body.relay.bestArtifact, "95");
    assert.equal(afterLeg1.body.relay.status, "active");
    assert.equal(afterLeg1.body.relay.legsUsed, 2);
    assert.equal(afterLeg1.body.legs[0]?.verdict, "promoted");
    assert.equal(afterLeg1.body.legs[1]?.baseArtifact, "95");
    assert.equal(afterLeg1.body.legs[1]?.targetScore, 88);
    assert.equal(afterLeg1.body.legs[1]?.runId !== afterLeg1.body.legs[0]?.runId, true);

    const run1Events = await api<{ events: Array<{ kind: string; data: Record<string, unknown> }> }>(
      base,
      "GET",
      `/api/v1/workspaces/${wid}/automation-runs/${relayRes.body.leg.runId}/events`,
      { cookie: owner.cookie },
    );
    assert.equal(run1Events.status, 200);
    assert.equal(run1Events.body.events[0]?.kind, "claimed");
    assert.equal(run1Events.body.events.some((event) => event.kind === "checkpoint" && event.data.state && (event.data.state as Record<string, unknown>).phase === "relay_leg"), true);
    assert.equal(run1Events.body.events[run1Events.body.events.length - 1]?.kind, "succeeded");

    // Avatar memory unchanged: relay leg does not write generic automation memory.
    const memoriesAfter1 = await api<{ memories: Array<{ content: string }>; count: number }>(
      base,
      "GET",
      `/api/v1/workspaces/${wid}/avatars/${avatarId}/memories`,
      { cookie: owner.cookie },
    );
    assert.equal(memoriesAfter1.status, 200);
    assert.equal(memoriesAfter1.body.count, 1);
    assert.match(memoriesAfter1.body.memories[0]?.content ?? "", /SECRET-MEMORY/);

    // ── Leg 2: output fallback "85" crosses target 88 -> target_hit ────────
    const outcome2 = await runner.runOnce();
    assert.equal(outcome2.outcome, "succeeded", JSON.stringify(outcome2));
    assert.equal(seenRelays.length, 2);
    assert.equal(seenRelays[1]?.legNumber, 2);
    assert.equal(seenRelays[1]?.baseArtifact, "95", "next leg inherits the promoted artifact, not the seed");
    assert.equal(seenRelays[1]?.baseScore, 95);
    assert.equal(seenRelays[1]?.targetScore, 88);
    assert.equal(existsSync(workspacesSeen[1] as string), false, "leg workspace removed after success");
    assert.notEqual(workspacesSeen[0], workspacesSeen[1], "each leg gets a brand new workspace directory");

    const afterLeg2 = await api<RelayDetail>(base, "GET", `/api/v1/workspaces/${wid}/avatar-relays/${relayId}`, {
      cookie: owner.cookie,
    });
    assert.equal(afterLeg2.status, 200);
    assert.equal(afterLeg2.body.relay.status, "target_hit");
    assert.equal(afterLeg2.body.relay.bestScore, 85);
    assert.equal(afterLeg2.body.relay.bestArtifact, "85");
    assert.equal(afterLeg2.body.relay.legsUsed, 2);
    assert.equal(afterLeg2.body.relay.spentCents, 20);
    assert.deepEqual(afterLeg2.body.legs.map((leg) => leg.verdict), ["promoted", "promoted"]);
    assert.equal(afterLeg2.body.events.some((event) => event.kind === "relay_loop_completed"), true);

    // No third leg exists; an extra poll is idle.
    const idle = await runner.runOnce();
    assert.deepEqual(idle, { outcome: "idle" });

    const memoriesAfter2 = await api<{ memories: Array<{ content: string }>; count: number }>(
      base,
      "GET",
      `/api/v1/workspaces/${wid}/avatars/${avatarId}/memories`,
      { cookie: owner.cookie },
    );
    assert.equal(memoriesAfter2.body.count, 1, "no memory row written by any relay leg");
    const chatCount = server.repo.db
      .prepare("SELECT COUNT(*) AS total FROM avatar_team_messages WHERE team_id = ?")
      .get(teamRes.body.team.id) as { total: number };
    assert.equal(chatCount.total, 1, "relay legs add no team chat rows");

    const av = await api<{ avatar: { status: string } }>(base, "GET", `/api/v1/workspaces/${wid}/avatars/${avatarId}`, {
      cookie: owner.cookie,
    });
    assert.equal(av.body.avatar.status, "idle");

    // ── Non-relay regression: normal automation still writes memory ────────
    const plainAuto = await api<{ automation: { id: string } }>(
      base,
      "POST",
      `/api/v1/workspaces/${wid}/automations`,
      {
        cookie: owner.cookie,
        csrf: owner.csrfToken,
        body: {
          name: "Plain routine",
          prompt: "Summarize the release gates",
          triggerType: "webhook",
          avatarId,
        },
      },
    );
    assert.equal(plainAuto.status, 201);
    const plainRun = await api(base, "POST", `/api/v1/workspaces/${wid}/automations/${plainAuto.body.automation.id}/run`, {
      cookie: owner.cookie,
      csrf: owner.csrfToken,
    });
    assert.equal(plainRun.status, 202);
    const plainExecutor = new MockExecutor(async (input) => {
      assert.equal(input.relay ?? null, null);
      return { status: "succeeded", output: "plain release gates green" };
    });
    const plainRunner = new DurableRunner(runnerApi, plainExecutor, {
      baseUrl: base,
      workspaceId: wid,
      owner: "runner-relay-e2e",
      leaseMs: 30_000,
      heartbeatIntervalMs: 100,
      pollIntervalMs: 5,
      autoRegister: false,
    });
    const plainOutcome = await plainRunner.runOnce();
    assert.equal(plainOutcome.outcome, "succeeded");
    const memoriesAfterPlain = await api<{ memories: Array<{ content: string }>; count: number }>(
      base,
      "GET",
      `/api/v1/workspaces/${wid}/avatars/${avatarId}/memories`,
      { cookie: owner.cookie },
    );
    assert.equal(memoriesAfterPlain.body.count, 2, "non-relay run still writes one memory row");
    assert.equal(
      memoriesAfterPlain.body.memories.some((memory) => memory.content.includes('Automation "Plain routine": plain release gates green')),
      true,
    );
  });

  it("cleans the leg workspace after a failed relay leg and leaves the leg retryable", async (t) => {
    const server = await startTestServer();
    t.after(() => server.close());
    const owner = await registerUser(server, "owner-runner-fail@example.com");
    const workspace = await createWorkspace(server, owner, "Runner Relay Fail");
    const wid = workspace.id;
    const base = server.baseUrl;
    const runnerToken = (await mintTokenOrFail(server, owner, wid, "relay-runner-token", "approver")).token;

    const relayRes = await api<{ relay: { id: string }; leg: { id: string } }>(
      base,
      "POST",
      `/api/v1/workspaces/${wid}/avatar-relays`,
      {
        cookie: owner.cookie,
        csrf: owner.csrfToken,
        body: {
          name: "Failure cleanup relay",
          goalPrompt: "Improve the numeric artifact.",
          evaluatorCmd: process.execPath,
          evaluatorArgs: [EVAL_NUMBER, "artifact.txt"],
          seedArtifact: "100",
          maxLegs: 2,
          budgetCents: 0,
        },
      },
    );
    assert.equal(relayRes.status, 201, JSON.stringify(relayRes.body));

    const relayRoot = mkdtempSync(join(tmpdir(), "dirgha-runner-relay-fail-"));
    t.after(() => rmSync(relayRoot, { recursive: true, force: true }));
    let workspaceSeen: string | null = null;
    const executor = new MockExecutor(async (input) => {
      workspaceSeen = input.workspaceDir ?? null;
      return { status: "failed", error: "agent crashed", errorClass: "executor", retryable: true };
    });
    const runner = new DurableRunner(
      new HttpRunnerApi({ baseUrl: base, workspaceId: wid, token: runnerToken }),
      executor,
      {
        baseUrl: base,
        workspaceId: wid,
        owner: "runner-relay-fail",
        leaseMs: 30_000,
        heartbeatIntervalMs: 100,
        pollIntervalMs: 5,
        autoRegister: false,
        relayWorkspaceRoot: relayRoot,
      },
    );
    const outcome = await runner.runOnce();
    assert.equal(outcome.outcome, "retried");
    assert.ok(workspaceSeen, "workspace was created before the failure");
    assert.equal(existsSync(workspaceSeen as string), false, "leg workspace removed in finally after failure");
    const detail = await api<RelayDetail>(base, "GET", `/api/v1/workspaces/${wid}/avatar-relays/${relayRes.body.relay.id}`, {
      cookie: owner.cookie,
    });
    assert.equal(detail.status, 200);
    assert.equal(detail.body.legs.length, 1, "failed attempt does not create a new leg");
    assert.equal(detail.body.legs[0]?.status, "queued");
    assert.equal(detail.body.relay.status, "active");
    const runRow = server.repo.db
      .prepare("SELECT status, attempt FROM automation_runs WHERE id = ?")
      .get(detail.body.legs[0]?.runId) as { status: string; attempt: number };
    assert.equal(runRow.status, "queued", "same run is requeued for retry of the same leg");
    assert.equal(runRow.attempt, 1);
  });
});

describe("relay brief and evaluator units", () => {
  const leg: RelayBriefLeg = {
    goalPrompt: "Minimize the JSON score.",
    direction: "minimize",
    targetScore: 5,
    baseScore: 20,
    baseArtifact: { filename: "artifact.json", content: "{\"x\":10}", sha256: "sha_10" },
    artifactPath: "artifact.json",
  };

  it("builds command and HTTP briefs with only goal, direction, target, best artifact and instructions", () => {
    const commandBrief = buildCommandBrief(leg, "Avatar instruction snapshot");
    assert.match(commandBrief, /Goal:\nMinimize the JSON score\./);
    assert.match(commandBrief, /Objective direction: minimize \(lower is better\)/);
    assert.match(commandBrief, /Current best score: 20\./);
    assert.match(commandBrief, /Target score: 5\./);
    assert.match(commandBrief, /----- BEGIN ARTIFACT -----\n\{"x":10\}\n----- END ARTIFACT -----/);
    assert.match(commandBrief, /Avatar instructions:\nAvatar instruction snapshot/);
    assert.match(commandBrief, /Replace `artifact\.json` with the complete improved artifact/);

    const http = buildRelayHttpMessages(leg, "Avatar instruction snapshot");
    assert.match(http.system, /You are improving a candidate artifact against a numeric score\./);
    assert.match(http.system, /Target score: 5\./);
    assert.match(http.system, /Avatar instruction snapshot/);
    assert.match(http.user, /Goal:\nMinimize the JSON score\./);
    assert.match(http.user, /\{"x":10\}/);
    assert.match(http.user, /<<<ARTIFACT>>>/);

    const maximize = buildCommandBrief({ ...leg, direction: "maximize", targetScore: null });
    assert.match(maximize, /Objective direction: maximize \(higher is better\)/);
    assert.match(maximize, /Target score: none\./);
  });

  it("extracts fenced HTTP artifacts and otherwise returns the trimmed response", () => {
    assert.equal(
      extractRelayHttpArtifact("noise\n<<<ARTIFACT>>>\n{\"x\":1}\n<<<END_ARTIFACT>>>\nnoise"),
      '{"x":1}',
    );
    assert.equal(extractRelayHttpArtifact("  plain artifact  "), "plain artifact");
    assert.equal(extractRelayHttpArtifact("<<<ARTIFACT>>>\nabc"), "<<<ARTIFACT>>>\nabc");
  });

  it("redacts obvious credential shapes before artifacts are evaluated or stored", () => {
    const fakeKey = "sk-" + "a".repeat(32);
    const fakeRunnerToken = "drg_" + "b".repeat(24);
    const redacted = redactArtifactContent(`{"token":"${fakeKey}","runner":"${fakeRunnerToken}","x":1}`);
    assert.equal(redacted.includes(fakeKey), false);
    assert.equal(redacted.includes(fakeRunnerToken), false);
    assert.equal(redacted.includes('"x":1'), true);
    assert.equal(redactArtifactContent('{"x":42,"idea":"hybrid"}'), '{"x":42,"idea":"hybrid"}');
  });

  it("runs the host evaluator without shell in a throwaway directory and cleans it up", async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "dirgha-eval-test-"));
    try {
      const ok = await runEvaluator(
        { command: process.execPath, args: [EVAL_NUMBER, "artifact.txt"], artifactPath: "artifact.txt" },
        { candidate: "42.5", tmpRoot },
      );
      assert.equal(ok.ok, true);
      assert.equal(ok.score, 42.5);
      assert.ok(ok.durationMs >= 0);

      const rejected = await runEvaluator(
        { command: process.execPath, args: [EVAL_NUMBER, "artifact.txt"], artifactPath: "artifact.txt" },
        { candidate: "nope", tmpRoot },
      );
      assert.equal(rejected.ok, false);
      assert.equal(rejected.error, "not_a_number");

      const nonzero = await runEvaluator(
        { command: process.execPath, args: ["-e", "process.exit(3)"], artifactPath: "artifact.txt" },
        { candidate: "1", tmpRoot },
      );
      assert.equal(nonzero.ok, false);
      assert.equal(nonzero.error, "evaluator_exit_3");

      const invalidJson = await runEvaluator(
        { command: process.execPath, args: ["-e", "console.log('not json')"], artifactPath: "artifact.txt" },
        { candidate: "1", tmpRoot },
      );
      assert.equal(invalidJson.ok, false);
      assert.equal(invalidJson.error, "evaluator_invalid_json");

      const badPath = await runEvaluator(
        { command: process.execPath, args: ["-e", "console.log('{}')"], artifactPath: "../escape.txt" },
        { candidate: "1", tmpRoot },
      );
      assert.equal(badPath.ok, false);
      assert.equal(badPath.error, "invalid_artifact_path");

      const timedOut = await runEvaluator(
        { command: process.execPath, args: ["-e", "setTimeout(() => {}, 5000)"], timeoutMs: 80 },
        { candidate: "1", tmpRoot },
      );
      assert.equal(timedOut.ok, false);
      assert.equal(timedOut.error, "evaluator_timeout");

      // The evaluator subprocess never sees runner/agent secrets from parent env.
      const envProbe = await runEvaluator(
        {
          command: process.execPath,
          args: [
            "-e",
            "console.log(JSON.stringify({ok:true,score:process.env.OPENCODE_SESSION===undefined&&process.env.DIRGHA_RUNNER_TOKEN===undefined?1:0}))",
          ],
        },
        { candidate: "1", tmpRoot },
      );
      assert.equal(envProbe.ok, true);
      assert.equal(envProbe.score, 1);

      // Throwaway evaluation directories are removed after each call.
      assert.deepEqual(readdirSync(tmpRoot), []);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
