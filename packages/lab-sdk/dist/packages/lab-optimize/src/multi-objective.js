/**
 * Deterministic multi-objective and constrained search.
 *
 * Candidates are generated from a seeded, shifted Halton sequence over the
 * declared parameter bounds. Every candidate is evaluated once, constraints are
 * checked explicitly, and the returned Pareto front contains only feasible,
 * non-dominated samples in a deterministic order. No clock, network, or
 * hardware I/O is involved.
 */
export const MULTI_OBJECTIVE_SCHEMA = "dirgha.lab.multi-objective/1";
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isNonEmptyString(value) {
    return typeof value === "string" && value.trim().length > 0;
}
function isFiniteNumber(value) {
    return typeof value === "number" && Number.isFinite(value);
}
function assertSeed(seed) {
    if (!Number.isInteger(seed) || seed < 0 || seed > 0xffff_ffff) {
        throw new Error("seed must be an integer between 0 and 4294967295");
    }
}
function normalizeZero(value) {
    return Object.is(value, -0) ? 0 : value;
}
function clamp(value, min, max) {
    if (Number.isNaN(value))
        return min;
    if (value === Infinity)
        return max;
    if (value === -Infinity)
        return min;
    return Math.min(max, Math.max(min, value));
}
function interpolate(min, max, fraction) {
    if (min === max)
        return normalizeZero(min);
    return normalizeZero(clamp((1 - fraction) * min + fraction * max, min, max));
}
function validateSpace(space) {
    if (!isRecord(space))
        throw new Error("multi-objective space must be an object");
    if (!isRecord(space.bounds) || Object.keys(space.bounds).length === 0) {
        throw new Error("bounds must be a non-empty object");
    }
    const bounds = space.bounds;
    const names = Object.keys(bounds).sort();
    for (const name of names) {
        const bound = bounds[name];
        if (!isNonEmptyString(name) || !isRecord(bound) || !isFiniteNumber(bound.min) || !isFiniteNumber(bound.max) || bound.min > bound.max) {
            throw new Error(`bounds.${name} must have finite min <= max`);
        }
    }
    if (!Array.isArray(space.objectives) || space.objectives.length === 0) {
        throw new Error("objectives must be a non-empty array");
    }
    const objectiveNames = new Set();
    const objectives = [];
    space.objectives.forEach((objective, index) => {
        if (!isRecord(objective))
            throw new Error(`objectives[${index}] must be an object`);
        if (!isNonEmptyString(objective.name))
            throw new Error(`objectives[${index}].name must be a non-empty string`);
        if (objective.direction !== "maximize" && objective.direction !== "minimize") {
            throw new Error(`objectives[${index}].direction must be maximize or minimize`);
        }
        if (objectiveNames.has(objective.name))
            throw new Error(`objectives[${index}].name must be unique`);
        objectiveNames.add(objective.name);
        objectives.push({ name: objective.name, direction: objective.direction });
    });
    const constraintNames = new Set();
    const constraints = [];
    const rawConstraints = space.constraints;
    if (rawConstraints !== undefined) {
        if (!Array.isArray(rawConstraints))
            throw new Error("constraints must be an array");
        rawConstraints.forEach((constraint, index) => {
            if (!isRecord(constraint))
                throw new Error(`constraints[${index}] must be an object`);
            if (!isNonEmptyString(constraint.name))
                throw new Error(`constraints[${index}].name must be a non-empty string`);
            if (constraint.direction !== "maximize" && constraint.direction !== "minimize") {
                throw new Error(`constraints[${index}].direction must be maximize or minimize`);
            }
            if (!isFiniteNumber(constraint.threshold))
                throw new Error(`constraints[${index}].threshold must be finite`);
            if (constraintNames.has(constraint.name))
                throw new Error(`constraints[${index}].name must be unique`);
            constraintNames.add(constraint.name);
            constraints.push({ name: constraint.name, direction: constraint.direction, threshold: constraint.threshold });
        });
    }
    return { names, bounds, objectives, constraints };
}
const primeCache = [];
function primes(count) {
    while (primeCache.length < count) {
        let candidate = (primeCache[primeCache.length - 1] ?? 1) + 1;
        while (true) {
            let prime = true;
            for (const divisor of primeCache) {
                if (divisor * divisor > candidate)
                    break;
                if (candidate % divisor === 0) {
                    prime = false;
                    break;
                }
            }
            if (prime)
                break;
            candidate += 1;
        }
        primeCache.push(candidate);
    }
    return primeCache.slice(0, count);
}
function radicalInverse(index, base) {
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
function haltonParameters(names, bounds, index) {
    const bases = primes(names.length);
    const parameters = {};
    names.forEach((name, position) => {
        const bound = bounds[name];
        parameters[name] = interpolate(bound.min, bound.max, radicalInverse(index, bases[position]));
    });
    return parameters;
}
function sortedRecord(keys, source) {
    const record = {};
    for (const key of keys)
        record[key] = normalizeZero(source[key]);
    return record;
}
function compareStrings(left, right) {
    return left < right ? -1 : left > right ? 1 : 0;
}
function sampleKey(sample) {
    return JSON.stringify(sample.parameters);
}
function constraintViolations(constraints, values) {
    const violations = [];
    for (const constraint of constraints) {
        const value = values[constraint.name];
        if (typeof value !== "number" || !Number.isFinite(value)) {
            violations.push(`${constraint.name} constraint value is missing or non-finite`);
            continue;
        }
        const satisfied = constraint.direction === "maximize"
            ? value >= constraint.threshold
            : value <= constraint.threshold;
        if (!satisfied) {
            violations.push(`${constraint.name} constraint ${value} violates ${constraint.direction} ${constraint.threshold}`);
        }
    }
    return violations;
}
/**
 * True when `left` is at least as good as `right` on every objective and
 * strictly better on at least one. Objective values must be finite numbers.
 */
export function dominates(left, right, objectives) {
    let strictlyBetter = false;
    for (const objective of objectives) {
        const leftValue = left.objectives[objective.name];
        const rightValue = right.objectives[objective.name];
        if (!isFiniteNumber(leftValue) || !isFiniteNumber(rightValue)) {
            throw new Error(`objective ${objective.name} must be finite on both samples`);
        }
        if (objective.direction === "maximize") {
            if (leftValue < rightValue)
                return false;
            if (leftValue > rightValue)
                strictlyBetter = true;
        }
        else {
            if (leftValue > rightValue)
                return false;
            if (leftValue < rightValue)
                strictlyBetter = true;
        }
    }
    return strictlyBetter;
}
/**
 * Return the feasible, non-dominated subset sorted by parameter values. Ties
 * (equal objective vectors) are all kept because neither sample dominates.
 */
export function paretoFront(samples, objectives) {
    if (!Array.isArray(samples))
        throw new Error("samples must be an array");
    if (!Array.isArray(objectives) || objectives.length === 0) {
        throw new Error("objectives must be a non-empty array");
    }
    const feasible = samples.filter((sample) => sample.feasible);
    const front = feasible.filter((candidate, candidateIndex) => !feasible.some((other, otherIndex) => otherIndex !== candidateIndex && dominates(other, candidate, objectives)));
    return front.sort((left, right) => compareStrings(sampleKey(left), sampleKey(right))
        || compareStrings(JSON.stringify(left.objectives), JSON.stringify(right.objectives)));
}
/**
 * Evaluate a deterministic seeded Halton design over `space`, enforce every
 * constraint, and return the Pareto front of feasible samples.
 */
export function optimizeMultiObjective(space, evaluate, options) {
    const validated = validateSpace(space);
    if (typeof evaluate !== "function")
        throw new Error("evaluate must be a function");
    if (!isRecord(options))
        throw new Error("options must be an object");
    if (!Number.isSafeInteger(options.budget) || options.budget < 1) {
        throw new Error("budget must be a positive safe integer");
    }
    const seed = options.seed ?? 0;
    assertSeed(seed);
    const objectiveNames = validated.objectives.map((objective) => objective.name).sort();
    const constraintNames = validated.constraints.map((constraint) => constraint.name).sort();
    const offset = seed % 997;
    const samples = [];
    for (let index = 0; index < options.budget; index += 1) {
        const parameters = haltonParameters(validated.names, validated.bounds, index + 1 + offset);
        const evaluation = evaluate(parameters);
        if (!isRecord(evaluation) || !isRecord(evaluation.objectives)) {
            throw new Error(`evaluation[${index}] must return an objectives object`);
        }
        const rawObjectives = evaluation.objectives;
        for (const name of objectiveNames) {
            if (!isFiniteNumber(rawObjectives[name])) {
                throw new Error(`evaluation[${index}].objectives.${name} must be finite`);
            }
        }
        const rawConstraints = evaluation.constraints ?? {};
        if (!isRecord(rawConstraints))
            throw new Error(`evaluation[${index}].constraints must be an object`);
        const constraintValues = {};
        for (const name of constraintNames) {
            const value = rawConstraints[name];
            if (isFiniteNumber(value))
                constraintValues[name] = normalizeZero(value);
        }
        const violations = constraintViolations(validated.constraints, constraintValues);
        samples.push({
            parameters: sortedRecord(validated.names, parameters),
            objectives: sortedRecord(objectiveNames, rawObjectives),
            constraints: constraintValues,
            feasible: violations.length === 0,
            violations,
        });
    }
    const front = paretoFront(samples, validated.objectives);
    return {
        schema: MULTI_OBJECTIVE_SCHEMA,
        seed,
        budget: options.budget,
        evaluated: samples.length,
        feasible: samples.filter((sample) => sample.feasible).length,
        pareto: front,
    };
}
