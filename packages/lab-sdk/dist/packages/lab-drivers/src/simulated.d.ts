/** Deterministic, offline simulated lab drivers. No hardware or network access. */
import { type CalibrationRecord, type CompiledAction, type DriverExecuteResult, type DriverHealth, type DriverIdentity, type DriverReadResult, type LabCapability, type LabDriver } from "../../lab-contracts/src/index.js";
export declare const SIMULATED_LIQUID_HANDLER_INSTRUMENT_ID = "simulated-liquid-handler";
export declare const SIMULATED_PLATE_READER_INSTRUMENT_ID = "simulated-plate-reader";
export declare const LIQUID_HANDLER_MIN_VOLUME_UL = 0.1;
export declare const LIQUID_HANDLER_MAX_VOLUME_UL = 1000;
export declare const PLATE_READER_MAX_REPLICATES = 1000;
export type SimulatedClock = () => Date;
export interface SimulatedDriverOptions {
    readonly instrument_id?: string;
    readonly calibration?: CalibrationRecord;
    readonly clock?: SimulatedClock;
}
export interface SimulatedPlateReaderOptions extends SimulatedDriverOptions {
    readonly sample_tm?: Readonly<Record<string, number>>;
    readonly experiment_id?: string;
}
export declare class SimulatedLiquidHandler implements LabDriver {
    readonly name = "simulated-liquid-handler";
    readonly mode: "supervised";
    readonly instrumentId: string;
    private readonly state;
    private readonly capabilityRecord;
    private readonly acceptedCommands;
    private active?;
    constructor(options?: SimulatedDriverOptions);
    get commands(): readonly CompiledAction[];
    get activeCommand(): CompiledAction | undefined;
    identify(): Promise<DriverIdentity>;
    health(): Promise<DriverHealth>;
    capabilities(): LabCapability;
    calibration(): Promise<CalibrationRecord>;
    read(): Promise<DriverReadResult>;
    execute(action: CompiledAction): Promise<DriverExecuteResult>;
    stop(): Promise<void>;
}
export declare class SimulatedPlateReader implements LabDriver {
    readonly name = "simulated-plate-reader";
    readonly mode: "supervised";
    readonly instrumentId: string;
    readonly experimentId: string;
    private readonly state;
    private readonly capabilityRecord;
    private readonly sampleTm;
    constructor(options?: SimulatedPlateReaderOptions);
    identify(): Promise<DriverIdentity>;
    health(): Promise<DriverHealth>;
    capabilities(): LabCapability;
    calibration(): Promise<CalibrationRecord>;
    read(parameters?: Readonly<Record<string, unknown>>): Promise<DriverReadResult>;
    execute(action: CompiledAction): Promise<DriverExecuteResult>;
    stop(): Promise<void>;
}
