/**
 * The single definition of Arniko scan profiles for Dirgha.
 *
 * Every surface that runs or requests a scan resolves its scanner/tool set
 * here instead of hardcoding its own list:
 *
 * - CLI `dirgha scan` (local execution) uses the `local` profile.
 * - The HTTP integration client (external Arniko service) uses the
 *   `service` profile, which mirrors the service's own default tool list
 *   (`DEFAULT_TOOLS` in the service's API routes).
 * - The module adapter consumes findings documents produced from either
 *   profile and validates them; it executes nothing itself.
 *
 * The two profiles differ because the transports differ (binaries that can
 * run on this host vs. tools registered inside the external service). What
 * is unified is the definition site: a surface never invents a third list.
 *
 * Audit note (10 Dec 2026, lane L4): before this file the surfaces had
 * diverged silently — CLI/bridge defaulted to 3 external binaries, the
 * HTTP client defaulted to 2 different tools, and the runtime hooks ran
 * the built-in scanner alone. No 7-scanner set exists in this repo.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createRequire } from "node:module";

/** Version of the `arniko` module manifest (stack preset pins `^0.3.0`). */
export const ARNIKO_MODULE_VERSION = "0.3.0" as const;

/** Scanners executable locally by the module's local scan engine. */
export type ArnikoLocalScannerName =
  | "gitleaks"
  | "semgrep"
  | "trivy"
  | "dirgha-builtin-secrets";

export const ARNIKO_LOCAL_SCANNERS: readonly ArnikoLocalScannerName[] = Object.freeze([
  "dirgha-builtin-secrets",
  "gitleaks",
  "semgrep",
  "trivy",
] as const);

export function isArnikoLocalScanner(value: unknown): value is ArnikoLocalScannerName {
  return (
    value === "gitleaks" ||
    value === "semgrep" ||
    value === "trivy" ||
    value === "dirgha-builtin-secrets"
  );
}

export interface ArnikoLocalScanProfile {
  readonly name: "local";
  readonly transport: "local-cli";
  readonly scanners: readonly ArnikoLocalScannerName[];
}

export interface ArnikoServiceScanProfile {
  readonly name: "service";
  readonly transport: "http-service";
  /** Tool names registered by the external Arniko service. */
  readonly tools: readonly string[];
}

export type ArnikoScanProfile = ArnikoLocalScanProfile | ArnikoServiceScanProfile;

export const ARNIKO_SCAN_PROFILES: {
  readonly local: ArnikoLocalScanProfile;
  readonly service: ArnikoServiceScanProfile;
} = Object.freeze({
  local: Object.freeze({
    name: "local",
    transport: "local-cli",
    scanners: ARNIKO_LOCAL_SCANNERS,
  } as ArnikoLocalScanProfile),
  service: Object.freeze({
    name: "service",
    transport: "http-service",
    tools: Object.freeze(["opengrep", "trufflehog", "trivy", "bandit", "betterleaks"]),
  } as ArnikoServiceScanProfile),
});

export const DEFAULT_ARNIKO_SCAN_PROFILE_NAME = "local" as const;

/** Resolve a named profile, or null when the name is unknown. */
export function resolveArnikoScanProfile(name?: string): ArnikoScanProfile | null {
  const key = (name ?? DEFAULT_ARNIKO_SCAN_PROFILE_NAME).trim().toLowerCase();
  if (key === "local") return ARNIKO_SCAN_PROFILES.local;
  if (key === "service") return ARNIKO_SCAN_PROFILES.service;
  return null;
}

/**
 * Version of the installed `@dirgha/code` package, read from its manifest.
 * The built-in secret scanner ships inside this package, so its version is
 * the package version. Reading the manifest (the pattern `bin/dirgha.mjs`
 * and the CLI use) keeps the recorded version from drifting per release;
 * the previous SARIF exporter hardcoded a stale `2.1.2`.
 */
export function dirghaPackageVersion(): string {
  try {
    const req = createRequire(import.meta.url);
    const pkg = req("../../../package.json") as { version?: unknown };
    if (typeof pkg.version === "string" && pkg.version.trim().length > 0) {
      return pkg.version;
    }
  } catch {
    // Fall through to the explicit unknown marker; the version doctor
    // reports this as drift instead of letting it pass silently.
  }
  return "0.0.0-unknown";
}

/** Version recorded for the in-process `dirgha-builtin-secrets` scanner. */
export const ARNIKO_BUILTIN_SCANNER_VERSION: string = dirghaPackageVersion();

export interface ArnikoVersionObservation {
  /** Observed `@dirgha/code` package version; defaults to the live manifest. */
  readonly packageVersion?: string;
  /** Observed arniko module manifest version; defaults to {@link ARNIKO_MODULE_VERSION}. */
  readonly moduleVersion?: string;
  /** Observed built-in scanner version; defaults to {@link ARNIKO_BUILTIN_SCANNER_VERSION}. */
  readonly builtinScannerVersion?: string;
  /** Observed SARIF driver version, when a surface emits one. */
  readonly sarifDriverVersion?: string;
  /**
   * Stack preset constraint for arniko (e.g. `"^0.3.0"`, or `"none"` when
   * the preset disables the module). `"none"` is a disabled sentinel, not
   * drift.
   */
  readonly stackPresetVersion?: string;
}

export interface ArnikoVersionAudit {
  readonly ok: boolean;
  readonly drifts: readonly string[];
}

/**
 * Version doctor for the arniko module. Pure: callers pass what each
 * surface actually claims, and every source that disagrees with the single
 * definition in this file is named. Aligned observations produce zero
 * drifts.
 */
export function auditArnikoVersionDrift(
  observed: ArnikoVersionObservation = {},
): ArnikoVersionAudit {
  const drifts: string[] = [];
  const packageVersion = observed.packageVersion ?? dirghaPackageVersion();
  const moduleVersion = observed.moduleVersion ?? ARNIKO_MODULE_VERSION;
  const builtinScannerVersion =
    observed.builtinScannerVersion ?? ARNIKO_BUILTIN_SCANNER_VERSION;

  if (!moduleVersion || moduleVersion === "0.0.0-unknown") {
    drifts.push(`arniko module version is missing or unknown (observed: ${moduleVersion ?? "undefined"})`);
  } else if (moduleVersion !== ARNIKO_MODULE_VERSION) {
    drifts.push(
      `arniko module manifest version ${moduleVersion} differs from ARNIKO_MODULE_VERSION ${ARNIKO_MODULE_VERSION}`,
    );
  }

  if (!builtinScannerVersion || builtinScannerVersion === "0.0.0-unknown") {
    drifts.push(
      `dirgha-builtin-secrets scanner version is unknown (observed: ${builtinScannerVersion ?? "undefined"}); ` +
        "a completed built-in scan must record the package version",
    );
  } else if (packageVersion !== "0.0.0-unknown" && builtinScannerVersion !== packageVersion) {
    drifts.push(
      `dirgha-builtin-secrets scanner version ${builtinScannerVersion} differs from package version ${packageVersion}`,
    );
  }

  if (
    observed.sarifDriverVersion !== undefined &&
    observed.sarifDriverVersion !== packageVersion
  ) {
    drifts.push(
      `SARIF driver version ${observed.sarifDriverVersion} differs from package version ${packageVersion}`,
    );
  }

  const preset = observed.stackPresetVersion;
  if (preset !== undefined && preset !== "none") {
    const base = preset.trim().replace(/^[\^~>=<\s]+/, "");
    if (base !== ARNIKO_MODULE_VERSION) {
      drifts.push(
        `stack preset arniko constraint "${preset}" pins ${base || "(empty)"}, ` +
          `not ARNIKO_MODULE_VERSION ${ARNIKO_MODULE_VERSION}`,
      );
    }
  }

  return { ok: drifts.length === 0, drifts };
}
