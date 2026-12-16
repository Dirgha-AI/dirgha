/** Opentrons Flex / OT-2 driver. Shadow is the default and never actuates. */
import { type CalibrationRecord, type CompiledAction, type DriverExecuteResult, type DriverHealth, type DriverIdentity, type DriverMode, type DriverReadResult, type LabCapability, type LabDriver } from "../../lab-contracts/src/index.js";
import { type HttpJsonTransport } from "./transport.js";
export declare const OPENTRONS_INSTRUMENT_ID = "opentrons-flex";
export declare const SHADOW_MODE_NO_ACTUATION = "SHADOW_MODE_NO_ACTUATION";
export type OpentronsMode = Extract<DriverMode, "shadow" | "supervised">;
export interface OpentronsDriverOptions {
    readonly base_url: string;
    readonly mode?: OpentronsMode;
    readonly transport?: HttpJsonTransport;
    readonly calibration?: CalibrationRecord;
    readonly run_id?: string;
    readonly instrument_id?: string;
    readonly model?: "Opentrons Flex" | "OT-2";
    readonly timeout_ms?: number;
}
export type OpentronsIdentity = DriverIdentity & {
    readonly metadata?: Readonly<Record<string, unknown>>;
};
export type OpentronsHealth = DriverHealth & {
    readonly metadata?: Readonly<Record<string, unknown>>;
};
export type OpentronsCalibration = CalibrationRecord & {
    readonly metadata?: Readonly<Record<string, unknown>>;
};
export type OpentronsReadResult = DriverReadResult;
export type OpentronsExecuteResult = DriverExecuteResult & {
    readonly metadata?: Readonly<Record<string, unknown>>;
    readonly error?: DriverExecuteResult["error"] & {
        readonly metadata?: Readonly<Record<string, unknown>>;
    };
};
export declare class OpentronsValidationError extends Error {
    readonly metadata?: Readonly<Record<string, unknown>>;
    constructor(message: string, metadata?: Readonly<Record<string, unknown>>);
}
export declare class OpentronsDriver implements LabDriver {
    readonly name = "opentrons";
    readonly mode: OpentronsMode;
    readonly instrumentId: string;
    readonly runId?: string;
    private readonly baseUrl;
    private readonly model;
    private readonly transport;
    private readonly configuredCalibration?;
    private stoppedLocally;
    constructor(options: OpentronsDriverOptions);
    identify(): Promise<OpentronsIdentity>;
    health(): Promise<OpentronsHealth>;
    capabilities(): LabCapability;
    calibration(): Promise<OpentronsCalibration>;
    listRuns(): Promise<OpentronsReadResult>;
    getRun(id: string): Promise<OpentronsReadResult>;
    read(): Promise<OpentronsReadResult>;
    isStoppedLocally(): boolean;
    execute(action: CompiledAction): Promise<OpentronsExecuteResult>;
    stop(): Promise<void>;
    private request;
    private failure;
    private requestFailure;
}
