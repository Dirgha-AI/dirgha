/** Shadow workcell runner. This package never calls LabDriver.execute(). */
import { type CampaignEvidenceBundle, type CompiledProtocol, type LabProtocol, type LabWorkcell } from "../../lab-contracts/src/index.js";
import { verifyCampaignBundle, type CampaignSealOptions } from "../../lab-evidence/src/index.js";
import { ResourceScheduler, WorkcellRegistry, type WorkcellReady } from "../../lab-ops/src/index.js";
import { type SimulationOptions, type SimulationReport } from "../../lab-sim/src/index.js";
export interface ShadowCampaignInput {
    readonly campaign_id: string;
    readonly protocol: LabProtocol;
    readonly workcell: LabWorkcell;
    readonly agent?: string;
    readonly simulation_options?: SimulationOptions;
    readonly seal?: CampaignSealOptions;
}
export interface ShadowCampaignReport {
    readonly ok: boolean;
    readonly campaign_id: string;
    readonly compiled: CompiledProtocol | null;
    readonly simulation: SimulationReport | null;
    readonly readiness: readonly WorkcellReady[];
    readonly reservation_ids: readonly string[];
    readonly evidence: CampaignEvidenceBundle | null;
    readonly verification: ReturnType<typeof verifyCampaignBundle> | null;
    readonly errors: readonly string[];
}
export declare class ShadowWorkcell {
    private readonly registry;
    private readonly scheduler;
    private readonly now;
    constructor(registry: WorkcellRegistry, scheduler: ResourceScheduler, now?: () => Date);
    run(input: ShadowCampaignInput): Promise<ShadowCampaignReport>;
    private failure;
}
