import { describe, expect, it } from "vitest";
import {
  compareVersions,
  evaluateIosCapabilityGate,
  getInstallGuidance,
  isVersionAtLeast,
  type PlatformEnvironment,
} from "../platform/ios-capability-gate";

function iosEnv(overrides: Partial<PlatformEnvironment> = {}): PlatformEnvironment {
  return {
    platform: "ios",
    iosVersion: "17.0",
    standalone: true,
    notificationSupported: true,
    pushManagerSupported: true,
    serviceWorkerSupported: true,
    permission: "granted",
    webAuthnSupported: true,
    platformAuthenticatorAvailable: true,
    ...overrides,
  };
}

describe("iOS PWA / Web Push / passkey capability gate", () => {
  it("reports Web Push available on an installed iOS 16.4+ Home Screen app", () => {
    const gate = evaluateIosCapabilityGate(iosEnv());
    expect(gate.webPush.status).toBe("available");
    expect(gate.notificationsMessage).toBe("Notifications are on");
    expect(gate.install.installed).toBe(true);
  });

  it("asks iOS users to install to the Home Screen before promising push", () => {
    const gate = evaluateIosCapabilityGate(iosEnv({ standalone: false }));
    expect(gate.webPush.status).toBe("needs-install");
    const on184 = evaluateIosCapabilityGate(
      iosEnv({ iosVersion: "18.4", standalone: false }),
    );
    expect(on184.declarativeWebPush.status).toBe("needs-install");
    expect(gate.webPush.reason).toContain("Home Screen");
    expect(gate.declarativeWebPush.status).toBe("unavailable");
    expect(gate.declarativeWebPush.reason).toContain("18.4");
    expect(gate.notificationsMessage).toContain("inbox");
    expect(gate.install).toMatchObject({ installed: false, canPrompt: false });
    expect(gate.install.steps.join(" ")).toContain("Share");
    expect(gate.install.steps.join(" ")).toContain("Add to Home Screen");
    expect(gate.fallback.route).toBe("inbox");
  });

  it("rejects Web Push on iOS older than 16.4", () => {
    const gate = evaluateIosCapabilityGate(iosEnv({ iosVersion: "16.3.1" }));
    expect(gate.webPush.status).toBe("unavailable");
    expect(gate.webPush.reason).toContain("16.4");
    expect(gate.declarativeWebPush.status).toBe("unavailable");
  });

  it("never promises Declarative Web Push outside iOS", () => {
    const android = evaluateIosCapabilityGate(
      iosEnv({ platform: "android", iosVersion: undefined, standalone: false }),
    );
    expect(android.webPush.status).toBe("available");
    expect(android.declarativeWebPush.status).toBe("unavailable");
    expect(android.declarativeWebPush.reason).toContain("not supported on this platform");
    const web = evaluateIosCapabilityGate(
      iosEnv({ platform: "web", iosVersion: undefined }),
    );
    expect(web.declarativeWebPush.status).toBe("unavailable");
  });

  it("gates Declarative Web Push on iOS 18.4+", () => {
    const before = evaluateIosCapabilityGate(iosEnv({ iosVersion: "18.3" }));
    expect(before.webPush.status).toBe("available");
    expect(before.declarativeWebPush.status).toBe("unavailable");
    expect(before.declarativeWebPush.reason).toContain("18.4");
    const after = evaluateIosCapabilityGate(iosEnv({ iosVersion: "18.4.1" }));
    expect(after.declarativeWebPush.status).toBe("available");
  });

  it("explains permission states and stays honest when push APIs are missing", () => {
    expect(evaluateIosCapabilityGate(iosEnv({ permission: "default" })).webPush.status).toBe(
      "needs-permission",
    );
    expect(evaluateIosCapabilityGate(iosEnv({ permission: "denied" })).webPush.status).toBe(
      "unavailable",
    );
    const missingPush = evaluateIosCapabilityGate(iosEnv({ pushManagerSupported: false }));
    expect(missingPush.webPush.status).toBe("unavailable");
    expect(missingPush.notificationsMessage).toContain("inbox");
    const missingSw = evaluateIosCapabilityGate(iosEnv({ serviceWorkerSupported: false }));
    expect(missingSw.webPush.status).toBe("unavailable");
  });

  it("reports passkey availability from WebAuthn and the platform authenticator", () => {
    expect(evaluateIosCapabilityGate(iosEnv()).passkeys.status).toBe("available");
    expect(
      evaluateIosCapabilityGate(iosEnv({ platformAuthenticatorAvailable: null })).passkeys.status,
    ).toBe("unknown");
    expect(
      evaluateIosCapabilityGate(iosEnv({ platformAuthenticatorAvailable: false })).passkeys.status,
    ).toBe("unavailable");
    expect(evaluateIosCapabilityGate(iosEnv({ webAuthnSupported: false })).passkeys.status).toBe(
      "unavailable",
    );
  });

  it("provides Android install prompt guidance and generic web guidance", () => {
    const androidPrompt = getInstallGuidance({
      ...iosEnv(),
      platform: "android",
      standalone: false,
      beforeInstallPromptAvailable: true,
    });
    expect(androidPrompt).toMatchObject({ canPrompt: true, installed: false });
    const androidManual = getInstallGuidance({
      ...iosEnv(),
      platform: "android",
      standalone: false,
      beforeInstallPromptAvailable: false,
    });
    expect(androidManual.canPrompt).toBe(false);
    expect(androidManual.steps.length).toBeGreaterThan(0);
    const web = getInstallGuidance({
      ...iosEnv(),
      platform: "web",
      standalone: false,
      beforeInstallPromptAvailable: false,
    });
    expect(web.installed).toBe(false);
    expect(web.canPrompt).toBe(false);
  });

  it("compares versions numerically", () => {
    expect(compareVersions("16.4", "16.4.0")).toBe(0);
    expect(compareVersions("16.10", "16.9")).toBe(1);
    expect(compareVersions("16.3", "16.4")).toBe(-1);
    expect(isVersionAtLeast("16.4", "16.4")).toBe(true);
    expect(isVersionAtLeast(undefined, "16.4")).toBe(false);
    expect(isVersionAtLeast("", "16.4")).toBe(false);
  });
});
