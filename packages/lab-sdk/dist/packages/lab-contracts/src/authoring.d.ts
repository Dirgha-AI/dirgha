/**
 * Protocol authoring v2 contracts: typed parameters with units, preconditions,
 * stop conditions, and fail-closed runtime validation.
 *
 * The authoring document is JSON (schema
 * `dirgha.lab.protocol-authoring/1`). It lowers deterministically to the frozen
 * `dirgha.lab.protocol/1` contract; typed quantities are converted to base
 * units (`volume` -> uL, `temperature` -> C, `time` -> s).
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { type LabRiskLevel } from "./index.js";
export declare const LAB_PROTOCOL_AUTHORING_SCHEMA: "dirgha.lab.protocol-authoring/1";
export declare const COMPILED_PROTOCOL_V2_SCHEMA: "dirgha.lab.compiled-protocol/2";
export declare const QUANTITY_TYPES: readonly ["volume", "temperature", "time"];
export type QuantityType = (typeof QUANTITY_TYPES)[number];
export declare const PARAMETER_TYPES: readonly ["number", "string", "boolean", "volume", "temperature", "time"];
export type ParameterType = (typeof PARAMETER_TYPES)[number];
export declare const QUANTITY_BASE_UNITS: {
    readonly volume: "uL";
    readonly temperature: "C";
    readonly time: "s";
};
export declare const QUANTITY_UNITS: Readonly<Record<QuantityType, readonly string[]>>;
/** Return the dimension a unit token belongs to, or null when unknown. */
export declare function unitDimension(unit: string): QuantityType | null;
export declare function isValidUnit(type: QuantityType, unit: string): boolean;
/**
 * Convert a finite quantity to the base unit for its dimension. Returns null
 * for unknown units, mismatched dimensions, or non-finite values.
 */
export declare function toBaseUnit(type: QuantityType, value: number, unit: string): number | null;
export interface AuthoringQuantity {
    readonly type: QuantityType;
    readonly value: number;
    readonly unit: string;
}
export interface AuthoringParameterDeclaration {
    readonly type: ParameterType;
    readonly value: number | string | boolean;
    readonly unit?: string;
    readonly min?: number;
    readonly max?: number;
    readonly enum?: readonly (number | string | boolean)[];
}
export interface AuthoringParameterReference {
    readonly $ref: string;
}
export interface AuthoringParameterQuantity {
    readonly $quantity: AuthoringQuantity;
}
export interface AuthoringProtocolStep {
    readonly id: string;
    readonly action: string;
    readonly instrument?: string;
    readonly parameters: Readonly<Record<string, unknown>>;
    readonly preconditions?: readonly string[];
    readonly postconditions?: readonly string[];
    readonly max_duration_s?: number;
    readonly hazard?: LabRiskLevel;
}
export interface LabProtocolAuthoring {
    readonly schema: typeof LAB_PROTOCOL_AUTHORING_SCHEMA;
    readonly protocol_id: string;
    readonly version: string;
    readonly name: string;
    readonly parameters: Readonly<Record<string, AuthoringParameterDeclaration>>;
    readonly preconditions: readonly string[];
    readonly steps: readonly AuthoringProtocolStep[];
    readonly hazards: readonly LabRiskLevel[];
    readonly stop_conditions: readonly string[];
    readonly metadata?: Readonly<Record<string, unknown>>;
}
export interface CompiledProtocolV2 {
    readonly schema: typeof COMPILED_PROTOCOL_V2_SCHEMA;
    readonly source: {
        readonly protocol_id: string;
        readonly version: string;
        readonly authoring_sha256: string;
        readonly protocol_sha256: string;
    };
    readonly units: typeof QUANTITY_BASE_UNITS;
    readonly preconditions: readonly string[];
    readonly stop_conditions: readonly string[];
    readonly actions: readonly import("./compiler.js").CompiledAction[];
    readonly required_instruments: readonly string[];
    readonly estimated_duration_s: number;
    readonly warnings: readonly string[];
    readonly plan_sha256: string;
}
/**
 * Validate a protocol authoring document. Every diagnostic starts with a
 * stable named code; malformed input never throws.
 */
export declare function validateProtocolAuthoring(raw: unknown): string[];
