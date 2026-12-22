import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  HARNESS_ENV_NAMES,
  harnessEnv,
  requiredHarnessEnv,
} from "../e2e/harnessEnv";

function desktopRoot(): string {
  try {
    const url = new URL("../", import.meta.url);
    if (url.protocol === "file:") return fileURLToPath(url);
  } catch {
    // jsdom may give import.meta.url a non-file scheme.
  }
  return process.cwd().endsWith("desktop")
    ? process.cwd()
    : resolve(process.cwd(), "desktop");
}

function read(relativeToDesktop: string): string {
  return readFileSync(resolve(desktopRoot(), relativeToDesktop), "utf8");
}

function quotedNames(source: string): string[] {
  return [...new Set([...source.matchAll(/"(DIRGHA_[A-Z0-9_]+)"/g)].map((m) => m[1]))];
}

// The only `DEEPCODE_` names allowed to survive in desktop tooling: the
// vendored upstream app-server reads them directly, so renaming them would
// silently move the runtime home (and its sessions) without any error.
const RUNTIME_CONTRACT = new Set(["DEEPCODE_HOME", "DEEPCODE_SESSIONS_DIR"]);

const HARNESS_FILES = [
  "e2e/harnessEnv.ts",
  "e2e/web.spec.ts",
  "e2e/native.spec.ts",
  "e2e/nativeHarness.ts",
  "playwright.config.ts",
  "scripts/harness-env.mjs",
  "scripts/harness_env.py",
  "scripts/run-native-e2e.mjs",
  "scripts/run-python.mjs",
  "scripts/prepare-sidecar.mjs",
  "scripts/build-sidecar.py",
  "scripts/setup-sidecar-env.py",
  "scripts/measure-sidecar-start.mjs",
  "src-tauri/src/sidecar.rs",
];

const EXPECTED_CURRENT_NAMES: Record<string, string[]> = {
  "e2e/web.spec.ts": [
    "DIRGHA_TEST_PYTHON",
    "DIRGHA_WEB_LIVE",
    "DIRGHA_WEB_PACKAGE_DIR",
    "DIRGHA_WEB_BINARY",
  ],
  "e2e/native.spec.ts": ["DIRGHA_NATIVE_DRIVER_URL", "DIRGHA_NATIVE_APP_BINARY"],
  "e2e/nativeHarness.ts": [
    "DIRGHA_NATIVE_STUB_WORKSPACE",
    "DIRGHA_NATIVE_STUB_REQUEST_LOG",
  ],
  "playwright.config.ts": ["DIRGHA_NATIVE_RESULTS_JSON", "DIRGHA_CHROME_PATH"],
  "scripts/run-native-e2e.mjs": [
    "DIRGHA_NATIVE_DRIVER_URL",
    "DIRGHA_NATIVE_STUB_REQUEST_LOG",
    "DIRGHA_APP_SERVER_PATH",
    "DIRGHA_DATABASE_PATH",
  ],
  "scripts/run-python.mjs": ["DIRGHA_PYTHON"],
  "scripts/prepare-sidecar.mjs": ["DIRGHA_SIDECAR_BOOTSTRAP_PYTHON"],
  "scripts/build-sidecar.py": ["DIRGHA_SIDECAR_PYTHON", "DIRGHA_TARGET_TRIPLE"],
  "scripts/setup-sidecar-env.py": ["DIRGHA_SIDECAR_BOOTSTRAP_PYTHON"],
  "scripts/measure-sidecar-start.mjs": [
    "DIRGHA_APP_SERVER_PATH",
    "DIRGHA_DATABASE_PATH",
    "DIRGHA_SIDECAR_PYTHON",
    "DIRGHA_SIDECAR_BOOTSTRAP_PYTHON",
  ],
  "src-tauri/src/sidecar.rs": [
    "DIRGHA_APP_SERVER_PATH",
    "DIRGHA_DATABASE_PATH",
  ],
};

describe("e2e harness environment names", () => {
  it("reads the current prefix and ignores the removed legacy prefix", () => {
    expect(
      harnessEnv("DIRGHA_NATIVE_STUB_STATE", {
        DIRGHA_NATIVE_STUB_STATE: "/current/state.json",
        DEEPCODE_NATIVE_STUB_STATE: "/legacy/state.json",
      }),
    ).toBe("/current/state.json");
    expect(harnessEnv("DIRGHA_WEB_LIVE", { DEEPCODE_WEB_LIVE: "1" })).toBeUndefined();
    expect(
      harnessEnv("DIRGHA_TEST_PYTHON", { DEEPCODE_TEST_PYTHON: " /py " }),
    ).toBeUndefined();
    expect(harnessEnv("DIRGHA_TEST_PYTHON", { DIRGHA_TEST_PYTHON: " /py " })).toBe(
      "/py",
    );
    expect(harnessEnv("DIRGHA_TEST_PYTHON", { DIRGHA_TEST_PYTHON: "  " })).toBeUndefined();
    expect(harnessEnv("DIRGHA_TEST_PYTHON", {})).toBeUndefined();
  });

  it("requiredHarnessEnv names the current variable in its error", () => {
    expect(
      requiredHarnessEnv("DIRGHA_NATIVE_DRIVER_URL", {
        DIRGHA_NATIVE_DRIVER_URL: "http://x",
        DEEPCODE_NATIVE_DRIVER_URL: "http://legacy",
      }),
    ).toBe("http://x");
    expect(() =>
      requiredHarnessEnv("DIRGHA_NATIVE_DRIVER_URL", { DEEPCODE_NATIVE_DRIVER_URL: "http://x" }),
    ).toThrow("DIRGHA_NATIVE_DRIVER_URL is required");
    expect(() =>
      requiredHarnessEnv("DIRGHA_NATIVE_DRIVER_URL", {}, "run the harness"),
    ).toThrow("DIRGHA_NATIVE_DRIVER_URL is required; run the harness");
  });

  it("keeps the TypeScript, Node-script and Python name lists in sync", () => {
    const expected = [...HARNESS_ENV_NAMES];
    expect(quotedNames(read("scripts/harness-env.mjs"))).toEqual(expected);
    expect(quotedNames(read("scripts/harness_env.py"))).toEqual(expected);
  });

  it("leaves no legacy harness name in desktop tooling", () => {
    for (const file of HARNESS_FILES) {
      const source = read(file);
      const legacy = [...new Set(source.matchAll(/DEEPCODE_[A-Z0-9_]+/g))]
        .map((match) => match[0])
        .filter((name) => !RUNTIME_CONTRACT.has(name));
      expect(legacy, `${file} still uses a removed legacy env name`).toEqual([]);
      for (const current of EXPECTED_CURRENT_NAMES[file] ?? []) {
        expect(source, `${file} should read ${current}`).toContain(current);
      }
    }
  });

  it("keeps the vendored runtime home contract documented as not harness config", () => {
    const shim = read("e2e/harnessEnv.ts");
    for (const runtimeName of RUNTIME_CONTRACT) {
      expect(shim).toContain(runtimeName);
    }
    expect(read("scripts/build-sidecar.py")).toContain("DEEPCODE_HOME");
    expect(read("scripts/run-native-e2e.mjs")).toContain("DEEPCODE_HOME");
  });
});
