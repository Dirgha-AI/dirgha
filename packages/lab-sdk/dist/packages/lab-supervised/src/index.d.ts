/** Approval-gated supervised assay execution. Hardware is never contacted directly. */
import { type AssayResult, type CampaignEvidenceBundle, type CompiledProtocol, type LabObservation, type LabProtocol, type LabWorkcell } from "../../lab-contracts/src/index.js";
import { type ThermostabilityControlInput } from "../../lab-assay/src/index.js";
import { verifyCampaignBundle, type CampaignSealOptions } from "../../lab-evidence/src/index.js";
import { InventoryStore, ResourceScheduler, WorkcellRegistry } from "../../lab-ops/src/index.js";
import { type SimulationReport } from "../../lab-sim/src/index.js";
export interface SupervisedAssayInput {
    readonly campaign_id: string;
    readonly approval_ref: string;
    readonly protocol: LabProtocol;
    readonly workcell: LabWorkcell;
    /** Explicit opt-in required before physical actions run on real drivers. */
    readonly allow_physical_execution?: boolean;
    readonly controls?: readonly ThermostabilityControlInput[];
    readonly agent?: string;
    readonly seal?: CampaignSealOptions;
}
export interface SupervisedAssayReport {
    readonly ok: boolean;
    readonly campaign_id: string;
    readonly compiled: CompiledProtocol | null;
    readonly simulation: SimulationReport | null;
    readonly assay: AssayResult | null;
    readonly observations: readonly LabObservation[];
    readonly evidence: CampaignEvidenceBundle | null;
    readonly verification: ReturnType<typeof verifyCampaignBundle> | null;
    readonly errors: readonly string[];
}
export declare class SupervisedWorkcell {
    private readonly registry;
    private readonly scheduler;
    private readonly inventory;
    private readonly now;
    constructor(registry: WorkcellRegistry, scheduler: ResourceScheduler, inventory: InventoryStore, now?: () => Date);
    run(input: SupervisedAssayInput): Promise<SupervisedAssayReport>;
    private failure;
}
