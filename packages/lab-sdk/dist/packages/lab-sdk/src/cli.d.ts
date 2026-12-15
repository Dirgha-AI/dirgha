/** JSON-only command-line interface for the Dirgha Lab SDK. */
export interface CliOutput {
    log(line: string): void;
    error(line: string): void;
}
/**
 * Run a command and return its process exit code. All output is JSON. Domain
 * failures (invalid protocols, failed simulation/QC, invalid evidence) exit 1;
 * usage, file and malformed-JSON failures exit 2.
 */
export declare function runCli(argv: readonly string[], output?: CliOutput): Promise<number>;
