/**
 * Tests for scripts/slo-burn-simulate.mjs — the 30-day synthetic SLO burn
 * plan run through the real alert evaluator.
 *
 * See docs/operations/SLO-BURN-PLAN.md.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DEFAULT_PLAN, PLAN_SCHEMA, REPORT_SCHEMA, main, simulate } from "../slo-burn-simulate.mjs";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-burn-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the default 30-day plan is green and detects every planned incident", () => {
  const report = simulate();
  assert.equal(report.schema, REPORT_SCHEMA);
  assert.equal(report.days, 30);
  assert.equal(report.totals.samples, 43200);
  assert.equal(report.green, true);
  assert.deepEqual(report.missed, []);
  assert.deepEqual(report.unexpectedPages, []);
  assert.ok(report.totals.availability >= report.totals.availabilityTarget);
  assert.ok(report.totals.budgetRemainingPct > 0);
  assert.equal(report.totals.latencyMet, true);
  assert.equal(report.daily.length, 30);
  for (const incident of report.incidents) {
    for (const expected of incident.expectedAlerts) {
      const fired = report.alerts.some(
        (alert) =>
          alert.alertId === expected &&
          alert.incidentId === incident.id &&
          alert.expected === true,
      );
      assert.ok(fired, `expected ${expected} to fire for ${incident.id}`);
    }
  }
  const blip = report.alerts.filter((alert) => alert.incidentId === "day-26-blip");
  assert.ok(blip.length >= 1);
  assert.ok(blip.every((alert) => alert.severity === "warn"));
});

test("the simulation is deterministic for a fixed seed", () => {
  const first = simulate(DEFAULT_PLAN, { seed: 20261227 });
  const second = simulate(DEFAULT_PLAN, { seed: 20261227 });
  assert.deepEqual(first.totals, second.totals);
  assert.deepEqual(first.alerts, second.alerts);
  assert.deepEqual(first.daily, second.daily);
});

test("a plan whose expected alert cannot fire is not green", () => {
  const plan = {
    ...DEFAULT_PLAN,
    incidents: [
      {
        id: "day-05-outage",
        day: 5,
        startMinuteOfDay: 600,
        durationMinutes: 8,
        kind: "outage",
        errorRate: 1,
        expectedAlerts: ["budget-exhausted"],
      },
    ],
  };
  const report = simulate(plan);
  assert.equal(report.green, false);
  assert.deepEqual(report.missed, [{ incidentId: "day-05-outage", expectedAlert: "budget-exhausted" }]);
});

test("an outage that exhausts the 30-day budget is not green", () => {
  const plan = {
    ...DEFAULT_PLAN,
    incidents: [
      {
        id: "day-28-long-outage",
        day: 28,
        startMinuteOfDay: 0,
        durationMinutes: 120,
        kind: "outage",
        errorRate: 1,
        expectedAlerts: ["fast-burn", "probe-down", "budget-exhausted"],
      },
    ],
  };
  const report = simulate(plan);
  assert.equal(report.green, false);
  assert.equal(report.totals.budgetRemainingPct, 0);
  assert.ok(report.alerts.some((alert) => alert.alertId === "budget-exhausted"));
});

test("CLI writes the report and returns 0 green, 1 not green, 2 bad input", (t) => {
  const dir = tempDir(t);
  const out = join(dir, "report.json");
  assert.equal(main(["--out", out, "--json"]), 0);
  const report = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(report.green, true);
  const badPlan = join(dir, "bad-plan.json");
  writeFileSync(
    badPlan,
    JSON.stringify({
      ...DEFAULT_PLAN,
      incidents: [
        {
          id: "impossible",
          day: 5,
          startMinuteOfDay: 600,
          durationMinutes: 8,
          kind: "outage",
          errorRate: 1,
          expectedAlerts: ["budget-exhausted"],
        },
      ],
    }),
  );
  assert.equal(main(["--plan", badPlan]), 1);
  assert.equal(main(["--bogus"]), 2);
  assert.equal(main(["--plan", join(dir, "missing.json")]), 2);
  assert.equal(main(["--help"]), 0);
  assert.equal(PLAN_SCHEMA, "dirgha.slo-burn-plan/v1");
});
