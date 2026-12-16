/** Built-in benchmark policies and adapters for @dirgha/lab-optimize. */
import { RandomPolicy } from "../../lab-optimize/src/index.js";
export function createRandomPolicy(seed = 0) {
    const optimizer = new RandomPolicy({ seed: seed >>> 0 });
    return {
        id: "random",
        version: "1.0.0",
        propose(context) {
            return optimizer.propose(context.objective_spec, context.previous_results);
        },
    };
}
export function createGridPolicy(pointsPerDimension = 5) {
    if (!Number.isInteger(pointsPerDimension) || pointsPerDimension < 2) {
        throw new Error("grid pointsPerDimension must be an integer >= 2");
    }
    return {
        id: "grid",
        version: "1.0.0",
        propose(context) {
            const names = Object.keys(context.objective_spec.bounds).sort();
            let remainder = context.experiment_index;
            const parameters = {};
            for (const name of names) {
                const bound = context.objective_spec.bounds[name];
                if (bound === undefined)
                    throw new Error(`missing bound ${name}`);
                const point = remainder % pointsPerDimension;
                remainder = Math.floor(remainder / pointsPerDimension);
                parameters[name] = pointsPerDimension === 1 ? (bound.min + bound.max) / 2 : bound.min + (point / (pointsPerDimension - 1)) * (bound.max - bound.min);
            }
            if (remainder > 0)
                return null;
            return { parameters, rationale: `deterministic ${pointsPerDimension}-point grid proposal` };
        },
    };
}
export function resolveBenchmarkPolicy(policy, seed = 0) {
    if (typeof policy === "string") {
        if (policy === "random")
            return createRandomPolicy(seed);
        if (policy === "grid")
            return createGridPolicy();
        throw new Error(`unknown benchmark policy: ${policy}`);
    }
    if (!policy || typeof policy.propose !== "function")
        throw new Error("policy must have a propose function");
    if ("id" in policy && typeof policy.id === "string" && policy.id.trim() !== "")
        return policy;
    const optimizer = policy;
    const className = optimizer.constructor?.name;
    return {
        id: className && className.length > 0 ? className : "external-optimizer",
        version: "lab-optimize",
        propose(context) {
            return optimizer.propose(context.objective_spec, context.previous_results);
        },
    };
}
