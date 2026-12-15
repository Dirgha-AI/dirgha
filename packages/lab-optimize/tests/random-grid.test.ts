import { describe, expect, it } from "vitest";
import { GridPolicy, RandomPolicy } from "../src/index.js";
import { objective, result } from "./helpers.js";

describe("RandomPolicy", () => {
  it("replays the same sequence for the same seed", () => {
    const left = new RandomPolicy({ seed: 17 });
    const right = new RandomPolicy({ seed: 17 });
    const leftProposals = Array.from({ length: 5 }, () => left.propose(objective(), []));
    const rightProposals = Array.from({ length: 5 }, () => right.propose(objective(), []));
    expect(leftProposals.map((proposal) => proposal.parameters)).toEqual(rightProposals.map((proposal) => proposal.parameters));
    expect(leftProposals.map((proposal) => proposal.proposal_id)).toEqual(rightProposals.map((proposal) => proposal.proposal_id));
  });

  it("varies samples with the seed", () => {
    const left = new RandomPolicy({ seed: 1 }).propose(objective(), []);
    const right = new RandomPolicy({ seed: 2 }).propose(objective(), []);
    expect(left.parameters.x).not.toBe(right.parameters.x);
  });

  it("samples uniformly inside bounds and produces many distinct points", () => {
    const policy = new RandomPolicy({ seed: 99 });
    const target = objective({ bounds: { x: { min: -4, max: 9 } }, max_experiments: 128 });
    const proposals = Array.from({ length: 64 }, () => policy.propose(target, []));
    for (const proposal of proposals) {
      expect(proposal.parameters.x).toBeGreaterThanOrEqual(-4);
      expect(proposal.parameters.x).toBeLessThanOrEqual(9);
    }
    expect(new Set(proposals.map((proposal) => proposal.parameters.x)).size).toBe(64);
  });

  it("rejects a history point equal to the first seeded sample", () => {
    const target = objective();
    const first = new RandomPolicy({ seed: 11 }).propose(target, []);
    const history = [result("seen", first.parameters)];
    const next = new RandomPolicy({ seed: 11 }).propose(target, history);
    expect(next.parameters).not.toEqual(first.parameters);
  });

  it("avoids its own prior proposals when history is empty", () => {
    const policy = new RandomPolicy({ seed: 12 });
    const first = policy.propose(objective(), []);
    const second = policy.propose(objective(), []);
    expect(second.parameters).not.toEqual(first.parameters);
  });

  it("handles extreme finite bounds without NaN or Infinity", () => {
    const target = objective({ bounds: { x: { min: -Number.MAX_VALUE, max: Number.MAX_VALUE } } });
    const proposal = new RandomPolicy({ seed: 5 }).propose(target, []);
    expect(Number.isFinite(proposal.parameters.x)).toBe(true);
    expect(proposal.parameters.x).toBeGreaterThanOrEqual(-Number.MAX_VALUE);
    expect(proposal.parameters.x).toBeLessThanOrEqual(Number.MAX_VALUE);
  });

  it("returns a valid bounded duplicate when the search space has only one point", () => {
    const target = objective({ bounds: { x: { min: 3, max: 3 } } });
    const policy = new RandomPolicy({ seed: 5, duplicateAttempts: 2 });
    expect(policy.propose(target, []).parameters).toEqual({ x: 3 });
    expect(policy.propose(target, []).parameters).toEqual({ x: 3 });
  });

  it("assigns unique proposal ids across calls", () => {
    const policy = new RandomPolicy({ seed: 8 });
    const ids = Array.from({ length: 6 }, () => policy.propose(objective(), []).proposal_id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("GridPolicy", () => {
  it("enumerates a deterministic Cartesian grid in sorted parameter order", () => {
    const target = objective({
      bounds: { z: { min: 0, max: 10 }, a: { min: 0, max: 1 } },
      max_experiments: 4,
    });
    const policy = new GridPolicy();
    const history: ReturnType<typeof result>[] = [];
    const points: Readonly<Record<string, number>>[] = [];
    for (let index = 0; index < 4; index += 1) {
      const proposal = policy.propose(target, history);
      expect(Object.keys(proposal.parameters)).toEqual(["a", "z"]);
      points.push(proposal.parameters);
      history.push(result(`grid-${index}`, proposal.parameters));
    }
    expect(points).toEqual([
      { a: 0, z: 0 },
      { a: 0, z: 10 },
      { a: 1, z: 0 },
      { a: 1, z: 10 },
    ]);
  });

  it("never creates more grid points than max_experiments", () => {
    const target = objective({ bounds: { x: { min: 0, max: 1 }, y: { min: 0, max: 1 } }, max_experiments: 5 });
    const policy = new GridPolicy();
    const points = Array.from({ length: 8 }, () => policy.propose(target, []).parameters);
    expect(new Set(points.map((point) => JSON.stringify(point))).size).toBe(4);
    expect(new Set(points.map((point) => JSON.stringify(point))).size).toBeLessThanOrEqual(target.max_experiments);
  });

  it("uses a single grid point when max_experiments is one", () => {
    const target = objective({ max_experiments: 1 });
    const policy = new GridPolicy();
    expect(policy.propose(target, []).parameters).toEqual({ x: 0 });
    expect(policy.propose(target, []).parameters).toEqual({ x: 0 });
  });

  it("skips grid points already present in history", () => {
    const target = objective({ bounds: { x: { min: 0, max: 1 }, y: { min: 0, max: 1 } }, max_experiments: 4 });
    const history = [result("origin", { x: 0, y: 0 })];
    expect(new GridPolicy().propose(target, history).parameters).toEqual({ x: 0, y: 1 });
  });

  it("supports fixed bounds", () => {
    const target = objective({ bounds: { x: { min: 2, max: 2 }, y: { min: -1, max: -1 } }, max_experiments: 8 });
    expect(new GridPolicy().propose(target, []).parameters).toEqual({ x: 2, y: -1 });
  });

  it("is deterministic across instances", () => {
    const target = objective({ bounds: { x: { min: 0, max: 1 }, y: { min: 0, max: 1 } }, max_experiments: 9 });
    const left = new GridPolicy().propose(target, []);
    const right = new GridPolicy().propose(target, []);
    expect(left).toEqual(right);
  });

  it("assigns unique proposal ids even after the grid is exhausted", () => {
    const policy = new GridPolicy();
    const ids = Array.from({ length: 5 }, () => policy.propose(objective({ max_experiments: 1 }), []).proposal_id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
