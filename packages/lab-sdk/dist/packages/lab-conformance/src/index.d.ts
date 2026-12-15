/**
 * Reusable, fail-closed conformance checks for Dirgha Lab drivers.
 *
 * The suite never contacts hardware itself. It operates on an injected
 * `LabDriver`; physical actions are refused unless the capability is explicitly
 * simulated or the caller supplies both an approval reference and opt-in.
 */
import { type CompiledAction, type LabDriver } from "../../lab-contracts/src/index.js";
export declare const DRIVER_CONFORMANCE_SCHEMA: "dirgha.lab.driver-conformance/1";
export interface DriverConformanceOptions {
    /** Optional action vectors executed after preflight checks pass. */
    readonly actions?: readonly CompiledAction[];
    /** Parameters passed to the driver's read method. */
    readonly readParameters?: Readonly<Record<string, unknown>>;
    /** Allow physical actions on a real instrument. Requires approvalRef. */
    readonly allowPhysicalExecution?: boolean;
    /** Human approval reference authorizing physical conformance actions. */
    readonly approvalRef?: string;
    /** Injectable clock for deterministic calibration checks. */
    readonly now?: () => Date;
}
export interface DriverConformanceCheck {
    readonly id: string;
    readonly name: string;
    readonly status: "passed" | "failed" | "skipped";
    readonly details: readonly string[];
}
export interface DriverConformanceReport {
    readonly schema: typeof DRIVER_CONFORMANCE_SCHEMA;
    readonly driver: {
        readonly name: string;
        readonly mode: string;
        readonly instrument_id: string | null;
        readonly kind: string | null;
    };
    readonly passed: boolean;
    readonly summary: {
        readonly total: number;
        readonly passed: number;
        readonly failed: number;
        readonly skipped: number;
    };
    readonly checks: readonly DriverConformanceCheck[];
}
/**
 * Run the standard driver conformance suite. Preflight failures prevent read
 * and execute calls. `stop()` is always attempted, including on failure.
 */
export declare function runDriverConformance(driver: LabDriver, options?: DriverConformanceOptions): Promise<DriverConformanceReport>;
export type SimulatedConformanceDriver = "simulated-liquid-handler" | "simulated-plate-reader";
/** Run deterministic conformance vectors against the built-in simulators. */
export declare function runSimulatedDriverConformance(kind: SimulatedConformanceDriver): Promise<DriverConformanceReport>;
export declare function validateDriverConformanceReport(raw: unknown): string[];
