/**
 * One-command offline demonstration of the complete Dirgha Lab loop.
 *
 * Every stage runs against deterministic simulated instruments in a local
 * directory. Nothing here contacts hardware, the network, or a payment system.
 * Evidence is sealed with an ephemeral Ed25519 key generated for the demo.
 */
export declare const LAB_DEMO_SCHEMA: "dirgha.lab.demo/1";
export interface LabDemoStage {
    readonly stage: string;
    readonly ok: boolean;
    readonly detail: string;
}
export interface LabDemoReport {
    readonly schema: typeof LAB_DEMO_SCHEMA;
    readonly ok: boolean;
    readonly directory: string;
    readonly stages: readonly LabDemoStage[];
}
/** Run init → check → compile → simulate → shadow → verify → supervise → campaign → conformance → schedule. */
export declare function runOfflineDemo(directory: string): Promise<LabDemoReport>;
/** Create a fresh demo directory and run the loop there. */
export declare function runOfflineDemoIn(directory: string, subdirectory?: string): Promise<LabDemoReport>;
