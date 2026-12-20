/**
 * Minimal command-line entry point for the Lab console.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { type LabTrustStore } from "../../lab-evidence/src/index.js";
export interface CliOptions {
    readonly root: string;
    readonly port: number;
    readonly host?: string;
    readonly publicKey?: string;
    readonly trustStore?: LabTrustStore;
    readonly allowUnsigned: boolean;
    readonly help: boolean;
}
export declare const CLI_USAGE: string;
/** Parse console CLI arguments. Throws on unknown flags or missing values. */
export declare function parseCliArgs(argv: readonly string[]): CliOptions;
/** Run the console until the process is interrupted. */
export declare function main(argv: readonly string[]): Promise<number>;
