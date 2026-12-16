/**
 * Minimal command-line entry point for the Lab console.
 *
 * Licensed under the Apache License, Version 2.0.
 */
export interface CliOptions {
    readonly root: string;
    readonly port: number;
    readonly host?: string;
    readonly help: boolean;
}
export declare const CLI_USAGE: string;
/** Parse console CLI arguments. Throws on unknown flags or missing values. */
export declare function parseCliArgs(argv: readonly string[]): CliOptions;
/** Run the console until the process is interrupted. */
export declare function main(argv: readonly string[]): Promise<number>;
