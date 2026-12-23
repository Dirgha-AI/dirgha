/**
 * Deterministic compiler for protocol authoring v2 documents.
 *
 * Lowers typed parameters with units, preconditions, stop conditions, and
 * steps into the frozen protocol contract, compiles against a workcell, and
 * emits a canonical compiled plan bound by `plan_sha256`.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { type CompiledProtocolV2, type LabWorkcell } from "../../lab-contracts/src/index.js";
export interface AuthoringCompilationResult {
    readonly ok: boolean;
    readonly plan: CompiledProtocolV2 | null;
    /** Canonical JSON serialization of the compiled plan (including plan_sha256). */
    readonly canonical_json: string | null;
    /** SHA-256 of the canonical plan excluding `plan_sha256` (matches `plan.plan_sha256`). */
    readonly sha256: string | null;
    readonly errors: readonly string[];
    readonly warnings: readonly string[];
}
/**
 * Compile an authoring v2 document against a workcell. Never throws for
 * malformed input: invalid or ambiguous inputs fail closed with named errors.
 */
export declare function compileProtocolAuthoring(input: unknown, workcell: LabWorkcell): AuthoringCompilationResult;
/** Verify a compiled v2 plan's digest and required fields without trusting it. */
export declare function verifyCompiledProtocolV2(raw: unknown): {
    readonly ok: boolean;
    readonly errors: readonly string[];
};
