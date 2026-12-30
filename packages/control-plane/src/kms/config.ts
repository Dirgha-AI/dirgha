/**
 * KMS/HSM envelope-key configuration.
 *
 * The root key-encryption key (KEK) lives in a KMS/HSM; the control plane's
 * AES-256-GCM master key is stored wrapped by that KEK and unwrapped once at
 * startup. Workspace Ed25519 signing keys stay sealed under the master key, so
 * every existing signing path keeps working while the root of trust never sits
 * in plaintext in the environment.
 *
 * Off unless `DIRGHA_KMS_PROVIDER=aws-kms` is set. An incomplete KMS
 * configuration is a startup refusal, never a silent fall back to the
 * plaintext `DIRGHA_MASTER_KEY` path: a deployment that sets the provider but
 * no wrapped ciphertext must also set `DIRGHA_KMS_ALLOW_PLAINTEXT=1` to run
 * on the plaintext environment key, and the startup banner says so.
 */

export interface KmsConfig {
  provider: "aws-kms";
  /** KMS API endpoint, e.g. `https://kms.us-east-1.amazonaws.com` or a local proxy. */
  endpoint: string;
  region: string;
  /** Symmetric CMK id, key id or ARN used to wrap/unwrap the master key. */
  keyId: string;
  /** Base64 ciphertext blob of the KMS-wrapped master key. */
  wrappedMasterKey: string | null;
  /** Explicit opt-in to run on the plaintext `DIRGHA_MASTER_KEY` when no wrapped ciphertext is set. */
  allowPlaintextFallback: boolean;
  accessKeyId: string | null;
  secretAccessKey: string | null;
  sessionToken: string | null;
  timeoutMs: number;
}

export const DEFAULT_KMS_TIMEOUT_MS = 5_000;

function trimmed(value: string | undefined): string | null {
  const out = value?.trim();
  return out ? out : null;
}

/**
 * Parse KMS settings from the environment. Returns `undefined` when no KMS
 * provider is configured. Throws on an unknown provider or a missing endpoint
 * or key id so a half-configured deployment fails closed at boot.
 */
export function loadKmsConfig(env: NodeJS.ProcessEnv): KmsConfig | undefined {
  const provider = trimmed(env.DIRGHA_KMS_PROVIDER);
  const wrappedMasterKey = trimmed(env.DIRGHA_MASTER_KEY_CIPHERTEXT);
  if (!provider) {
    if (wrappedMasterKey) {
      throw new Error("DIRGHA_MASTER_KEY_CIPHERTEXT requires DIRGHA_KMS_PROVIDER=aws-kms");
    }
    return undefined;
  }
  if (provider !== "aws-kms") {
    throw new Error(`DIRGHA_KMS_PROVIDER must be "aws-kms", got ${JSON.stringify(provider)}`);
  }
  const endpoint = trimmed(env.DIRGHA_KMS_ENDPOINT);
  const keyId = trimmed(env.DIRGHA_KMS_KEY_ID);
  if (!endpoint) throw new Error("DIRGHA_KMS_ENDPOINT is required when DIRGHA_KMS_PROVIDER=aws-kms");
  if (!keyId) throw new Error("DIRGHA_KMS_KEY_ID is required when DIRGHA_KMS_PROVIDER=aws-kms");
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new Error(`DIRGHA_KMS_ENDPOINT must be a valid URL, got ${JSON.stringify(endpoint)}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("DIRGHA_KMS_ENDPOINT must use http or https");
  }
  // The Decrypt response carries the plaintext master key. Plain http is only
  // allowed to loopback for local proxies and tests; nothing else may silently
  // downgrade the transport of the root secret.
  if (
    parsed.protocol === "http:" &&
    !["127.0.0.1", "localhost", "::1", "[::1]"].includes(parsed.hostname)
  ) {
    throw new Error("DIRGHA_KMS_ENDPOINT must use https (plain http is allowed only for loopback)");
  }
  const timeoutRaw = trimmed(env.DIRGHA_KMS_TIMEOUT_MS);
  let timeoutMs = DEFAULT_KMS_TIMEOUT_MS;
  if (timeoutRaw) {
    const parsedTimeout = Number(timeoutRaw);
    if (!Number.isInteger(parsedTimeout) || parsedTimeout < 100 || parsedTimeout > 60_000) {
      throw new Error("DIRGHA_KMS_TIMEOUT_MS must be an integer between 100 and 60000");
    }
    timeoutMs = parsedTimeout;
  }
  const accessKeyId = trimmed(env.DIRGHA_KMS_ACCESS_KEY_ID);
  const secretAccessKey = trimmed(env.DIRGHA_KMS_SECRET_ACCESS_KEY);
  if ((accessKeyId === null) !== (secretAccessKey === null)) {
    throw new Error("DIRGHA_KMS_ACCESS_KEY_ID and DIRGHA_KMS_SECRET_ACCESS_KEY must be set together");
  }
  const allowPlaintextRaw = trimmed(env.DIRGHA_KMS_ALLOW_PLAINTEXT);
  if (allowPlaintextRaw !== null && allowPlaintextRaw !== "1" && allowPlaintextRaw !== "true") {
    throw new Error("DIRGHA_KMS_ALLOW_PLAINTEXT must be 1 or true when set");
  }
  return {
    provider: "aws-kms",
    endpoint: parsed.toString().replace(/\/+$/, ""),
    region: trimmed(env.DIRGHA_KMS_REGION) ?? "us-east-1",
    keyId,
    wrappedMasterKey,
    allowPlaintextFallback: allowPlaintextRaw !== null,
    accessKeyId,
    secretAccessKey,
    sessionToken: trimmed(env.DIRGHA_KMS_SESSION_TOKEN),
    timeoutMs,
  };
}
