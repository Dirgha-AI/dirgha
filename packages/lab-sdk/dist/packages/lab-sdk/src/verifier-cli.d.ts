#!/usr/bin/env node
/**
 * Offline verifier CLI for Dirgha Lab evidence bundles, fleet releases and
 * signed audit exports. No network access; keys and trust stores are local
 * files or inline PEM. Unsigned-dev artifacts are refused unless
 * `--allow-unsigned` is explicitly supplied (development-only).
 *
 * Licensed under the Apache License, Version 2.0.
 */
export interface VerifierCliOutput {
    log(line: string): void;
    error(line: string): void;
}
/** Run the offline verifier and return its process exit code. */
export declare function runVerifierCli(argv: readonly string[], output?: VerifierCliOutput): Promise<number>;
