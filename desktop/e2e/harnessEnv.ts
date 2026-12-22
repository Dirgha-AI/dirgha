/**
 * E2E harness environment names (DESK-34).
 *
 * Harness-owned variables use the current `DIRGHA_*` prefix only. The
 * deprecated legacy harness spellings were removed in DESK-34; setting a
 * legacy name has no effect and is rejected by the guard test in
 * `src/harnessEnv.test.ts`. See docs/release/desktop-task-manager.md.
 *
 * The runtime home/sessions variables handed to the app under test
 * (`DEEPCODE_HOME`, `DEEPCODE_SESSIONS_DIR`) are the vendored upstream
 * app-server contract, not harness configuration, and are intentionally not
 * renamed: `app_server/_upstream/core/config.py` resolves its home from
 * `DEEPCODE_HOME` and `app_server/_upstream/core/sessions/store.py` honours
 * `DEEPCODE_SESSIONS_DIR`.
 */

export const HARNESS_ENV_NAMES = [
  "DIRGHA_TEST_PYTHON",
  "DIRGHA_WEB_LIVE",
  "DIRGHA_WEB_PACKAGE_DIR",
  "DIRGHA_WEB_BINARY",
  "DIRGHA_CHROME_PATH",
  "DIRGHA_NATIVE_RESULTS_JSON",
  "DIRGHA_NATIVE_DRIVER_URL",
  "DIRGHA_NATIVE_APP_BINARY",
  "DIRGHA_NATIVE_STUB_STATE",
  "DIRGHA_NATIVE_WORKSPACE",
  "DIRGHA_NATIVE_STUB_WORKSPACE",
  "DIRGHA_NATIVE_STUB_ARTIFACT_DIR",
  "DIRGHA_NATIVE_STUB_REQUEST_LOG",
  "DIRGHA_PYTHON",
  "DIRGHA_SIDECAR_BOOTSTRAP_PYTHON",
  "DIRGHA_SIDECAR_PYTHON",
  "DIRGHA_TARGET_TRIPLE",
] as const;

export type HarnessEnvName = (typeof HARNESS_ENV_NAMES)[number];

export function harnessEnv(
  name: HarnessEnvName,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  return env[name]?.trim() || undefined;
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
