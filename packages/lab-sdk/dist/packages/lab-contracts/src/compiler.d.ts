/** Compiled-protocol contracts shared by the compiler, simulator and runtime. */
import { type LabActionEffect, type LabRiskLevel } from "./index.js";
export declare const COMPILED_PROTOCOL_SCHEMA: "dirgha.lab.compiled-protocol/1";
export interface CompiledAction {
    readonly id: string;
    readonly capability: string;
    readonly instrument_id: string;
    readonly parameters: Readonly<Record<string, unknown>>;
    readonly effect: LabActionEffect;
    readonly risk: LabRiskLevel;
    readonly reversible: boolean;
    readonly preconditions: readonly string[];
    readonly max_duration_s?: number;
}
export interface CompiledProtocol {
    readonly schema: typeof COMPILED_PROTOCOL_SCHEMA;
    readonly source: {
        readonly protocol_id: string;
        readonly version: string;
        readonly sha256: string;
    };
    readonly actions: readonly CompiledAction[];
    readonly required_instruments: readonly string[];
    readonly estimated_duration_s: number;
    readonly warnings: readonly string[];
}
export interface CompilationResult {
    readonly ok: boolean;
    readonly protocol: CompiledProtocol | null;
    readonly errors: readonly string[];
    readonly warnings: readonly string[];
}
export declare function validateCompiledProtocol(raw: unknown): string[];
