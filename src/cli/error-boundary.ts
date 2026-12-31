/**
 * Last-resort error reporting for the CLI entry point.
 *
 * Every failure that escapes `main()` lands here. It keeps three contracts
 * a machine consumer depends on: diagnostics go to stderr (stdout stays
 * clean for `--json` payloads), the error's own exit status survives when
 * it carries one, and no credential is ever echoed back in the message.
 *
 * Relies only on Node builtins plus the dependency-free JSON envelope so it
 * stays usable on the cheap help/version paths.
 */
import { stderr } from "node:process";
import { fail, isJsonFlag, type JsonErrorCode } from "./json.js";

const JSON_ERROR_CODES: readonly JsonErrorCode[] = [
  "AUTH_REQUIRED",
  "FORBIDDEN",
  "INVALID_ARGUMENT",
  "NOT_FOUND",
  "INTERNAL",
  "ENGINE_UNAVAILABLE",
  "APPROVAL_REQUIRED",
  "APPROVAL_DENIED",
  "CONFLICT",
  "VERIFICATION_FAILED",
];

const REDACTIONS: Array<[RegExp, string | ((...groups: string[]) => string)]> = [
  [/\b(authorization"?\s*[:=]\s*["']?)(?:bearer\s+|basic\s+)?[^\s"',;]+/gi, "$1[REDACTED]"],
  [/\b(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]"],
  [/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g, "[REDACTED]"],
  [
    /\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|AIza[0-9A-Za-z_-]{12,}|xox[abprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16}|glpat-[A-Za-z0-9_-]{8,}|hf_[A-Za-z0-9]{12,})\b/g,
    "[REDACTED]",
  ],
  [
    /([?&](?:api[_-]?key|key|token|access[_-]?token|secret|sig|signature)=)[^&\s"'#]+/gi,
    "$1[REDACTED]",
  ],
  [
    /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret|password|passwd|token)("?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/gi,
    (...groups: string[]) => {
      const raw = groups[3] ?? "";
      const quote = raw.startsWith('"') || raw.startsWith("'") ? raw[0] : "";
      return `${groups[1] ?? ""}${groups[2] ?? ""}${quote}[REDACTED]${quote}`;
    },
  ],
];

/** Strip credentials from any text that may reach a terminal or a log. */
export function redactCliSecrets(text: string): string {
  let out = text;
  for (const [pattern, replacement] of REDACTIONS) {
    out =
      typeof replacement === "string"
        ? out.replace(pattern, replacement)
        : out.replace(pattern, replacement as (...groups: string[]) => string);
  }
  return out;
}

/** Preserve a thrown error's own exit status; default to the generic 2. */
export function exitCodeForError(err: unknown): number {
  const status = (err as { exitCode?: unknown } | null)?.exitCode;
  if (typeof status === "number" && Number.isInteger(status) && status >= 1 && status <= 125) {
    return status;
  }
  return 2;
}

function errorCodeFor(err: unknown, message: string): JsonErrorCode {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "string" && (JSON_ERROR_CODES as readonly string[]).includes(code)) {
    return code as JsonErrorCode;
  }
  if (err instanceof Error && err.name === "ProviderError" && message.includes("_API_KEY is required")) {
    return "AUTH_REQUIRED";
  }
  return "INTERNAL";
}

async function fatalMessage(err: unknown): Promise<string> {
  const message = err instanceof Error ? err.message : String(err);
  if (
    err instanceof Error &&
    err.name === "ProviderError" &&
    message.includes("_API_KEY is required")
  ) {
    const { enrichProviderKeyError, authenticatedProviderEnvs } =
      await import("./provider-defaults.js");
    const enriched = enrichProviderKeyError(message);
    if (authenticatedProviderEnvs().length > 0) return enriched;
    const { firstRunHint } = await import("./first-run.js");
    return `${enriched}\n${firstRunHint()}`;
  }
  return message;
}

/**
 * Report a fatal error on stderr and return the process exit code to use.
 * Under `--json` exactly one JSON error envelope line is emitted.
 */
export async function reportFatalError(
  err: unknown,
  opts: { json: boolean },
): Promise<number> {
  let message: string;
  try {
    message = await fatalMessage(err);
  } catch {
    message = err instanceof Error ? err.message : String(err);
  }
  const safe = redactCliSecrets(message);
  if (opts.json) {
    const envelope = fail(errorCodeFor(err, message), safe);
    stderr.write(`${JSON.stringify(envelope)}\n`);
  } else {
    stderr.write(`\nFatal: ${safe}\n`);
  }
  return exitCodeForError(err);
}

/** True when the raw CLI argv asks for JSON output. */
export function wantsJsonOutput(args: string[]): boolean {
  return isJsonFlag(args);
}
