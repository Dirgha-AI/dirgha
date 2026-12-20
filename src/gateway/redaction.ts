/**
 * Secret redaction helpers for gateway logs, error responses, and the audit
 * ledger. Never return raw credential material to a client or write it to a
 * durable record: the gateway handles provider keys and bearer tokens in the
 * same process that emits diagnostics.
 */

const CREDENTIAL_HEADER_PATTERN =
  /\b(["']?(?:authorization|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret|password)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}"']+)/gi;

const BEARER_PATTERN = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi;

const KNOWN_KEY_PATTERN =
  /\b(?:sk-ant-|sk-|pk-|rk-)[A-Za-z0-9_-]{8,}\b|\b(?:ghp_|gho_|ghs_|github_pat_)[A-Za-z0-9_]{10,}\b|\bxox[baprs]-[A-Za-z0-9-]{8,}\b|\bAKIA[0-9A-Z]{16}\b/g;

const ENV_SECRET_NAMES = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "DIRGHA_GATEWAY_TOKEN",
  "DIRGHA_GATEWAY_KEY",
  "DIRGHA_COCKPIT_TOKEN",
] as const;

/** Returns configured credential values from the environment, if any. */
export function getEnvironmentSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  const secrets: string[] = [];
  for (const name of ENV_SECRET_NAMES) {
    const value = env[name];
    if (typeof value === "string" && value.trim().length >= 4) secrets.push(value);
  }
  return secrets;
}

/**
 * Redacts credential-shaped text and any explicitly known secret values.
 * Over-redaction is preferred to leaking a provider key into logs.
 */
export function redactSecrets(
  input: string,
  knownSecrets: readonly string[] = getEnvironmentSecrets(),
): string {
  let output = input;
  // Replace known exact values first, longest first so shorter substrings do
  // not leave a fragment of a longer key behind.
  const ordered = [...new Set(knownSecrets.filter((value) => value.length >= 4))]
    .sort((a, b) => b.length - a.length);
  for (const secret of ordered) {
    if (output.includes(secret)) output = output.split(secret).join("[REDACTED]");
  }
  return output
    .replace(BEARER_PATTERN, "$1 [REDACTED]")
    .replace(CREDENTIAL_HEADER_PATTERN, "$1[REDACTED]")
    .replace(KNOWN_KEY_PATTERN, "[REDACTED]");
}

/** Formats an unknown error as a single redacted log-safe string. */
export function redactError(error: unknown, knownSecrets: readonly string[] = getEnvironmentSecrets()): string {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return redactSecrets(message, knownSecrets);
}
