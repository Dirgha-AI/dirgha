// Desktop memory budget ratchet logic tests.
// Run: node --test desktop/scripts/memory-budget.check.mjs
// No desktop process tree is needed: every measurement here is synthetic.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  BudgetError,
  THRESHOLDS,
  UsageError,
  buildCheckReport,
  evaluateBudget,
  formatCheckReport,
  loadBudget,
  statusForDelta,
  validateBudget,
} from "./check-memory-budget.mjs";

const idle = (measuredMb, processCount = 4) => ({ measuredMb, processCount });

describe("statusForDelta (warn >5%, fail >10%)", () => {
  it("uses the bundle-budget bands", () => {
    assert.deepEqual(THRESHOLDS, { warnPct: 5, failPct: 10 });
    assert.equal(statusForDelta(0), "pass");
    assert.equal(statusForDelta(-12.5), "pass");
    assert.equal(statusForDelta(5), "pass");
    assert.equal(statusForDelta(5.01), "warn");
    assert.equal(statusForDelta(10), "warn");
    assert.equal(statusForDelta(10.01), "fail");
  });

  it("skips a non-numeric delta", () => {
    assert.equal(statusForDelta(null), "skip");
    assert.equal(statusForDelta(Number.NaN), "skip");
  });
});

describe("evaluateBudget against the recorded baseline", () => {
  const budget = loadBudget();

  it("passes a measurement at or below the current ceiling", () => {
    const result = evaluateBudget(idle(450), "idle", budget);
    assert.equal(result.status, "pass");
    assert.equal(result.exitCode, 0);
    assert.equal(result.delta_mb, -21);
  });

  it("warns inside the 5-10% band without failing", () => {
    const result = evaluateBudget(idle(500), "idle", budget);
    assert.equal(result.status, "warn");
    assert.equal(result.exitCode, 0);
  });

  it("fails a planted regression above ceiling +10%", () => {
    const result = evaluateBudget(idle(520), "idle", budget);
    assert.equal(result.status, "fail");
    assert.equal(result.exitCode, 1);
    assert.ok(result.delta_pct > 10);
  });

  it("checks the active ceiling for an active session", () => {
    // 550 MB is a regression when idle, but within the active baseline.
    assert.equal(evaluateBudget(idle(550), "idle", budget).status, "fail");
    assert.equal(evaluateBudget(idle(550), "active", budget).status, "pass");
    assert.equal(evaluateBudget(idle(640), "active", budget).status, "fail");
  });

  it("reports the target separately and never claims it from a ratchet pass", () => {
    const atCeiling = evaluateBudget(idle(471), "idle", budget);
    assert.equal(atCeiling.status, "pass");
    assert.equal(atCeiling.target_mb, 250);
    assert.equal(atCeiling.target_met, false);
    assert.equal(atCeiling.target_gap_mb, 221);

    const underTarget = evaluateBudget(idle(200), "idle", budget);
    assert.equal(underTarget.target_met, true);
  });

  it("renders NOT MET in the human report when above target", () => {
    const evaluation = evaluateBudget(idle(471), "idle", budget);
    const report = buildCheckReport(evaluation, idle(471), { budgetLabel: "memory-budget.json" });
    assert.match(formatCheckReport(report), /Target: <=250 MB -> NOT MET/);
    assert.match(formatCheckReport(report), /Ceiling: 471 MB/);
  });
});

describe("evaluateBudget without a measurement", () => {
  const budget = loadBudget();

  it("SKIPs with exit 0 by default", () => {
    for (const measurement of [null, { measuredMb: null, processCount: 0, reason: "nothing running" }]) {
      const result = evaluateBudget(measurement, "idle", budget);
      assert.equal(result.status, "skip");
      assert.equal(result.exitCode, 0);
      assert.equal(result.measured_mb, null);
    }
  });

  it("SKIPs with exit 2 when --require-measurement is set", () => {
    const result = evaluateBudget(null, "idle", budget, { requireMeasurement: true });
    assert.equal(result.status, "skip");
    assert.equal(result.exitCode, 2);
  });

  it("keeps the reason and does not claim the target either way", () => {
    const result = evaluateBudget({ measuredMb: null, processCount: 0, reason: "no matching processes" }, "idle", budget);
    assert.equal(result.reason, "no matching processes");
    assert.equal(result.target_met, null);
  });
});

describe("budget file", () => {
  it("records the current measured cost as the ceiling and the targets as unmet", () => {
    const budget = loadBudget();
    assert.deepEqual(
      {
        idleCeiling: budget.states.idle.ceiling_mb,
        idleTarget: budget.states.idle.target_mb,
        idleTargetMet: budget.states.idle.target_met,
        activeCeiling: budget.states.active.ceiling_mb,
        activeTarget: budget.states.active.target_mb,
        activeTargetMet: budget.states.active.target_met,
      },
      {
        idleCeiling: 471,
        idleTarget: 250,
        idleTargetMet: false,
        activeCeiling: 576,
        activeTarget: 350,
        activeTargetMet: false,
      },
    );
  });

  it("rejects malformed budgets", () => {
    const good = {
      schema: "dirgha.desktop.memory-budget/v1",
      states: {
        idle: { ceiling_mb: 471, target_mb: 250, target_met: false },
        active: { ceiling_mb: 576, target_mb: 350, target_met: false },
      },
    };
    assert.equal(validateBudget(good), good);
    assert.throws(() => validateBudget({}), BudgetError);
    assert.throws(() => validateBudget({ ...good, schema: "nope" }), BudgetError);
    assert.throws(() => validateBudget({ ...good, states: { idle: good.states.idle } }), BudgetError);
    assert.throws(
      () => validateBudget({ ...good, states: { ...good.states, idle: { ...good.states.idle, ceiling_mb: "471" } } }),
      BudgetError,
    );
    assert.throws(
      () => validateBudget({ ...good, states: { ...good.states, idle: { ...good.states.idle, target_met: true } } }),
      BudgetError,
    );
    assert.throws(
      () => validateBudget({ ...good, states: { ...good.states, idle: { ...good.states.idle, target_mb: 500 } } }),
      BudgetError,
    );
  });

  it("rejects an unknown state", () => {
    assert.throws(() => evaluateBudget(idle(450), "sleeping", loadBudget()), UsageError);
  });
});
