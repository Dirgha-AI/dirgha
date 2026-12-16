/** Built-in benchmark policies and adapters for @dirgha/lab-optimize. */
import { type OptimizationPolicyBase } from "../../lab-optimize/src/index.js";
import type { PolicyProposalContext } from "./types.js";
export interface BenchmarkProposal {
    readonly parameters: Readonly<Record<string, number>>;
    readonly rationale?: string;
    readonly cost_cents?: number;
}
/**
 * Benchmark policy seam. Policies should be pure: every run invokes propose
 * from experiment_index 0. External lab-optimize policies are also accepted.
 */
export interface BenchmarkPolicy {
    readonly id: string;
    readonly version?: string;
    propose(context: PolicyProposalContext): BenchmarkProposal | Readonly<Record<string, number>> | null | Promise<BenchmarkProposal | Readonly<Record<string, number>> | null>;
}
export declare function createRandomPolicy(seed?: number): BenchmarkPolicy;
export declare function createGridPolicy(pointsPerDimension?: number): BenchmarkPolicy;
export declare function resolveBenchmarkPolicy(policy: string | BenchmarkPolicy | OptimizationPolicyBase, seed?: number): BenchmarkPolicy;
