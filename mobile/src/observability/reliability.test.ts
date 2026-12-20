import test from "node:test";
import assert from "node:assert/strict";
import {
  computeReliability,
  evaluateReliabilityGate,
  formatRate,
} from "./reliability.ts";
import type { SessionRecord } from "./reliability.ts";

function sessions(
  total: number,
  crashed: number,
  anr: number,
): SessionRecord[] {
  return Array.from({ length: total }, (_, i) => ({
    id: `s${i}`,
    crashed: i < crashed,
    anr: i >= crashed && i < crashed + anr,
  }));
}

test("computes crash-free and ANR rates from sessions", () => {
  const stats = computeReliability(sessions(400, 2, 1));
  assert.equal(stats.sessions, 400);
  assert.equal(stats.crashedSessions, 2);
  assert.equal(stats.anrSessions, 1);
  assert.equal(stats.cleanSessions, 397);
  assert.equal(stats.crashFreeRate, 99.5);
  assert.equal(stats.anrRate, 0.25);
});

test("empty input has no rates rather than a fake 100%", () => {
  const stats = computeReliability([]);
  assert.equal(stats.sessions, 0);
  assert.equal(stats.crashFreeRate, null);
  assert.equal(stats.anrRate, null);
  const gate = evaluateReliabilityGate([]);
  assert.equal(gate.pass, false);
  assert.equal(
    gate.checks.find((check) => check.id === "data-sufficiency")?.pass,
    false,
  );
});

test("healthy fixture passes at the 99.5% boundary", () => {
  const gate = evaluateReliabilityGate(sessions(400, 2, 1));
  assert.equal(gate.pass, true, JSON.stringify(gate.checks));
  assert.equal(gate.stats.crashFreeRate, 99.5);
});

test("planted regression: one more crash tips the gate to fail", () => {
  const healthy = sessions(400, 2, 1);
  assert.equal(evaluateReliabilityGate(healthy).pass, true);

  const regressed = [...healthy, { id: "bad", crashed: true, anr: false }];
  const gate = evaluateReliabilityGate(regressed);
  assert.equal(gate.pass, false);
  const crashFree = gate.checks.find((check) => check.id === "crash-free");
  assert.equal(crashFree?.pass, false);
  assert.ok((crashFree?.actual ?? 100) < 99.5);
});

test("ANR must be strictly below 0.5%: exactly 0.5 fails", () => {
  const atBoundary = evaluateReliabilityGate(sessions(200, 0, 1));
  assert.equal(atBoundary.stats.anrRate, 0.5);
  assert.equal(
    atBoundary.checks.find((check) => check.id === "anr")?.pass,
    false,
  );
  assert.equal(atBoundary.pass, false);

  const below = evaluateReliabilityGate(sessions(400, 0, 1));
  assert.equal(below.stats.anrRate, 0.25);
  assert.equal(below.pass, true);
});

test("too few sessions fails closed even with perfect rates", () => {
  const gate = evaluateReliabilityGate(sessions(10, 0, 0));
  assert.equal(gate.stats.crashFreeRate, 100);
  assert.equal(gate.pass, false);
  assert.equal(
    gate.checks.find((check) => check.id === "data-sufficiency")?.pass,
    false,
  );
});

test("thresholds are overridable", () => {
  const gate = evaluateReliabilityGate(sessions(50, 5, 2), {
    minCrashFreePercent: 85,
    maxAnrPercent: 10,
    minSessions: 50,
  });
  assert.equal(gate.pass, true);
});

test("formats rates with two decimals", () => {
  assert.equal(formatRate(99.5), "99.50");
  assert.equal(formatRate(0.256), "0.26");
});
