/**
 * MASVS-oriented mobile checklist with automated checks where the evidence is
 * machine-readable. Checks without evidence are `manual`, never a silent pass.
 *
 * Automated: secrets in logs/localStorage, secure-storage backend, certificate
 * pin policy + rotation drill, cleartext/mixed content, WebView navigation
 * allowlist, WebView debugging, privacy-screen support, crash-free gate.
 * Manual: remote-content architecture, passkey/approval step-up on a device.
 */

import type { RotationDrillReport } from "../security/cert-pinning";
import { validatePinPolicy, type PinPolicyConfig } from "../security/cert-pinning";
import {
  isSecureStorageKind,
  SENSITIVE_STORAGE_KEY_PATTERN,
} from "../security/secure-storage";
import {
  summarizeNavigationPolicy,
  type NavigationPolicy,
} from "../security/webview-navigation";
import type { IosCapabilityGate } from "../platform/ios-capability-gate";
import type { CrashFreeGateResult } from "../observability/crash-free";

export interface HardeningConfig {
  readonly debug: boolean;
  readonly cleartext: boolean;
  readonly mixedContent: boolean;
  readonly navigation: NavigationPolicy;
  readonly pinning: PinPolicyConfig;
  readonly secureStorageKind: string | null;
  readonly privacyScreenSupported: boolean;
  /** Set when the WebView still loads a remote origin instead of a bundled build. */
  readonly remoteServerUrl?: string | null;
}

export interface MasvsEvidence {
  readonly config: HardeningConfig;
  readonly logs?: readonly string[];
  readonly localStorage?: Readonly<Record<string, string>>;
  readonly iosGate?: IosCapabilityGate;
  readonly crashFree?: CrashFreeGateResult;
  readonly rotationDrill?: RotationDrillReport;
}

export type MasvsCategory =
  | "STORAGE"
  | "CRYPTO"
  | "AUTH"
  | "NETWORK"
  | "PLATFORM"
  | "CODE"
  | "RESILIENCE"
  | "PRIVACY";

export type MasvsStatus = "pass" | "fail" | "manual" | "not-applicable";

export interface MasvsFinding {
  readonly id: string;
  readonly category: MasvsCategory;
  readonly title: string;
  readonly status: MasvsStatus;
  readonly automated: boolean;
  readonly detail: string;
  readonly remediation?: string;
}

export interface MasvsReport {
  readonly findings: readonly MasvsFinding[];
  readonly automatedPassed: number;
  readonly automatedFailed: number;
  readonly manual: number;
  readonly notApplicable: number;
  readonly gate: "pass" | "fail" | "manual-review";
  readonly passed: boolean;
}

export type SecretKind =
  | "private-key"
  | "jwt"
  | "bearer-token"
  | "provider-key"
  | "credential-assignment"
  | "sensitive-key";

export interface SecretExposure {
  readonly kind: SecretKind;
  readonly source: "log" | "local-storage";
  /** Log line number (1-based) or storage key. */
  readonly location: string;
}

const REDACTION_MARKER = /\[redacted\]|<redacted>|\*{3,}|\u2022{2,}/gi;

const SECRET_PATTERNS: ReadonlyArray<{
  kind: SecretKind;
  pattern: RegExp;
}> = [
  {
    kind: "private-key",
    pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/,
  },
  {
    kind: "jwt",
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  },
  {
    kind: "bearer-token",
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i,
  },
  {
    kind: "provider-key",
    pattern:
      /\b(?:sk|pk|ghp|gho|ghs|github_pat|xox[abprs])[-_][A-Za-z0-9_]{12,}\b/,
  },
  {
    kind: "credential-assignment",
    pattern:
      /\b(?:api[_-]?key|secret|token|password|passwd|authorization|credential)\b\s*[:=]\s*["']?[A-Za-z0-9_./+=-]{8,}/i,
  },
];

/** Returns secret kinds found in one line, ignoring redacted placeholders. */
export function scanTextForSecrets(text: string): SecretKind[] {
  const sanitized = text.replace(REDACTION_MARKER, "");
  const kinds: SecretKind[] = [];
  for (const { kind, pattern } of SECRET_PATTERNS) {
    if (pattern.test(sanitized) && !kinds.includes(kind)) {
      kinds.push(kind);
    }
  }
  return kinds;
}

export function findLogExposures(
  lines: readonly string[],
): SecretExposure[] {
  const exposures: SecretExposure[] = [];
  lines.forEach((line, index) => {
    for (const kind of scanTextForSecrets(line)) {
      exposures.push({ kind, source: "log", location: `line ${index + 1}` });
    }
  });
  return exposures;
}

export function findStorageExposures(
  entries: Readonly<Record<string, string>>,
): SecretExposure[] {
  const exposures: SecretExposure[] = [];
  for (const [key, value] of Object.entries(entries)) {
    if (
      SENSITIVE_STORAGE_KEY_PATTERN.test(key) &&
      value.trim().length > 0
    ) {
      exposures.push({
        kind: "sensitive-key",
        source: "local-storage",
        location: key,
      });
      continue;
    }
    for (const kind of scanTextForSecrets(value)) {
      exposures.push({ kind, source: "local-storage", location: key });
    }
  }
  return exposures;
}

function finding(
  id: string,
  category: MasvsCategory,
  title: string,
  status: MasvsStatus,
  automated: boolean,
  detail: string,
  remediation?: string,
): MasvsFinding {
  return { id, category, title, status, automated, detail, remediation };
}

export function runMasvsChecks(evidence: MasvsEvidence): MasvsReport {
  const { config } = evidence;
  const findings: MasvsFinding[] = [];

  const storageEntries = evidence.localStorage ?? {};
  const storageExposures = findStorageExposures(storageEntries);
  findings.push(
    finding(
      "MASVS-STORAGE-1",
      "STORAGE",
      "No secrets in web storage",
      storageExposures.length === 0 ? "pass" : "fail",
      true,
      storageExposures.length === 0
        ? `No secrets across ${Object.keys(storageEntries).length} localStorage entries`
        : `${storageExposures.length} exposure(s): ${storageExposures
            .map((exposure) => `${exposure.kind}@${exposure.location}`)
            .join(", ")}`,
      "Keep tokens in Keychain/Keystore, never localStorage or Preferences",
    ),
  );

  findings.push(
    finding(
      "MASVS-STORAGE-2",
      "STORAGE",
      "Credentials use platform secure storage",
      isSecureStorageKind(config.secureStorageKind) ? "pass" : "fail",
      true,
      config.secureStorageKind === null
        ? "No secure storage backend is installed"
        : `Backend: ${config.secureStorageKind}`,
      "Install a Keychain/Keystore-backed secure storage adapter",
    ),
  );

  const pinValidation = validatePinPolicy(config.pinning);
  findings.push(
    finding(
      "MASVS-CRYPTO-1",
      "CRYPTO",
      "Certificate pinning with primary and backup pins",
      pinValidation.valid ? "pass" : "fail",
      true,
      pinValidation.valid
        ? `${config.pinning.pins.length} pins configured for ${config.pinning.host}`
        : pinValidation.errors.join("; "),
      "Configure at least two SPKI pins (primary + backup) and fail closed",
    ),
  );

  if (evidence.rotationDrill === undefined) {
    findings.push(
      finding(
        "MASVS-CRYPTO-2",
        "CRYPTO",
        "Pin rotation drill",
        "manual",
        false,
        "No rotation drill report supplied",
        "Run runPinRotationDrill with the current and next pin sets",
      ),
    );
  } else {
    findings.push(
      finding(
        "MASVS-CRYPTO-2",
        "CRYPTO",
        "Pin rotation drill",
        evidence.rotationDrill.passed ? "pass" : "fail",
        true,
        evidence.rotationDrill.passed
          ? "Overlap window accepts old and new chains; unknown chains are rejected"
          : evidence.rotationDrill.steps
              .filter((step) => !step.passed)
              .map((step) => `${step.name}: ${step.detail}`)
              .join("; "),
      ),
    );
  }

  findings.push(
    finding(
      "MASVS-NETWORK-1",
      "NETWORK",
      "Cleartext and mixed content disabled",
      !config.cleartext && !config.mixedContent ? "pass" : "fail",
      true,
      !config.cleartext && !config.mixedContent
        ? "HTTPS only"
        : `cleartext=${String(config.cleartext)}, mixedContent=${String(config.mixedContent)}`,
      "Set server.cleartext=false and android.allowMixedContent=false",
    ),
  );

  // An empty allowlist denies every remote origin in the WebView (Capacitor
  // opens unlisted hosts in the system browser), which is stricter than
  // allowlisting the app's own origin, so it satisfies the control.
  const navigationPolicy = summarizeNavigationPolicy(config.navigation);
  findings.push(
    finding(
      "MASVS-NETWORK-2",
      "NETWORK",
      "WebView navigation allowlist",
      navigationPolicy.valid ? "pass" : "fail",
      true,
      !navigationPolicy.valid
        ? navigationPolicy.errors.join("; ")
        : navigationPolicy.allowsRemoteNavigation
          ? `${config.navigation.allowedOrigins.length} origin(s) allowlisted`
          : "No remote origin allowlisted: in-WebView navigation is denied and external links open in the system browser",
      "Keep the allowlist empty or list explicit HTTPS origins; no wildcards, no cleartext",
    ),
  );

  if (config.remoteServerUrl === undefined || config.remoteServerUrl === null) {
    findings.push(
      finding(
        "MASVS-PLATFORM-1",
        "PLATFORM",
        "WebView serves a bundled build",
        "pass",
        true,
        "No remote server URL configured",
      ),
    );
  } else {
    findings.push(
      finding(
        "MASVS-PLATFORM-1",
        "PLATFORM",
        "WebView serves a bundled build",
        "manual",
        false,
        `WebView loads remote content from ${config.remoteServerUrl}`,
        "Bundle the web build into webDir; keep server.url for development only",
      ),
    );
  }

  findings.push(
    finding(
      "MASVS-CODE-1",
      "CODE",
      "WebView debugging disabled",
      config.debug ? "fail" : "pass",
      true,
      config.debug
        ? "android.webContentsDebuggingEnabled is true"
        : "WebView debugging is off",
      "Set android.webContentsDebuggingEnabled=false in release",
    ),
  );

  findings.push(
    finding(
      "MASVS-PLATFORM-2",
      "PLATFORM",
      "Privacy screen on background/inactive",
      config.privacyScreenSupported ? "pass" : "fail",
      true,
      config.privacyScreenSupported
        ? "Native privacy-screen adapter is available"
        : "No native privacy-screen adapter is installed",
      "Install a privacy-screen adapter and blur on inactive/background",
    ),
  );

  const logLines = evidence.logs ?? [];
  const logExposures = findLogExposures(logLines);
  findings.push(
    finding(
      "MASVS-PRIVACY-1",
      "PRIVACY",
      "No secrets in logs",
      logExposures.length === 0 ? "pass" : "fail",
      true,
      logExposures.length === 0
        ? `No secrets across ${logLines.length} log line(s)`
        : `${logExposures.length} exposure(s): ${logExposures
            .map((exposure) => `${exposure.kind}@${exposure.location}`)
            .join(", ")}`,
      "Redact tokens and Authorization headers before logging",
    ),
  );

  if (evidence.iosGate === undefined) {
    findings.push(
      finding(
        "MASVS-AUTH-1",
        "AUTH",
        "Passkey capability gate",
        "manual",
        false,
        "No platform capability report supplied",
        "Run evaluateIosCapabilityGate on the target device",
      ),
    );
  } else {
    const passkeys = evidence.iosGate.passkeys;
    findings.push(
      finding(
        "MASVS-AUTH-1",
        "AUTH",
        "Passkey capability gate",
        passkeys.status === "available" ? "pass" : "manual",
        passkeys.status === "available",
        `${passkeys.status}: ${passkeys.reason}. Fallback: ${evidence.iosGate.fallback.route}`,
        passkeys.status === "available"
          ? undefined
          : "Keep password + inbox approval fallback; never block sign-in on passkeys",
      ),
    );
  }

  findings.push(
    finding(
      "MASVS-AUTH-2",
      "AUTH",
      "Approval actions require device unlock or biometric step-up",
      "manual",
      false,
      "Requires a physical-device check of the approval sheet",
      "Verify notification actions open an authenticated, biometric-gated sheet",
    ),
  );

  if (evidence.crashFree === undefined) {
    findings.push(
      finding(
        "MASVS-RESILIENCE-1",
        "RESILIENCE",
        "Crash-free sessions >= 99.5%",
        "manual",
        false,
        "No crash-free report supplied",
        "Collect fixture or store sessions and run evaluateCrashFreeGate",
      ),
    );
  } else {
    findings.push(
      finding(
        "MASVS-RESILIENCE-1",
        "RESILIENCE",
        "Crash-free sessions >= 99.5%",
        evidence.crashFree.passed ? "pass" : "fail",
        true,
        evidence.crashFree.detail,
      ),
    );
  }

  const automatedFindings = findings.filter((entry) => entry.automated);
  const automatedPassed = automatedFindings.filter(
    (entry) => entry.status === "pass",
  ).length;
  const automatedFailed = automatedFindings.filter(
    (entry) => entry.status === "fail",
  ).length;
  const manual = findings.filter((entry) => entry.status === "manual").length;
  const notApplicable = findings.filter(
    (entry) => entry.status === "not-applicable",
  ).length;
  const gate =
    automatedFailed > 0 ? "fail" : manual > 0 ? "manual-review" : "pass";

  return {
    findings,
    automatedPassed,
    automatedFailed,
    manual,
    notApplicable,
    gate,
    passed: gate === "pass",
  };
}
