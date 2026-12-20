/**
 * Clean-room SiLA 2 feature adapter over an injectable frame transport.
 *
 * The wire frame here is Dirgha's own minimal JSON envelope, not a copy of the
 * standard's specification text. Transport URL guards are shared with the
 * guarded JSON HTTP transport. Shadow mode never sends a frame.
 */
import { type CalibrationRecord, type CompiledAction, type DriverExecuteContext, type DriverExecuteResult, type DriverHealth, type DriverIdentity, type DriverReadResult, type LabCapability } from "../../lab-contracts/src/index.js";
import { type HttpJsonTransport } from "./transport.js";
import { type DriverCapabilityDescriptor, type DriverConnectionStatus, type DriverStatus, type LabDriverAdapter } from "./adapter.js";
export type Sila2ExecuteResult = DriverExecuteResult & {
    readonly metadata?: Readonly<Record<string, unknown>>;
    readonly error?: DriverExecuteResult["error"] & {
        readonly metadata?: Readonly<Record<string, unknown>>;
    };
};
export declare const SILA2_ADAPTER_NAME = "sila2";
export declare const SILA2_INSTRUMENT_ID = "sila2-instrument";
export declare const SILA2_FEATURE_ID = "instrument";
export type Sila2Operation = "describe" | "status" | "read" | "command";
export interface Sila2RequestFrame {
    readonly feature: string;
    readonly operation: Sila2Operation;
    readonly command?: string;
    readonly parameters?: Readonly<Record<string, unknown>>;
    readonly metadata?: Readonly<Record<string, unknown>>;
}
export interface Sila2ResponseFrame {
    readonly status: "ok" | "error";
    readonly payload?: unknown;
    readonly error?: {
        readonly code?: string;
        readonly message?: string;
    };
    readonly metadata?: Readonly<Record<string, unknown>>;
}
/** Injectable frame boundary: fixture transports in tests, guarded HTTP in production. */
export interface Sila2Transport {
    send(frame: Sila2RequestFrame): Promise<Sila2ResponseFrame>;
}
export interface HttpJsonSila2TransportOptions {
    readonly endpoint: string;
    readonly transport?: HttpJsonTransport;
    readonly timeout_ms?: number;
}
/** Adapts the shared guarded JSON HTTP transport to SiLA 2 frame calls. */
export declare class HttpJsonSila2Transport implements Sila2Transport {
    private readonly baseUrl;
    private readonly transport;
    constructor(options: HttpJsonSila2TransportOptions);
    send(frame: Sila2RequestFrame): Promise<Sila2ResponseFrame>;
}
export declare class Sila2ValidationError extends Error {
    readonly metadata?: Readonly<Record<string, unknown>>;
    constructor(message: string, metadata?: Readonly<Record<string, unknown>>);
}
export interface Sila2DriverOptions {
    readonly endpoint: string;
    readonly feature?: string;
    readonly instrument_id?: string;
    readonly kind?: string;
    readonly model?: string;
    readonly mode?: "shadow" | "supervised";
    readonly transport?: Sila2Transport;
    readonly calibration?: CalibrationRecord;
    readonly descriptors?: readonly DriverCapabilityDescriptor[];
    /** Explicit opt-in required before supervised physical commands may leave the host. */
    readonly allow_supervised_physical?: boolean;
    readonly timeout_ms?: number;
    readonly clock?: () => Date;
}
export declare class Sila2Driver implements LabDriverAdapter {
    readonly name = "sila2";
    readonly adapter = "sila2";
    readonly mode: "shadow" | "supervised";
    readonly instrumentId: string;
    readonly kind: string;
    readonly model: string;
    readonly feature: string;
    private readonly transport;
    private readonly descriptorList;
    private readonly configuredCalibration?;
    private readonly allowSupervisedPhysical;
    private readonly clock;
    private connectionState;
    private connectionMessage;
    private stoppedLocally;
    private describePayload;
    constructor(options: Sila2DriverOptions);
    private nowIso;
    private capabilityHealth;
    private ensureConnected;
    private connectionStatus;
    connect(): Promise<DriverConnectionStatus>;
    status(): Promise<DriverStatus>;
    disconnect(): Promise<void>;
    identify(): Promise<DriverIdentity>;
    health(): Promise<DriverHealth>;
    capabilities(): LabCapability;
    descriptors(): readonly DriverCapabilityDescriptor[];
    calibration(): Promise<CalibrationRecord>;
    read(parameters?: Readonly<Record<string, unknown>>): Promise<DriverReadResult>;
    execute(action: CompiledAction, context?: DriverExecuteContext): Promise<Sila2ExecuteResult>;
    isStoppedLocally(): boolean;
    stop(): Promise<void>;
}
