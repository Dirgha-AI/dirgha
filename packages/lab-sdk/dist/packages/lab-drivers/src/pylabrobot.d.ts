/**
 * Optional PyLabRobot backend adapter. Detection is a local Python probe with
 * an injectable runner; no package is installed and no hardware is contacted.
 */
import { type CalibrationRecord, type CompiledAction, type DriverExecuteContext, type DriverExecuteResult, type DriverHealth, type DriverIdentity, type DriverReadResult, type LabCapability } from "../../lab-contracts/src/index.js";
import { type DriverCapabilityDescriptor, type DriverConnectionStatus, type DriverStatus, type LabDriverAdapter } from "./adapter.js";
export declare const PYLABROBOT_ADAPTER_NAME = "pylabrobot";
export declare const PYLABROBOT_INSTRUMENT_ID = "pylabrobot-liquid-handler";
export interface PyLabRobotProbeResult {
    readonly available: boolean;
    readonly version?: string;
    readonly error?: string;
}
export type PyLabRobotProbe = () => PyLabRobotProbeResult | Promise<PyLabRobotProbeResult>;
export type PythonCommandRunner = (command: string, args: readonly string[]) => {
    readonly status: number | null;
    readonly stdout?: string;
    readonly stderr?: string;
    readonly error?: Error;
};
/** Default probe: `python3 -c ...` via spawnSync with no shell and a bounded timeout. */
export declare function probePyLabRobot(runner?: PythonCommandRunner): PyLabRobotProbeResult;
export interface PyLabRobotDriverOptions {
    readonly instrument_id?: string;
    readonly kind?: string;
    readonly mode?: "shadow" | "supervised";
    readonly probe?: PyLabRobotProbe;
    readonly calibration?: CalibrationRecord;
    readonly descriptors?: readonly DriverCapabilityDescriptor[];
    readonly allow_supervised_physical?: boolean;
    readonly clock?: () => Date;
}
export declare class PyLabRobotDriver implements LabDriverAdapter {
    readonly name = "pylabrobot";
    readonly adapter = "pylabrobot";
    readonly mode: "shadow" | "supervised";
    readonly instrumentId: string;
    readonly kind: string;
    readonly model = "PyLabRobot backend";
    private readonly probe;
    private readonly descriptorList;
    private readonly configuredCalibration?;
    private readonly allowSupervisedPhysical;
    private readonly clock;
    private connectionState;
    private connectionMessage;
    private probeState;
    private probeMessage;
    private backendVersion?;
    private stoppedLocally;
    constructor(options?: PyLabRobotDriverOptions);
    private nowIso;
    private capabilityHealth;
    private ensureProbed;
    private connectionStatus;
    connect(): Promise<DriverConnectionStatus>;
    status(): Promise<DriverStatus>;
    disconnect(): Promise<void>;
    identify(): Promise<DriverIdentity>;
    health(): Promise<DriverHealth>;
    capabilities(): LabCapability;
    descriptors(): readonly DriverCapabilityDescriptor[];
    calibration(): Promise<CalibrationRecord>;
    read(): Promise<DriverReadResult>;
    execute(action: CompiledAction, context?: DriverExecuteContext): Promise<DriverExecuteResult>;
    isStoppedLocally(): boolean;
    stop(): Promise<void>;
}
