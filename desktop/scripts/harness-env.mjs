/**
 * Node-script twin of `e2e/harnessEnv.ts` for the E2E orchestration scripts.
 * Harness-owned variables use the current `DIRGHA_*` prefix only; the
 * deprecated legacy harness spellings were removed in DESK-34.
 */

export const HARNESS_ENV_NAMES = Object.freeze([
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
]);

const KNOWN_NAMES = new Set(HARNESS_ENV_NAMES);

export function readHarnessEnv(name, env = process.env) {
  if (!KNOWN_NAMES.has(name)) {
    throw new Error(`unknown harness env name: ${name}`);
  }
  return env[name]?.trim() || undefined;
}
