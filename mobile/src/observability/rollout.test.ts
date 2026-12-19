import test from "node:test";
import assert from "node:assert/strict";
import {
  PLAY_ROLLOUT_STAGES,
  RolloutController,
  evaluateRollout,
} from "./rollout.ts";
import type { SessionRecord } from "./reliability.ts";
import type { PushDeliveryRecord } from "./push-slo.ts";

function sessions(
  total: number,
  crashed = 0,
  anr = 0,
): SessionRecord[] {
  return Array.from({ length: total }, (_, i) => ({
    id: `s${i}`,
    crashed: i < crashed,
    anr: i >= crashed && i < crashed + anr,
  }));
}

function pushes(count: number, latencyMs: number): PushDeliveryRecord[] {
  return Array.from({ length: count }, (_, i) => ({
    pushId: `p${i}`,
    deliveredAt: 0,
    ackedAt: latencyMs,
  }));
}

test("rejects invalid stage ladders", () => {
  const base = { sessions: sessions(200), at: 0 };
  assert.throws(() => evaluateRollout({ stageIndex: 0, stageStartedAt: 0, health: base, options: { stages: [] } }));
  assert.throws(() =>
    evaluateRollout({
      stageIndex: 0,
      stageStartedAt: 0,
      health: base,
      options: {
        stages: [
          { id: "a", percent: 50 },
          { id: "b", percent: 5 },
        ],
      },
    }),
  );
  assert.throws(() =>
    evaluateRollout({
      stageIndex: 0,
      stageStartedAt: 0,
      health: base,
      options: { stages: [{ id: "a", percent: 101 }] },
    }),
  );
});

test("advances through every percentage stage with healthy evidence", () => {
  let now = 0;
  const controller = new RolloutController({ now: () => now });
  assert.equal(controller.stage.id, "internal");

  const expected = PLAY_ROLLOUT_STAGES.map((stage) => stage.id).slice(1);
  for (const id of expected) {
    now += 1_000;
    const result = controller.evaluate({ sessions: sessions(200), at: now });
    assert.equal(result.decision, "advance", JSON.stringify(result.reasons));
    assert.equal(result.nextStage?.id, id);
  }
  assert.equal(controller.stage.id, "production-100");
});

test("holds when there is not enough evidence", () => {
  const controller = new RolloutController();
  const result = controller.evaluate({ sessions: sessions(10), at: 0 });
  assert.equal(result.decision, "hold");
  assert.ok(result.reasons.includes("insufficient session evidence"));
});

test("halts on a crash-free breach and stays halted", () => {
  const controller = new RolloutController();
  const bad = controller.evaluate({ sessions: sessions(400, 4), at: 0 });
  assert.equal(bad.decision, "halt");
  assert.ok(bad.reasons.includes("crash-free gate breached"));
  assert.equal(controller.isHalted, true);

  // A later healthy sample cannot silently resume a bad build.
  const later = controller.evaluate({ sessions: sessions(400, 0), at: 1 });
  assert.equal(later.decision, "halt");
  assert.ok(later.reasons[0].includes("halted"));

  controller.reset(0);
  assert.equal(controller.isHalted, false);
  assert.equal(
    controller.evaluate({ sessions: sessions(400), at: 2 }).decision,
    "advance",
  );
});

test("halts on an ANR breach", () => {
  const result = evaluateRollout({
    stageIndex: 0,
    stageStartedAt: 0,
    health: { sessions: sessions(200, 0, 2), at: 0 },
  });
  assert.equal(result.decision, "halt");
  assert.ok(result.reasons.includes("ANR gate breached"));
});

test("a push SLO breach holds instead of halting", () => {
  const slow = [...pushes(20, 1_000), ...pushes(2, 30_000)];
  const result = evaluateRollout({
    stageIndex: 0,
    stageStartedAt: 0,
    health: { sessions: sessions(200), push: slow, at: 0 },
  });
  assert.equal(result.decision, "hold");
  assert.ok(result.reasons.some((reason) => reason.includes("push SLO")));
});

test("push SLO is only enforced when push evidence is supplied", () => {
  const result = evaluateRollout({
    stageIndex: 0,
    stageStartedAt: 0,
    health: { sessions: sessions(200), at: 0 },
  });
  assert.equal(result.decision, "advance");
  assert.equal(result.signals.push, null);
});

test("respects the observation window", () => {
  const held = evaluateRollout({
    stageIndex: 0,
    stageStartedAt: 10_000,
    health: { sessions: sessions(200), at: 10_500 },
    options: { minStageDurationMs: 1_000 },
  });
  assert.equal(held.decision, "hold");
  assert.ok(
    held.reasons.includes("stage observation window not elapsed"),
  );

  const ready = evaluateRollout({
    stageIndex: 0,
    stageStartedAt: 10_000,
    health: { sessions: sessions(200), at: 11_000 },
    options: { minStageDurationMs: 1_000 },
  });
  assert.equal(ready.decision, "advance");
});

test("holds at full rollout", () => {
  const controller = new RolloutController({
    initialStageIndex: PLAY_ROLLOUT_STAGES.length - 1,
  });
  const result = controller.evaluate({ sessions: sessions(200), at: 0 });
  assert.equal(result.decision, "hold");
  assert.deepEqual(result.reasons, ["full rollout reached"]);
  assert.equal(result.stage.percent, 100);
});

test("bounds the evaluation history", () => {
  const controller = new RolloutController({ maxHistory: 3 });
  for (let i = 0; i < 6; i += 1) {
    controller.evaluate({ sessions: sessions(200), at: i });
  }
  assert.equal(controller.history().length, 3);
});
