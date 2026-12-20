/** Deterministic, offline optimization policies for Dirgha Lab campaigns. */

import {
  validateCampaignObjective,
  validateExperimentResult,
  type CampaignObjective,
  type ExperimentProposal,
  type ExperimentResult,
  type OptimizationPolicy as PolicyName,
} from "../../lab-contracts/src/index.js";

export type {
  CampaignObjective,
  ExperimentProposal,
  ExperimentResult,
  OptimizationPolicy,
  ParameterBound,
} from "../../lab-contracts/src/index.js";
export * from "./schedule.js";
export * from "./multi-objective.js";

export interface OptimizationContext {
  /** Optional caller-supplied ID. It must be unique on this optimizer instance. */
  readonly proposal_id?: string;
}

export interface OptimizationPolicyBase {
  propose(
    objective: CampaignObjective,
    history: readonly ExperimentResult[],
    context?: OptimizationContext,
  ): ExperimentProposal;
}

interface PreparedObjective {
  readonly objective: CampaignObjective;
  readonly names: readonly string[];
  readonly history: readonly ExperimentResult[];
  readonly seen: ReadonlySet<string>;
}

interface ParameterProposal {
  readonly parameters: Readonly<Record<string, number>>;
  readonly rationale: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertSeed(seed: number): void {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffff_ffff) {
    throw new Error("seed must be an integer between 0 and 4294967295");
  }
}

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive safe integer`);
  }
}

function assertPositiveFinite(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive finite number`);
  }
}

function clamp(value: number, min: number, max: number): number {
  if (Number.isNaN(value)) return min;
  if (value === Infinity) return max;
  if (value === -Infinity) return min;
  return Math.min(max, Math.max(min, value));
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function interpolate(min: number, max: number, fraction: number): number {
  if (min === max) return normalizeZero(min);
  // A convex combination avoids overflow in (max - min) for extreme bounds.
  return normalizeZero(clamp((1 - fraction) * min + fraction * max, min, max));
}

function normalize(value: number, min: number, max: number): number {
  if (min === max) return 0;
  const span = max - min;
  if (Number.isFinite(span)) return clamp((value - min) / span, 0, 1);
  return clamp((value / 2 - min / 2) / (max / 2 - min / 2), 0, 1);
}

function parameterKey(names: readonly string[], parameters: Readonly<Record<string, number>>): string {
  return JSON.stringify(names.map((name) => [name, normalizeZero(parameters[name] ?? NaN)]));
}

function prepareObjective(objective: CampaignObjective, history: readonly ExperimentResult[]): PreparedObjective {
  const errors = validateCampaignObjective(objective);
  if (!Number.isSafeInteger(objective?.max_experiments)) {
    errors.push("max_experiments must be a positive safe integer");
  }
  if (errors.length > 0) throw new Error(`invalid campaign objective: ${errors.join("; ")}`);

  const names = Object.keys(objective.bounds).sort();
  if (!Array.isArray(history)) throw new Error("history must be an array of experiment results");

  const experimentIds = new Set<string>();
  const seen = new Set<string>();
  history.forEach((experiment, index) => {
    const resultErrors = validateExperimentResult(experiment);
    if (resultErrors.length > 0) {
      throw new Error(`invalid history[${index}]: ${resultErrors.join("; ")}`);
    }
    if (experimentIds.has(experiment.experiment_id)) {
      throw new Error(`invalid history[${index}]: duplicate experiment_id ${experiment.experiment_id}`);
    }
    experimentIds.add(experiment.experiment_id);

    const actualNames = Object.keys(experiment.parameters).sort();
    if (actualNames.length !== names.length || actualNames.some((name, position) => name !== names[position])) {
      throw new Error(`invalid history[${index}]: parameters must exactly match objective bounds`);
    }
    for (const name of names) {
      const bound = objective.bounds[name]!;
      const value = experiment.parameters[name]!;
      if (value < bound.min || value > bound.max) {
        throw new Error(`invalid history[${index}]: parameters.${name} is outside bounds`);
      }
    }
    seen.add(parameterKey(names, experiment.parameters));
  });

  return { objective, names, history, seen };
}

function assertContext(context: OptimizationContext): void {
  if (!isRecord(context)) throw new Error("context must be an object");
  if (context.proposal_id !== undefined && (typeof context.proposal_id !== "string" || context.proposal_id.trim().length === 0)) {
    throw new Error("context.proposal_id must be a non-empty string");
  }
}

function clampProposal(names: readonly string[], objective: CampaignObjective, parameters: Readonly<Record<string, number>>): Record<string, number> {
  const clamped: Record<string, number> = {};
  for (const name of names) {
    const value = parameters[name];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new Error(`policy produced a non-finite value for parameter ${name}`);
    }
    const bound = objective.bounds[name]!;
    clamped[name] = normalizeZero(clamp(value, bound.min, bound.max));
  }
  return clamped;
}

abstract class OptimizerBase implements OptimizationPolicyBase {
  private ordinal = 0;
  private readonly proposalIds = new Set<string>();
  private readonly proposedParameters = new Set<string>();

  protected constructor(
    private readonly policyName: PolicyName,
    private readonly seedLabel: string,
  ) {}

  propose(objective: CampaignObjective, history: readonly ExperimentResult[], context: OptimizationContext = {}): ExperimentProposal {
    const prepared = prepareObjective(objective, history);
    assertContext(context);
    const selected = this.select(prepared, context);
    if (!isRecord(selected) || !isRecord(selected.parameters) || typeof selected.rationale !== "string" || !selected.rationale.trim()) {
      throw new Error("policy must return parameters and a non-empty rationale");
    }

    const parameters = clampProposal(prepared.names, prepared.objective, selected.parameters);
    const proposalId = this.claimProposalId(context.proposal_id);
    this.proposedParameters.add(parameterKey(prepared.names, parameters));
    return { proposal_id: proposalId, parameters, rationale: selected.rationale };
  }

  protected abstract select(prepared: PreparedObjective, context: OptimizationContext): ParameterProposal;

  protected get seenParameters(): ReadonlySet<string> {
    return this.proposedParameters;
  }

  private claimProposalId(explicitId: string | undefined): string {
    this.ordinal += 1;
    if (explicitId !== undefined) {
      if (this.proposalIds.has(explicitId)) throw new Error(`proposal_id ${explicitId} has already been used`);
      this.proposalIds.add(explicitId);
      return explicitId;
    }

    let id = `${this.policyName}-${this.seedLabel}-${this.ordinal}`;
    while (this.proposalIds.has(id)) {
      this.ordinal += 1;
      id = `${this.policyName}-${this.seedLabel}-${this.ordinal}`;
    }
    this.proposalIds.add(id);
    return id;
  }
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export interface RandomPolicyOptions {
  readonly seed?: number;
  /** Maximum rejection samples before accepting a possible duplicate. */
  readonly duplicateAttempts?: number;
}

export class RandomPolicy extends OptimizerBase {
  private readonly seed: number;
  private readonly duplicateAttempts: number;
  private readonly random: () => number;

  constructor(options: RandomPolicyOptions | number = {}) {
    const normalized = typeof options === "number" ? { seed: options } : options;
    const seed = normalized.seed ?? 0;
    assertSeed(seed);
    const duplicateAttempts = normalized.duplicateAttempts ?? 128;
    assertPositiveInteger("duplicateAttempts", duplicateAttempts);
    super("random", String(seed));
    this.seed = seed;
    this.duplicateAttempts = duplicateAttempts;
    this.random = mulberry32(seed);
  }

  protected select(prepared: PreparedObjective): ParameterProposal {
    let candidate: Record<string, number> = {};
    for (let attempt = 0; attempt < this.duplicateAttempts; attempt += 1) {
      candidate = this.sample(prepared);
      if (!prepared.seen.has(parameterKey(prepared.names, candidate)) && !this.seenParameters.has(parameterKey(prepared.names, candidate))) {
        return { parameters: candidate, rationale: `Seeded uniform sample (seed ${this.seed}).` };
      }
    }
    return { parameters: candidate, rationale: `Uniform sample after ${this.duplicateAttempts} duplicate-rejection attempts (seed ${this.seed}).` };
  }

  private sample(prepared: PreparedObjective): Record<string, number> {
    const parameters: Record<string, number> = {};
    for (const name of prepared.names) {
      const bound = prepared.objective.bounds[name]!;
      parameters[name] = interpolate(bound.min, bound.max, this.random());
    }
    return parameters;
  }
}

function gridLevels(maxExperiments: number, dimensions: number): number {
  let levels = Math.max(1, Math.floor(Math.pow(maxExperiments, 1 / dimensions)));
  while (levels > 1 && Math.pow(levels, dimensions) > maxExperiments) levels -= 1;
  while (Math.pow(levels + 1, dimensions) <= maxExperiments) levels += 1;
  return levels;
}

function* cartesianGrid(prepared: PreparedObjective): Generator<Record<string, number>> {
  const levels = gridLevels(prepared.objective.max_experiments, prepared.names.length);
  const total = Math.pow(levels, prepared.names.length);
  const indices = prepared.names.map(() => 0);

  for (let row = 0; row < total; row += 1) {
    const parameters: Record<string, number> = {};
    prepared.names.forEach((name, position) => {
      const bound = prepared.objective.bounds[name]!;
      const level = indices[position] ?? 0;
      const fraction = levels === 1 ? 0 : level / (levels - 1);
      parameters[name] = interpolate(bound.min, bound.max, fraction);
    });
    yield parameters;

    for (let position = prepared.names.length - 1; position >= 0; position -= 1) {
      indices[position] = (indices[position] ?? 0) + 1;
      if ((indices[position] ?? 0) < levels) break;
      indices[position] = 0;
    }
  }
}

export class GridPolicy extends OptimizerBase {
  constructor() {
    super("grid", "deterministic");
  }

  protected select(prepared: PreparedObjective): ParameterProposal {
    let first: Record<string, number> | undefined;
    for (const candidate of cartesianGrid(prepared)) {
      first ??= candidate;
      const key = parameterKey(prepared.names, candidate);
      if (!prepared.seen.has(key) && !this.seenParameters.has(key)) {
        return { parameters: candidate, rationale: "Next unused point in the deterministic Cartesian grid." };
      }
    }
    return { parameters: first!, rationale: "Cartesian grid exhausted; repeated its first point." };
  }
}

export interface KernelUCBPolicyOptions {
  readonly seed?: number;
  /** Coefficient on the posterior standard deviation. Zero gives pure exploitation. */
  readonly exploration?: number;
  /** RBF length scale in normalized parameter space. */
  readonly lengthScale?: number;
  /** Diagonal kernel ridge regularization. */
  readonly regularization?: number;
  /** Number of deterministic Halton candidates evaluated in addition to anchors. */
  readonly candidateCount?: number;
}

interface KernelModel {
  readonly trainX: readonly (readonly number[])[];
  readonly targets: readonly number[];
  readonly alpha: readonly number[];
  readonly lower: readonly (readonly number[])[];
  readonly priorMean: number;
  readonly lengthScale: number;
}

const primeCache: number[] = [];

function primes(count: number): number[] {
  while (primeCache.length < count) {
    let candidate = (primeCache[primeCache.length - 1] ?? 1) + 1;
    while (true) {
      let prime = true;
      for (const divisor of primeCache) {
        if (divisor * divisor > candidate) break;
        if (candidate % divisor === 0) {
          prime = false;
          break;
        }
      }
      if (prime) break;
      candidate += 1;
    }
    primeCache.push(candidate);
  }
  return primeCache.slice(0, count);
}

function radicalInverse(index: number, base: number): number {
  let result = 0;
  let fraction = 1 / base;
  let remaining = index;
  while (remaining > 0) {
    result += (remaining % base) * fraction;
    remaining = Math.floor(remaining / base);
    fraction /= base;
  }
  return result;
}

function haltonParameters(prepared: PreparedObjective, index: number): Record<string, number> {
  const bases = primes(prepared.names.length);
  const parameters: Record<string, number> = {};
  prepared.names.forEach((name, position) => {
    const bound = prepared.objective.bounds[name]!;
    parameters[name] = interpolate(bound.min, bound.max, radicalInverse(index, bases[position]!));
  });
  return parameters;
}

function centerParameters(prepared: PreparedObjective): Record<string, number> {
  const parameters: Record<string, number> = {};
  for (const name of prepared.names) {
    const bound = prepared.objective.bounds[name]!;
    parameters[name] = interpolate(bound.min, bound.max, 0.5);
  }
  return parameters;
}

function coordinateAnchors(prepared: PreparedObjective): Record<string, number>[] {
  const anchors: Record<string, number>[] = [centerParameters(prepared)];
  for (const variedName of prepared.names) {
    for (const fraction of [0, 0.25, 0.5, 0.75, 1]) {
      const parameters: Record<string, number> = {};
      for (const name of prepared.names) {
        const bound = prepared.objective.bounds[name]!;
        parameters[name] = interpolate(bound.min, bound.max, name === variedName ? fraction : 0.5);
      }
      anchors.push(parameters);
    }
  }
  return anchors;
}

function rbf(left: readonly number[], right: readonly number[], lengthScale: number): number {
  let distanceSquared = 0;
  for (let index = 0; index < left.length; index += 1) {
    const delta = left[index]! - right[index]!;
    distanceSquared += delta * delta;
  }
  const scaled = (distanceSquared / lengthScale) / lengthScale;
  return Math.exp(-0.5 * scaled);
}

function cholesky(matrix: readonly (readonly number[])[]): number[][] | null {
  const size = matrix.length;
  const lower = Array.from({ length: size }, () => Array<number>(size).fill(0));
  for (let row = 0; row < size; row += 1) {
    for (let column = 0; column <= row; column += 1) {
      let value = matrix[row]![column]!;
      for (let index = 0; index < column; index += 1) {
        value -= lower[row]![index]! * lower[column]![index]!;
      }
      if (row === column) {
        if (!Number.isFinite(value) || value <= 0) return null;
        lower[row]![column] = Math.sqrt(value);
      } else {
        lower[row]![column] = value / lower[column]![column]!;
      }
    }
  }
  return lower;
}

function forwardSolve(lower: readonly (readonly number[])[], values: readonly number[]): number[] {
  const solution = Array<number>(values.length).fill(0);
  for (let row = 0; row < values.length; row += 1) {
    let value = values[row]!;
    for (let column = 0; column < row; column += 1) {
      value -= lower[row]![column]! * solution[column]!;
    }
    solution[row] = value / lower[row]![row]!;
  }
  return solution;
}

function backwardSolve(lower: readonly (readonly number[])[], values: readonly number[]): number[] {
  const solution = Array<number>(values.length).fill(0);
  for (let row = values.length - 1; row >= 0; row -= 1) {
    let value = values[row]!;
    for (let column = row + 1; column < values.length; column += 1) {
      value -= lower[column]![row]! * solution[column]!;
    }
    solution[row] = value / lower[row]![row]!;
  }
  return solution;
}

function fitKernel(prepared: PreparedObjective, lengthScale: number, regularization: number): KernelModel | null {
  if (prepared.history.length === 0) return null;
  const trainX = prepared.history.map((experiment) => prepared.names.map((name) => {
    const bound = prepared.objective.bounds[name]!;
    return normalize(experiment.parameters[name]!, bound.min, bound.max);
  }));

  const direction = prepared.objective.direction === "maximize" ? 1 : -1;
  let scale = 1;
  for (const experiment of prepared.history) scale = Math.max(scale, Math.abs(experiment.value));
  const scaledTargets = prepared.history.map((experiment) => direction * (experiment.value / scale));
  let priorMean = 0;
  scaledTargets.forEach((target, index) => { priorMean += (target - priorMean) / (index + 1); });
  const targets = scaledTargets.map((target) => target - priorMean);

  const size = trainX.length;
  const matrix = Array.from({ length: size }, (_, row) =>
    Array.from({ length: size }, (_, column) =>
      rbf(trainX[row]!, trainX[column]!, lengthScale) + (row === column ? regularization : 0)));
  const lower = cholesky(matrix);
  if (lower === null) return null;
  const intermediate = forwardSolve(lower, targets);
  const alpha = backwardSolve(lower, intermediate);
  return { trainX, targets, alpha, lower, priorMean, lengthScale };
}

function acquisition(model: KernelModel, point: readonly number[], exploration: number): number {
  const kernel = model.trainX.map((trainingPoint) => rbf(point, trainingPoint, model.lengthScale));
  let mean = model.priorMean;
  for (let index = 0; index < kernel.length; index += 1) mean += kernel[index]! * model.alpha[index]!;
  const projected = forwardSolve(model.lower, kernel);
  let variance = 1;
  for (const value of projected) variance -= value * value;
  return mean + exploration * Math.sqrt(Math.max(0, variance));
}

function compareParameters(left: Readonly<Record<string, number>>, right: Readonly<Record<string, number>>, names: readonly string[]): number {
  for (const name of names) {
    const leftValue = left[name]!;
    const rightValue = right[name]!;
    if (leftValue < rightValue) return -1;
    if (leftValue > rightValue) return 1;
  }
  return 0;
}

export class KernelUCBPolicy extends OptimizerBase {
  private readonly seed: number;
  private readonly exploration: number;
  private readonly lengthScale: number;
  private readonly regularization: number;
  private readonly candidateCount: number;

  constructor(options: KernelUCBPolicyOptions = {}) {
    const seed = options.seed ?? 0;
    assertSeed(seed);
    const exploration = options.exploration ?? 0.5;
    const lengthScale = options.lengthScale ?? 0.25;
    const regularization = options.regularization ?? 1e-6;
    const candidateCount = options.candidateCount ?? 256;
    if (!Number.isFinite(exploration) || exploration < 0) throw new Error("exploration must be a non-negative finite number");
    assertPositiveFinite("lengthScale", lengthScale);
    assertPositiveFinite("regularization", regularization);
    assertPositiveInteger("candidateCount", candidateCount);
    super("kernel-ucb", String(seed));
    this.seed = seed;
    this.exploration = exploration;
    this.lengthScale = lengthScale;
    this.regularization = regularization;
    this.candidateCount = candidateCount;
  }

  protected select(prepared: PreparedObjective): ParameterProposal {
    if (prepared.history.length === 0 && this.seenParameters.size === 0) {
      return { parameters: centerParameters(prepared), rationale: "RBF UCB center point because history is empty." };
    }

    const model = fitKernel(prepared, this.lengthScale, this.regularization);
    const candidates: Record<string, number>[] = coordinateAnchors(prepared);
    const haltonCount = this.candidateCount + prepared.seen.size + 1;
    const offset = this.seed % 997;
    for (let index = 1; index <= haltonCount; index += 1) {
      candidates.push(haltonParameters(prepared, index + offset));
    }

    let best: Record<string, number> | undefined;
    let bestScore = -Infinity;
    for (const candidate of candidates) {
      const key = parameterKey(prepared.names, candidate);
      if (prepared.seen.has(key) || this.seenParameters.has(key)) continue;
      const point = prepared.names.map((name) => {
        const bound = prepared.objective.bounds[name]!;
        return normalize(candidate[name]!, bound.min, bound.max);
      });
      const score = model === null ? 0 : acquisition(model, point, this.exploration);
      if (!Number.isFinite(score)) continue;
      if (
        best === undefined ||
        score > bestScore ||
        (score === bestScore && compareParameters(candidate, best, prepared.names) < 0)
      ) {
        best = candidate;
        bestScore = score;
      }
    }

    if (best === undefined) {
      return { parameters: centerParameters(prepared), rationale: "RBF UCB fallback because every candidate was already observed." };
    }
    return {
      parameters: best,
      rationale: `RBF kernel UCB acquisition ${bestScore.toPrecision(12)} (exploration ${this.exploration}).`,
    };
  }
}

export function createOptimizer(policy: PolicyName | OptimizationPolicyBase, seed = 0): OptimizationPolicyBase {
  assertSeed(seed);
  if (typeof policy !== "string") {
    if (!isRecord(policy) || typeof policy.propose !== "function") throw new Error("policy must be a known name or OptimizationPolicyBase");
    return policy;
  }

  switch (policy) {
    case "random":
      return new RandomPolicy({ seed });
    case "grid":
      return new GridPolicy();
    case "kernel-ucb":
      return new KernelUCBPolicy({ seed });
    default:
      throw new Error(`unknown optimization policy: ${String(policy)}`);
  }
}
