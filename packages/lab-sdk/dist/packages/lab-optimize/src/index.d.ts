/** Deterministic, offline optimization policies for Dirgha Lab campaigns. */
import { type CampaignObjective, type ExperimentProposal, type ExperimentResult, type OptimizationPolicy as PolicyName } from "../../lab-contracts/src/index.js";
export type { CampaignObjective, ExperimentProposal, ExperimentResult, OptimizationPolicy, ParameterBound, } from "../../lab-contracts/src/index.js";
export * from "./schedule.js";
export * from "./multi-objective.js";
export interface OptimizationContext {
    /** Optional caller-supplied ID. It must be unique on this optimizer instance. */
    readonly proposal_id?: string;
}
export interface OptimizationPolicyBase {
    propose(objective: CampaignObjective, history: readonly ExperimentResult[], context?: OptimizationContext): ExperimentProposal;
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
declare abstract class OptimizerBase implements OptimizationPolicyBase {
    private readonly policyName;
    private readonly seedLabel;
    private ordinal;
    private readonly proposalIds;
    private readonly proposedParameters;
    protected constructor(policyName: PolicyName, seedLabel: string);
    propose(objective: CampaignObjective, history: readonly ExperimentResult[], context?: OptimizationContext): ExperimentProposal;
    protected abstract select(prepared: PreparedObjective, context: OptimizationContext): ParameterProposal;
    protected get seenParameters(): ReadonlySet<string>;
    private claimProposalId;
}
export interface RandomPolicyOptions {
    readonly seed?: number;
    /** Maximum rejection samples before accepting a possible duplicate. */
    readonly duplicateAttempts?: number;
}
export declare class RandomPolicy extends OptimizerBase {
    private readonly seed;
    private readonly duplicateAttempts;
    private readonly random;
    constructor(options?: RandomPolicyOptions | number);
    protected select(prepared: PreparedObjective): ParameterProposal;
    private sample;
}
export declare class GridPolicy extends OptimizerBase {
    constructor();
    protected select(prepared: PreparedObjective): ParameterProposal;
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
export declare class KernelUCBPolicy extends OptimizerBase {
    private readonly seed;
    private readonly exploration;
    private readonly lengthScale;
    private readonly regularization;
    private readonly candidateCount;
    constructor(options?: KernelUCBPolicyOptions);
    protected select(prepared: PreparedObjective): ParameterProposal;
}
export declare function createOptimizer(policy: PolicyName | OptimizationPolicyBase, seed?: number): OptimizationPolicyBase;
