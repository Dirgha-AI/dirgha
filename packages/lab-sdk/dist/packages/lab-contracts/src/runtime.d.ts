/** Vendor-neutral workcell runtime contracts. */
import type { LabCapability, LabObservation, LabProvenance } from "./index.js";
import type { CompiledAction } from "./compiler.js";
export declare const WORKCELL_SCHEMA: "dirgha.lab.workcell/1";
export interface LabWorkcell {
    readonly schema: typeof WORKCELL_SCHEMA;
    readonly workcell_id: string;
    readonly instruments: readonly LabCapability[];
    readonly provenance: LabProvenance;
    readonly metadata?: Readonly<Record<string, unknown>>;
}
export interface LabCommand {
    readonly command_id: string;
    readonly action: CompiledAction;
    readonly arguments_digest: string;
    /** Required for physical actions; bound to the approved protocol and parameters. */
    readonly approval_ref?: string;
}
export interface LabCommandResult {
    readonly command_id: string;
    readonly status: "succeeded" | "failed" | "unknown";
    readonly observations: readonly LabObservation[];
    readonly artifacts: readonly {
        readonly sha256: string;
        readonly uri?: string;
    }[];
    readonly error?: {
        readonly code: string;
        readonly message: string;
    };
}
export interface LabRuntimeStatus {
    readonly state: "idle" | "running" | "paused" | "faulted" | "stopped";
    readonly active_command_id: string | null;
    readonly message: string;
}
export interface LabRuntime {
    readonly name: string;
    reset(): Promise<void>;
    health(): Promise<LabRuntimeStatus>;
    execute(command: LabCommand): Promise<LabCommandResult>;
    stop(): Promise<void>;
}
export declare function validateWorkcell(raw: unknown): string[];
