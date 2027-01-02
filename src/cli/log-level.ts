/**
 * Global diagnostics threshold for `--log-level` and `--print-logs` (gap X-15).
 *
 * `--log-level` is validated in src/cli/main.ts and exported as
 * DIRGHA_LOG_LEVEL so every subcommand and child process shares the threshold;
 * `--print-logs` (DIRGHA_PRINT_LOGS=1) turns the stderr log line on.
 */
export type LogLevel = "DEBUG" | "INFO" | "WARN" | "ERROR";

export const LOG_LEVELS: readonly LogLevel[] = ["DEBUG", "INFO", "WARN", "ERROR"];

/** Accepts a level case-insensitively ("debug", " WARN "); rejects anything else. */
export function parseLogLevel(value: unknown): LogLevel | null {
  if (typeof value !== "string") return null;
  const upper = value.trim().toUpperCase();
  return (LOG_LEVELS as readonly string[]).includes(upper) ? (upper as LogLevel) : null;
}

/** Effective threshold from DIRGHA_LOG_LEVEL; defaults to INFO. */
export function currentLogLevel(env: NodeJS.ProcessEnv = process.env): LogLevel {
  return parseLogLevel(env["DIRGHA_LOG_LEVEL"]) ?? "INFO";
}

/** Write `[LEVEL] message` to stderr when the level meets the threshold. */
export function logLine(level: LogLevel, message: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (LOG_LEVELS.indexOf(level) < LOG_LEVELS.indexOf(currentLogLevel(env))) return false;
  process.stderr.write(`[${level}] ${message}\n`);
  return true;
}
