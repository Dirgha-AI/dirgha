/** A fail-closed driver used only by the SDK's offline workflows. */
import { type CalibrationRecord, type CompiledAction, type DriverExecuteResult, type DriverHealth, type DriverIdentity, type DriverReadResult, type LabCapability, type LabDriver } from "../../lab-contracts/src/index.js";
export declare class OfflineDriver implements LabDriver {
    readonly name: string;
    readonly mode: "supervised";
    readonly instrumentId: string;
    private readonly capabilityRecord;
    private readonly calibrationRecord;
    private readonly now;
    private readonly sampleTm;
    constructor(capability: LabCapability, options?: {
        now?: () => Date;
        sample_tm?: Readonly<Record<string, number>>;
    });
    identify(): Promise<DriverIdentity>;
    health(): Promise<DriverHealth>;
    capabilities(): LabCapability;
    calibration(): Promise<CalibrationRecord>;
    read(): Promise<DriverReadResult>;
    execute(action: CompiledAction): Promise<DriverExecuteResult>;
    stop(): Promise<void>;
}
