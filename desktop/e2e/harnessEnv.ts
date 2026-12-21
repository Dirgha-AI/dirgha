/**
 * E2E harness environment names (DESK-34).
 *
 * Harness-owned variables now use the current `DIRGHA_*` prefix. Every lookup
 * prefers the current name and falls back to the deprecated legacy
 * `DEEPCODE_*` spelling so existing local scripts and CI secrets keep working
 * during the cutover; new scripts must set the `DIRGHA_*` names only.
 *
 * The runtime home/database variables handed to the app under test
 * (`DEEPCODE_HOME`, `DEEPCODE_SESSIONS_DIR`, `DEEPCODE_DATABASE_PATH`,
 * `DEEPCODE_APP_SERVER_PATH`) are the upstream app-server contract, not
 * harness configuration, and are intentionally unchanged.
 */

export const HARNESS_ENV_ALIASES = {
  DIRGHA_TEST_PYTHON: "DEEPCODE_TEST_PYTHON",
  DIRGHA_WEB_LIVE: "DEEPCODE_WEB_LIVE",
  DIRGHA_WEB_PACKAGE_DIR: "DEEPCODE_WEB_PACKAGE_DIR",
  DIRGHA_WEB_BINARY: "DEEPCODE_WEB_BINARY",
  DIRGHA_CHROME_PATH: "DEEPCODE_CHROME_PATH",
  DIRGHA_NATIVE_RESULTS_JSON: "DEEPCODE_NATIVE_RESULTS_JSON",
  DIRGHA_NATIVE_DRIVER_URL: "DEEPCODE_NATIVE_DRIVER_URL",
  DIRGHA_NATIVE_APP_BINARY: "DEEPCODE_NATIVE_APP_BINARY",
  DIRGHA_NATIVE_STUB_STATE: "DEEPCODE_NATIVE_STUB_STATE",
  DIRGHA_NATIVE_WORKSPACE: "DEEPCODE_NATIVE_WORKSPACE",
  DIRGHA_NATIVE_STUB_WORKSPACE: "DEEPCODE_NATIVE_STUB_WORKSPACE",
  DIRGHA_NATIVE_STUB_ARTIFACT_DIR: "DEEPCODE_NATIVE_STUB_ARTIFACT_DIR",
  DIRGHA_NATIVE_STUB_REQUEST_LOG: "DEEPCODE_NATIVE_STUB_REQUEST_LOG",
  DIRGHA_PYTHON: "DEEPCODE_PYTHON",
  DIRGHA_SIDECAR_BOOTSTRAP_PYTHON: "DEEPCODE_SIDECAR_BOOTSTRAP_PYTHON",
  DIRGHA_SIDECAR_PYTHON: "DEEPCODE_SIDECAR_PYTHON",
  DIRGHA_TARGET_TRIPLE: "DEEPCODE_TARGET_TRIPLE",
} as const;

export type HarnessEnvName = keyof typeof HARNESS_ENV_ALIASES;

export function harnessEnv(
  name: HarnessEnvName,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const current = env[name]?.trim();
  if (current) return current;
  const legacy = env[HARNESS_ENV_ALIASES[name]]?.trim();
  return legacy || undefined;
}

export function requiredHarnessEnv(
  name: HarnessEnvName,
  env: Record<string, string | undefined> = process.env,
  hint?: string,
): string {
  const value = harnessEnv(name, env);
  if (!value) {
    throw new Error(`${name} is required${hint ? `; ${hint}` : ""}`);
  }
  return value;
}
