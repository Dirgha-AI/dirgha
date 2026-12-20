import { describe, expect, it } from "vitest";
import capacitorConfig from "../../capacitor.config.json";
import {
  hostsToOrigins,
  readCapacitorHardening,
} from "../config/capacitor-config";
import { runPinRotationDrill } from "../security/cert-pinning";
import { evaluateIosCapabilityGate } from "../platform/ios-capability-gate";
import { evaluateCrashFreeGate } from "../observability/crash-free";
import {
  findLogExposures,
  findStorageExposures,
  runMasvsChecks,
  scanTextForSecrets,
  type HardeningConfig,
  type MasvsEvidence,
} from "../security/masvs";
import type { SessionRecord } from "../observability/crash-free";

const HOST = "api.dirgha.ai";
const PRIMARY = `sha256/${"A".repeat(43)}=`;
const BACKUP = `sha256/${"B".repeat(43)}=`;
const NEXT = `sha256/${"C".repeat(43)}=`;

function goodConfig(overrides: Partial<HardeningConfig> = {}): HardeningConfig {
  return {
    debug: false,
    cleartext: false,
    mixedContent: false,
    navigation: { allowedOrigins: ["https://dirgha.ai"] },
    pinning: { host: HOST, pins: [PRIMARY, BACKUP], mode: "release" },
    secureStorageKind: "ios-keychain",
    privacyScreenSupported: true,
    remoteServerUrl: null,
    ...overrides,
  };
}

function goodEvidence(overrides: Partial<MasvsEvidence> = {}): MasvsEvidence {
  const sessions: SessionRecord[] = Array.from({ length: 200 }, (_, index) => ({
    sessionId: `s-${index}`,
    startedAt: "2026-12-19T00:00:00.000Z",
    crashed: index === 0,
  }));
  const iosGate = evaluateIosCapabilityGate({
    platform: "ios",
    iosVersion: "18.4",
    standalone: true,
    notificationSupported: true,
    pushManagerSupported: true,
    serviceWorkerSupported: true,
    permission: "granted",
    webAuthnSupported: true,
    platformAuthenticatorAvailable: true,
  });
  return {
    config: goodConfig(),
    logs: ["app started", "Authorization: Bearer [redacted]"],
    localStorage: { theme: "dark", lastRunId: "run-1" },
    iosGate,
    crashFree: evaluateCrashFreeGate(sessions),
    rotationDrill: runPinRotationDrill({
      host: HOST,
      currentPins: [PRIMARY, BACKUP],
      nextPins: [BACKUP, NEXT],
      beforeChain: [PRIMARY],
      rotatedChain: [NEXT],
    }),
    ...overrides,
  };
}

function statusOf(evidence: MasvsEvidence, id: string) {
  return runMasvsChecks(evidence).findings.find((finding) => finding.id === id)?.status;
}

describe("secret scanning", () => {
  it("detects private keys, JWTs, bearer tokens and assigned credentials in logs", () => {
    const fakeJwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "c2lnbmF0dXJlMTIzNDU2"].join(".");
    const lines = [
      `-----BEGIN RSA PRIVATE KEY-----`,
      `Authorization: Bearer ${"a".repeat(24)}`,
      `token=${"t".repeat(16)}`,
      `jwt ${fakeJwt}`,
      `api_key: ${"k".repeat(16)}`,
      `provider ${"sk-" + "a".repeat(20)}`,
    ];
    const exposures = findLogExposures(lines);
    const kinds = exposures.map((exposure) => exposure.kind);
    expect(kinds).toContain("private-key");
    expect(kinds).toContain("bearer-token");
    expect(kinds).toContain("credential-assignment");
    expect(kinds).toContain("jwt");
    expect(kinds).toContain("provider-key");
  });

  it("ignores redacted placeholders", () => {
    expect(scanTextForSecrets("Authorization: Bearer [redacted]")).toEqual([]);
    expect(scanTextForSecrets("token=<redacted>")).toEqual([]);
    expect(scanTextForSecrets("secret=***")).toEqual([]);
    expect(scanTextForSecrets("app started")).toEqual([]);
  });

  it("flags sensitive localStorage keys and values", () => {
    const exposures = findStorageExposures({
      dirgha_session: "opaque",
      apiKey: "opaque",
      theme: "dark",
      notes: `Bearer ${"x".repeat(24)}`,
    });
    const locations = exposures.map((exposure) => exposure.location);
    expect(locations).toContain("dirgha_session");
    expect(locations).toContain("apiKey");
    expect(locations).toContain("notes");
    expect(locations).not.toContain("theme");
  });
});

describe("MASVS-oriented checklist", () => {
  it("passes every automated check on clean evidence and stays manual where a device check is required", () => {
    const report = runMasvsChecks(goodEvidence());
    expect(report.automatedFailed).toBe(0);
    expect(report.automatedPassed).toBeGreaterThanOrEqual(11);
    expect(report.manual).toBe(1);
    expect(report.gate).toBe("manual-review");
    expect(report.passed).toBe(false);
    expect(report.findings.find((finding) => finding.id === "MASVS-AUTH-2")?.status).toBe("manual");
    for (const finding of report.findings) {
      if (finding.automated) {
        expect(finding.status).toBe("pass");
      }
    }
  });

  it("fails on cleartext, mixed content, debug WebView and an unsafe allowlist", () => {
    expect(statusOf(goodEvidence({ config: goodConfig({ cleartext: true }) }), "MASVS-NETWORK-1")).toBe("fail");
    expect(
      statusOf(goodEvidence({ config: goodConfig({ mixedContent: true }) }), "MASVS-NETWORK-1"),
    ).toBe("fail");
    expect(statusOf(goodEvidence({ config: goodConfig({ debug: true }) }), "MASVS-CODE-1")).toBe("fail");
    expect(
      statusOf(
        goodEvidence({
          config: goodConfig({
            navigation: { allowedOrigins: ["http://dirgha.ai", "https://*.dirgha.ai"] },
          }),
        }),
        "MASVS-NETWORK-2",
      ),
    ).toBe("fail");
  });

  it("fails on insecure storage, weak pinning and secrets in logs or storage", () => {
    expect(
      statusOf(goodEvidence({ config: goodConfig({ secureStorageKind: "preferences" }) }), "MASVS-STORAGE-2"),
    ).toBe("fail");
    expect(
      statusOf(
        goodEvidence({ config: goodConfig({ pinning: { host: HOST, pins: [PRIMARY], mode: "release" } }) }),
        "MASVS-CRYPTO-1",
      ),
    ).toBe("fail");
    expect(
      statusOf(
        goodEvidence({ config: goodConfig({ pinning: { host: HOST, pins: [], mode: "release" } }) }),
        "MASVS-CRYPTO-1",
      ),
    ).toBe("fail");
    expect(
      statusOf(goodEvidence({ logs: [`token=${"t".repeat(16)}`] }), "MASVS-PRIVACY-1"),
    ).toBe("fail");
    expect(
      statusOf(
        goodEvidence({ localStorage: { dirgha_session: "opaque-token" } }),
        "MASVS-STORAGE-1",
      ),
    ).toBe("fail");
  });

  it("fails on missing privacy screen, failed rotation drill and crash-free below 99.5%", () => {
    expect(
      statusOf(goodEvidence({ config: goodConfig({ privacyScreenSupported: false }) }), "MASVS-PLATFORM-2"),
    ).toBe("fail");
    expect(
      statusOf(
        goodEvidence({
          rotationDrill: runPinRotationDrill({
            host: HOST,
            currentPins: [PRIMARY, BACKUP],
            nextPins: [PRIMARY, BACKUP],
            beforeChain: [PRIMARY],
            rotatedChain: [BACKUP],
          }),
        }),
        "MASVS-CRYPTO-2",
      ),
    ).toBe("fail");
    const sessions: SessionRecord[] = Array.from({ length: 10 }, (_, index) => ({
      sessionId: `s-${index}`,
      startedAt: "2026-12-19T00:00:00.000Z",
      crashed: index < 2,
    }));
    expect(statusOf(goodEvidence({ crashFree: evaluateCrashFreeGate(sessions) }), "MASVS-RESILIENCE-1")).toBe(
      "fail",
    );
    expect(statusOf(goodEvidence({ crashFree: evaluateCrashFreeGate([]) }), "MASVS-RESILIENCE-1")).toBe(
      "fail",
    );
  });

  it("passes MASVS-NETWORK-2 on a deny-all allowlist and still fails wildcards and cleartext", () => {
    expect(
      statusOf(
        goodEvidence({ config: goodConfig({ navigation: { allowedOrigins: [] } }) }),
        "MASVS-NETWORK-2",
      ),
    ).toBe("pass");
    for (const allowedOrigins of [
      ["https://*.dirgha.ai"],
      ["http://dirgha.ai"],
      ["https://user:pass@dirgha.ai"],
    ]) {
      expect(
        statusOf(
          goodEvidence({ config: goodConfig({ navigation: { allowedOrigins } }) }),
          "MASVS-NETWORK-2",
        ),
      ).toBe("fail");
    }
  });

  it("marks remote-content architecture manual instead of silently passing it", () => {
    const report = runMasvsChecks(
      goodEvidence({ config: goodConfig({ remoteServerUrl: "https://dirgha.ai/app" }) }),
    );
    const finding = report.findings.find((entry) => entry.id === "MASVS-PLATFORM-1");
    expect(finding?.status).toBe("manual");
    expect(finding?.automated).toBe(false);
    expect(report.gate).toBe("manual-review");
  });

  it("marks missing evidence as manual rather than pass", () => {
    const report = runMasvsChecks({
      config: goodConfig(),
    });
    for (const id of ["MASVS-CRYPTO-2", "MASVS-AUTH-1", "MASVS-RESILIENCE-1"]) {
      expect(report.findings.find((entry) => entry.id === id)?.status).toBe("manual");
    }
    expect(report.findings.find((entry) => entry.id === "MASVS-AUTH-2")?.status).toBe("manual");
  });
});

describe("shipped Capacitor configuration hardening", () => {
  it("reads the real config and reports cleartext, debug and mixed content off with an allowlist", () => {
    const snapshot = readCapacitorHardening(capacitorConfig);
    expect(snapshot.debugEnabled).toBe(false);
    expect(snapshot.cleartextEnabled).toBe(false);
    expect(snapshot.mixedContentEnabled).toBe(false);
    expect(snapshot.androidScheme).toBe("https");
    // The shipped shell bundles the console and allowlists no remote origin,
    // which is the deny-all posture asserted by scripts/verify-config.test.mjs.
    expect(snapshot.allowedHosts).toEqual([]);
    expect(hostsToOrigins(snapshot.allowedHosts)).toEqual([]);
    // The helper still maps a bare host to an HTTPS origin when one is listed.
    expect(hostsToOrigins(["dirgha.ai"])).toEqual(["https://dirgha.ai"]);
  });

  it("defaults missing or unknown fields to unsafe values", () => {
    const snapshot = readCapacitorHardening({});
    expect(snapshot.debugEnabled).toBe(false);
    expect(snapshot.cleartextEnabled).toBe(false);
    expect(snapshot.androidScheme).toBe("");
    expect(snapshot.allowedHosts).toEqual([]);
    expect(snapshot.remoteServerUrl).toBeNull();
    expect(readCapacitorHardening(null).allowedHosts).toEqual([]);
  });

  it("passes the automated config checks against the real shipped config with no remote server URL", () => {
    const snapshot = readCapacitorHardening(capacitorConfig);
    const report = runMasvsChecks(
      goodEvidence({
        config: goodConfig({
          debug: snapshot.debugEnabled,
          cleartext: snapshot.cleartextEnabled,
          mixedContent: snapshot.mixedContentEnabled,
          navigation: { allowedOrigins: hostsToOrigins(snapshot.allowedHosts) },
          remoteServerUrl: snapshot.remoteServerUrl,
        }),
      }),
    );
    expect(statusOf({ ...goodEvidence(), config: goodConfig() }, "MASVS-CODE-1")).toBe("pass");
    expect(report.automatedFailed).toBe(0);
    // No server.url in the shipped config, so the WebView is a bundled build
    // and PLATFORM-1 is a real pass (the remote-content case is manual).
    expect(report.findings.find((entry) => entry.id === "MASVS-PLATFORM-1")?.status).toBe("pass");
    expect(report.gate).toBe("manual-review");
  });
});
