/**
 * Per-provider named credential maps.
 *
 * A provider entry may hold multiple named credentials (for example one per
 * tenant or one per deployment environment). Selection is deterministic and
 * documented:
 *
 *   1. An explicit credential name from the `x-dirgha-credential` request
 *      header (validated as a safe token) wins; an unknown name fails closed.
 *   2. Otherwise the configured `selection` rule applies:
 *      - `tenant`: a credential whose `tenants` list includes the request
 *        tenant, or whose name equals the tenant (exact name preferred);
 *      - `environment`: the credential whose name equals the selected
 *        environment (`credentialEnvironment` / `DIRGHA_GATEWAY_CREDENTIAL_ENV`);
 *      - `default`: `defaultCredential`;
 *      - `tenant-then-environment-then-default` (default): tenant, then
 *        environment, then `defaultCredential`.
 *   3. If no rule selects a credential, or the selected credential's secret is
 *      missing/empty, selection fails closed with a typed error.
 *
 * Secret values are resolved from the referenced environment variable (or an
 * explicit literal) only at selection time and are never placed in error
 * messages, logs, or returned diagnostics — errors name only the provider and
 * credential name.
 */

export type CredentialSelection =
  | "tenant"
  | "environment"
  | "default"
  | "tenant-then-environment-then-default";

export interface NamedCredentialEntry {
  /** Environment variable holding the secret value (preferred). */
  env?: string;
  /** Literal secret value (discouraged; prefer `env`). */
  value?: string;
  /** Tenants allowed to select this credential explicitly or via tenant match. */
  tenants?: string[];
}

export interface ProviderCredentialConfig {
  credentials: Record<string, NamedCredentialEntry>;
  /** Selection rule; defaults to `tenant-then-environment-then-default`. */
  selection?: CredentialSelection;
  /** Credential name used as the default/fallback selection. */
  defaultCredential?: string;
}

export interface CredentialSelectionContext {
  tenant?: string;
  environment?: string;
  /** Explicit credential name from the request header, if any. */
  requested?: string;
  env?: NodeJS.ProcessEnv;
}

export interface ResolvedCredential {
  provider: string;
  credentialName: string;
  /** Resolved secret. Callers must never log or persist this value. */
  secret: string;
}

export type CredentialErrorCode =
  | "invalid_credential_name"
  | "unknown_credential"
  | "credential_not_permitted"
  | "credential_not_configured"
  | "credential_secret_missing";

export class ProviderCredentialError extends Error {
  readonly code: CredentialErrorCode;
  readonly provider: string;
  readonly credentialName?: string;

  constructor(code: CredentialErrorCode, provider: string, message: string, credentialName?: string) {
    super(message);
    this.name = "ProviderCredentialError";
    this.code = code;
    this.provider = provider;
    this.credentialName = credentialName;
  }
}

/** Environment variable carrying provider credential maps as JSON. */
export const PROVIDER_CREDENTIALS_ENV = "DIRGHA_PROVIDER_CREDENTIALS";
/** Environment variable selecting the environment for credential selection. */
export const CREDENTIAL_ENVIRONMENT_ENV = "DIRGHA_GATEWAY_CREDENTIAL_ENV";

const SAFE_CREDENTIAL_NAME = /^[A-Za-z0-9._-]{1,64}$/;
const SELECTIONS: readonly CredentialSelection[] = [
  "tenant",
  "environment",
  "default",
  "tenant-then-environment-then-default",
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseCredentialEntry(raw: unknown, provider: string, name: string): NamedCredentialEntry {
  if (!isPlainObject(raw)) {
    throw new Error(`${PROVIDER_CREDENTIALS_ENV}: credential '${provider}/${name}' must be an object.`);
  }
  const entry: NamedCredentialEntry = {};
  if (raw.env !== undefined) {
    if (typeof raw.env !== "string" || raw.env.trim() === "") {
      throw new Error(`${PROVIDER_CREDENTIALS_ENV}: credential '${provider}/${name}' has an invalid env name.`);
    }
    entry.env = raw.env;
  }
  if (raw.value !== undefined) {
    if (typeof raw.value !== "string" || raw.value === "") {
      throw new Error(`${PROVIDER_CREDENTIALS_ENV}: credential '${provider}/${name}' has an invalid value.`);
    }
    entry.value = raw.value;
  }
  if (entry.env === undefined && entry.value === undefined) {
    throw new Error(`${PROVIDER_CREDENTIALS_ENV}: credential '${provider}/${name}' needs 'env' or 'value'.`);
  }
  if (raw.tenants !== undefined) {
    if (!Array.isArray(raw.tenants) || !raw.tenants.every((tenant) => typeof tenant === "string" && tenant.trim() !== "")) {
      throw new Error(`${PROVIDER_CREDENTIALS_ENV}: credential '${provider}/${name}' has an invalid tenants list.`);
    }
    entry.tenants = [...raw.tenants];
  }
  return entry;
}

function parseProviderCredentialConfig(provider: string, raw: unknown): ProviderCredentialConfig {
  if (!isPlainObject(raw)) {
    throw new Error(`${PROVIDER_CREDENTIALS_ENV}: provider '${provider}' must be an object.`);
  }
  if (!isPlainObject(raw.credentials) || Object.keys(raw.credentials).length === 0) {
    throw new Error(`${PROVIDER_CREDENTIALS_ENV}: provider '${provider}' requires a non-empty 'credentials' map.`);
  }
  const credentials: Record<string, NamedCredentialEntry> = {};
  for (const [name, entry] of Object.entries(raw.credentials)) {
    if (!SAFE_CREDENTIAL_NAME.test(name)) {
      throw new Error(`${PROVIDER_CREDENTIALS_ENV}: credential name '${name}' for provider '${provider}' is invalid.`);
    }
    credentials[name] = parseCredentialEntry(entry, provider, name);
  }
  let selection: CredentialSelection | undefined;
  if (raw.selection !== undefined) {
    if (typeof raw.selection !== "string" || !SELECTIONS.includes(raw.selection as CredentialSelection)) {
      throw new Error(`${PROVIDER_CREDENTIALS_ENV}: provider '${provider}' has an invalid selection rule.`);
    }
    selection = raw.selection as CredentialSelection;
  }
  let defaultCredential: string | undefined;
  if (raw.defaultCredential !== undefined) {
    if (typeof raw.defaultCredential !== "string" || !Object.prototype.hasOwnProperty.call(credentials, raw.defaultCredential)) {
      throw new Error(`${PROVIDER_CREDENTIALS_ENV}: provider '${provider}' defaultCredential names an unknown credential.`);
    }
    defaultCredential = raw.defaultCredential;
  }
  return {
    credentials,
    ...(selection ? { selection } : {}),
    ...(defaultCredential ? { defaultCredential } : {}),
  };
}

/** Validates and normalises a provider credential map configuration. */
export function parseProviderCredentialMaps(raw: unknown): Record<string, ProviderCredentialConfig> {
  if (!isPlainObject(raw)) {
    throw new Error(`${PROVIDER_CREDENTIALS_ENV}: expected an object keyed by provider id.`);
  }
  const result: Record<string, ProviderCredentialConfig> = {};
  for (const [provider, config] of Object.entries(raw)) {
    if (!SAFE_CREDENTIAL_NAME.test(provider)) {
      throw new Error(`${PROVIDER_CREDENTIALS_ENV}: provider id '${provider}' is invalid.`);
    }
    result[provider] = parseProviderCredentialConfig(provider, config);
  }
  return result;
}

/** Parses provider credential maps from the environment; throws on malformed JSON/config. */
export function providerCredentialMapsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, ProviderCredentialConfig> | undefined {
  const raw = env[PROVIDER_CREDENTIALS_ENV];
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${PROVIDER_CREDENTIALS_ENV} is not valid JSON`);
  }
  return parseProviderCredentialMaps(parsed);
}

/** True when at least one configured credential resolves to a non-empty secret. */
export function hasResolvableCredential(
  config: ProviderCredentialConfig | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!config) return false;
  for (const entry of Object.values(config.credentials)) {
    if (entry.env && typeof env[entry.env] === "string" && env[entry.env]!.length > 0) return true;
    if (typeof entry.value === "string" && entry.value.length > 0) return true;
  }
  return false;
}

function tenantAllowed(entry: NamedCredentialEntry, name: string, tenant: string): boolean {
  if (name === tenant) return true;
  return Array.isArray(entry.tenants) && entry.tenants.includes(tenant);
}

function selectByTenant(config: ProviderCredentialConfig, tenant: string | undefined): string | undefined {
  if (!tenant) return undefined;
  if (Object.prototype.hasOwnProperty.call(config.credentials, tenant)) return tenant;
  for (const [name, entry] of Object.entries(config.credentials)) {
    if (tenantAllowed(entry, name, tenant)) return name;
  }
  return undefined;
}

function selectByEnvironment(config: ProviderCredentialConfig, environment: string | undefined): string | undefined {
  if (!environment) return undefined;
  if (Object.prototype.hasOwnProperty.call(config.credentials, environment)) return environment;
  return undefined;
}

function resolveSecret(
  provider: string,
  name: string,
  entry: NamedCredentialEntry,
  env: NodeJS.ProcessEnv,
): string {
  if (entry.env) {
    const value = env[entry.env];
    if (typeof value !== "string" || value.trim() === "") {
      throw new ProviderCredentialError(
        "credential_secret_missing",
        provider,
        `Provider '${provider}' credential '${name}' has no secret in environment variable '${entry.env}'.`,
        name,
      );
    }
    return value;
  }
  if (typeof entry.value === "string" && entry.value !== "") return entry.value;
  throw new ProviderCredentialError(
    "credential_secret_missing",
    provider,
    `Provider '${provider}' credential '${name}' has no secret configured.`,
    name,
  );
}

/**
 * Selects a named credential for a provider and resolves its secret. Fails
 * closed with `ProviderCredentialError` on unknown names, disallowed tenants,
 * missing selection, or missing secrets. Error messages never include secret
 * values.
 */
export function selectProviderCredential(
  provider: string,
  config: ProviderCredentialConfig,
  context: CredentialSelectionContext = {},
): ResolvedCredential {
  const env = context.env ?? process.env;
  const selection = config.selection ?? "tenant-then-environment-then-default";
  let credentialName: string | undefined;

  if (context.requested !== undefined && context.requested.trim() !== "") {
    const requested = context.requested.trim();
    if (!SAFE_CREDENTIAL_NAME.test(requested)) {
      throw new ProviderCredentialError(
        "invalid_credential_name",
        provider,
        `Provider '${provider}' received an invalid credential name.`,
      );
    }
    const entry = config.credentials[requested];
    if (!entry) {
      throw new ProviderCredentialError(
        "unknown_credential",
        provider,
        `Provider '${provider}' has no credential named '${requested}' (fail-closed).`,
        requested,
      );
    }
    if (entry.tenants && entry.tenants.length > 0) {
      const tenant = context.tenant;
      if (!tenant || !entry.tenants.includes(tenant)) {
        throw new ProviderCredentialError(
          "credential_not_permitted",
          provider,
          `Provider '${provider}' credential '${requested}' is not permitted for this tenant.`,
          requested,
        );
      }
    }
    credentialName = requested;
  } else if (selection === "tenant") {
    credentialName = selectByTenant(config, context.tenant);
  } else if (selection === "environment") {
    credentialName = selectByEnvironment(config, context.environment);
  } else if (selection === "default") {
    credentialName = config.defaultCredential;
  } else {
    credentialName =
      selectByTenant(config, context.tenant) ??
      selectByEnvironment(config, context.environment) ??
      config.defaultCredential;
  }

  if (!credentialName) {
    throw new ProviderCredentialError(
      "credential_not_configured",
      provider,
      `Provider '${provider}' has no credential matching the selection rule (fail-closed).`,
    );
  }
  const entry = config.credentials[credentialName];
  if (!entry) {
    throw new ProviderCredentialError(
      "unknown_credential",
      provider,
      `Provider '${provider}' selected credential '${credentialName}' is not configured (fail-closed).`,
      credentialName,
    );
  }
  const secret = resolveSecret(provider, credentialName, entry, env);
  return { provider, credentialName, secret };
}
