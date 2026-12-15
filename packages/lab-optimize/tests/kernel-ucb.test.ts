import { describe, expect, it } from "vitest";
import { KernelUCBPolicy } from "../src/index.js";
import { objective, result } from "./helpers.js";

function quadraticHistory(optimum: number): ReturnType<typeof result>[] {
  return [
    result("left", { x: 0 }, -Math.pow(0 - optimum, 2)),
    result("right", { x: 1 }, -Math.pow(1 - optimum, 2)),
  ];
}

describe("KernelUCBPolicy", () => {
  it("is deterministic for the same seed and history", () => {
    const target = objective();
    const history = quadraticHistory(0.7);
    const left = new KernelUCBPolicy({ seed: 21 }).propose(target, history);
    const right = new KernelUCBPolicy({ seed: 21 }).propose(target, history);
    expect(left.parameters).toEqual(right.parameters);
    expect(left.proposal_id).toBe(right.proposal_id);
  });

  it("proposes the center safely on empty history", () => {
    const target = objective({ bounds: { x: { min: -2, max: 6 } } });
    expect(new KernelUCBPolicy().propose(target, []).parameters).toEqual({ x: 2 });
  });

  it("improves on the best observed quadratic value when maximizing", () => {
    const target = objective();
    const history = quadraticHistory(0.72);
    const proposal = new KernelUCBPolicy({ seed: 3, candidateCount: 512 }).propose(target, history);
    const proposedValue = -Math.pow(proposal.parameters.x! - 0.72, 2);
    expect(proposal.parameters.x).toBeGreaterThan(0.5);
    expect(proposedValue).toBeGreaterThan(Math.max(...history.map((experiment) => experiment.value)));
  });

  it("improves on the best observed quadratic value when minimizing", () => {
    const target = objective({ direction: "minimize" });
    const optimum = 0.28;
    const history = [
      result("left", { x: 0 }, Math.pow(0 - optimum, 2)),
      result("right", { x: 1 }, Math.pow(1 - optimum, 2)),
    ];
    const proposal = new KernelUCBPolicy({ seed: 4, candidateCount: 512 }).propose(target, history);
    const proposedValue = Math.pow(proposal.parameters.x! - optimum, 2);
    expect(proposal.parameters.x).toBeLessThan(0.5);
    expect(proposedValue).toBeLessThan(Math.min(...history.map((experiment) => experiment.value)));
  });

  it("uses exploration as a configurable acquisition coefficient", () => {
    const target = objective();
    const history = quadraticHistory(0.7);
    const exploitive = new KernelUCBPolicy({ seed: 9, exploration: 0 }).propose(target, history);
    const exploratory = new KernelUCBPolicy({ seed: 9, exploration: 10 }).propose(target, history);
    expect(exploratory.parameters).not.toEqual(exploitive.parameters);
    expect(() => new KernelUCBPolicy({ exploration: -1 })).toThrow(/exploration/);
  });

  it("avoids observed points and its own center proposal", () => {
    const policy = new KernelUCBPolicy({ seed: 6 });
    const first = policy.propose(objective(), []);
    const second = policy.propose(objective(), []);
    expect(first.parameters).toEqual({ x: 0.5 });
    expect(second.parameters).not.toEqual(first.parameters);

    const withHistory = new KernelUCBPolicy({ seed: 6 }).propose(objective(), [result("center", { x: 0.5 }, 1)]);
    expect(withHistory.parameters).not.toEqual({ x: 0.5 });
  });

  it("breaks equal acquisitions lexicographically", () => {
    const target = objective();
    const history = [result("zero", { x: 0 }, 0), result("one", { x: 1 }, 0)];
    const left = new KernelUCBPolicy({ exploration: 0, candidateCount: 256 }).propose(target, history);
    const right = new KernelUCBPolicy({ exploration: 0, candidateCount: 256 }).propose(target, history);
    expect(left.parameters).toEqual(right.parameters);
    expect(left.parameters.x).toBeLessThan(0.01);
  });

  it("handles extreme finite bounds", () => {
    const target = objective({ bounds: { x: { min: -Number.MAX_VALUE, max: Number.MAX_VALUE } } });
    const history = [result("min", { x: -Number.MAX_VALUE }, 0), result("max", { x: Number.MAX_VALUE }, 1)];
    const proposal = new KernelUCBPolicy({ candidateCount: 32 }).propose(target, history);
    expect(Number.isFinite(proposal.parameters.x)).toBe(true);
    expect(proposal.parameters.x).toBeGreaterThanOrEqual(-Number.MAX_VALUE);
    expect(proposal.parameters.x).toBeLessThanOrEqual(Number.MAX_VALUE);
  });

  it("assigns unique proposal ids across repeated empty-history calls", () => {
    const policy = new KernelUCBPolicy();
    const ids = Array.from({ length: 5 }, () => policy.propose(objective(), []).proposal_id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("validates kernel options", () => {
    expect(() => new KernelUCBPolicy({ lengthScale: 0 })).toThrow(/lengthScale/);
    expect(() => new KernelUCBPolicy({ regularization: 0 })).toThrow(/regularization/);
    expect(() => new KernelUCBPolicy({ candidateCount: 0 })).toThrow(/candidateCount/);
  });
});
