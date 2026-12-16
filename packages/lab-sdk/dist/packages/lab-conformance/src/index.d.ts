/**
 * Reusable, fail-closed conformance checks for Dirgha Lab drivers.
 *
 * The suite never contacts hardware itself. It operates on an injected
 * `LabDriver`; physical actions are refused unless the capability is explicitly
 * simulated or the caller supplies both an approval reference and opt-in.
 */
import { type CompiledAction, type DriverMode, type LabDriver } from "../../lab-contracts/src/index.js";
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
export declare const DRIVER_CERTIFICATION_SCHEMA: "dirgha.lab.driver-certification/1";
export declare const DRIVER_REGISTRY_SCHEMA: "dirgha.lab.driver-registry/1";
export declare const DRIVER_REGISTRY_VERIFICATION_SCHEMA: "dirgha.lab.driver-registry-verification/1";
export declare const DRIVER_CERTIFICATION_LEVELS: readonly ["contract", "simulated", "supervised"];
export type DriverCertificationLevel = (typeof DRIVER_CERTIFICATION_LEVELS)[number];
/** Fixed defaults keep generated certification artifacts reproducible. */
export declare const DEFAULT_DRIVER_CERTIFICATION_ISSUED_AT: "1970-01-01T00:00:00.000Z";
export declare const DEFAULT_DRIVER_CERTIFICATION_VALID_UNTIL: "1970-01-02T00:00:00.000Z";
export declare const DEFAULT_DRIVER_REGISTRY_UPDATED_AT: "1970-01-01T00:00:00.000Z";
export interface DriverCertificationRecord {
    readonly schema: typeof DRIVER_CERTIFICATION_SCHEMA;
    readonly certification_id: string;
    readonly driver_name: string;
    readonly instrument_id: string;
    readonly kind: string;
    readonly mode: DriverMode;
    readonly conformance_report_sha256: string;
    readonly level: DriverCertificationLevel;
    readonly issued_at: string;
    readonly valid_until: string;
    readonly notes?: string;
    /** Snapshot of the passing conformance report's summary. */
    readonly report_summary: DriverConformanceReport["summary"];
    readonly passed: true;
}
export interface CertifyDriverReportOptions {
    readonly level?: DriverCertificationLevel;
    readonly issued_at?: string;
    readonly valid_until?: string;
    readonly certification_id?: string;
    readonly notes?: string;
}
export interface DriverRegistry {
    readonly schema: typeof DRIVER_REGISTRY_SCHEMA;
    readonly registry_id: string;
    readonly updated_at: string;
    readonly certifications: readonly DriverCertificationRecord[];
}
export interface CreateDriverRegistryOptions {
    readonly registry_id?: string;
    readonly updated_at?: string;
}
export interface DriverRegistryVerificationCheck {
    readonly id: string;
    readonly name: string;
    readonly status: "passed" | "failed";
    readonly details: readonly string[];
}
export interface DriverRegistryVerificationReport {
    readonly schema: typeof DRIVER_REGISTRY_VERIFICATION_SCHEMA;
    readonly passed: boolean;
    readonly counts: {
        readonly total: number;
        readonly passed: number;
        readonly failed: number;
    };
    readonly checks: readonly DriverRegistryVerificationCheck[];
}
/** Validate a certified-driver record without trusting its claimed report hash. */
export declare function validateDriverCertificationRecord(raw: unknown): string[];
/**
 * Certify a valid, passing conformance report. The digest covers the complete
 * report as strict canonical JSON, so object-key insertion order is irrelevant.
 */
export declare function certifyDriverReport(report: unknown, options?: CertifyDriverReportOptions): DriverCertificationRecord;
/** Validate registry structure, every certification, and both uniqueness rules. */
export declare function validateDriverRegistry(raw: unknown): string[];
/** Create a registry only after all records and uniqueness constraints pass. */
export declare function createDriverRegistry(records: readonly DriverCertificationRecord[], options?: CreateDriverRegistryOptions): DriverRegistry;
/** Verify a registry without throwing; malformed input is a failed check set. */
export declare function verifyDriverRegistry(raw: unknown): DriverRegistryVerificationReport;
