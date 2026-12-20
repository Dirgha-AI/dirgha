/**
 * Capability gate: open only with iOS + installed web app + Web Push +
 * passkeys + the M10 evidence facts.
 *
 * Run with:
 *   node --experimental-strip-types --test mobile/test/capability-gate.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  M10_THRESHOLDS,
  detectIosCapabilities,
  evaluateIosGate,
  type IosGateReason,
  type M10GateFacts,
  type WebCapabilityEnv,
} from "../src/ios/capability-gate.ts";

const IOS_ENV: WebCapabilityEnv = {
  userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15",
  standalone: true,
  secureContext: true,
  hasNotification: true,
  hasServiceWorker: true,
  hasPushManager: true,
  hasPublicKeyCredential: true,
};

const READY_M10: M10GateFacts = {
  androidApprovalRoundTripP95Ms: 6200,
  offlineReplaySuccessRate: 0.995,
  biometricStepUpVerified: true,
  iosPwaFunnelDropoff: true,
  apnsReliabilityNeed: false,
  appStorePrecheckPassed: true,
};

test("detects iOS from an iPhone user agent and iPadOS from touch points", () => {
  assert.equal(detectIosCapabilities(IOS_ENV).isIos, true);
  const ipad: WebCapabilityEnv = {
    ...IOS_ENV,
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15",
    maxTouchPoints: 5,
  };
  assert.equal(detectIosCapabilities(ipad).isIos, true);
  assert.equal(detectIosCapabilities({ ...ipad, maxTouchPoints: 0 }).isIos, false);
});

test("web push needs a secure context, notifications, a service worker and PushManager", () => {
  assert.equal(detectIosCapabilities(IOS_ENV).webPush, true);
  for (const key of ["secureContext", "hasNotification", "hasServiceWorker", "hasPushManager"] as const) {
    assert.equal(detectIosCapabilities({ ...IOS_ENV, [key]: false }).webPush, false, key);
  }
});

test("passkeys need a secure context and the credential API", () => {
  assert.equal(detectIosCapabilities(IOS_ENV).passkeys, true);
  assert.equal(detectIosCapabilities({ ...IOS_ENV, hasPublicKeyCredential: false }).passkeys, false);
  assert.equal(detectIosCapabilities({ ...IOS_ENV, secureContext: false }).passkeys, false);
});

test("gate opens when the web app and every M10 fact are ready", () => {
  const decision = evaluateIosGate({ env: IOS_ENV, m10: READY_M10 });
  assert.equal(decision.open, true);
  assert.equal(decision.pwaPathUsable, true);
  assert.deepEqual(decision.reasons, []);
  assert.deepEqual(decision.messages, []);
  assert.equal(decision.fallback, null);
  assert.match(decision.summary, /open/i);
});

test("closed gate keeps the inbox and explains the missing capability", () => {
  const decision = evaluateIosGate({ env: { ...IOS_ENV, standalone: false }, m10: READY_M10 });
  assert.equal(decision.open, false);
  assert.ok(decision.reasons.includes("pwa-not-installed"));
  assert.equal(decision.fallback, "inbox");
  assert.match(decision.summary, /inbox|Home Screen/i);
  assert.equal(decision.messages.length, decision.reasons.length);
});

test("a non-iOS device is gated but still gets the inbox fallback", () => {
  const decision = evaluateIosGate({
    env: { ...IOS_ENV, userAgent: "Mozilla/5.0 (Linux; Android 15) Chrome/140" },
    m10: READY_M10,
  });
  assert.equal(decision.capabilities.isIos, false);
  assert.ok(decision.reasons.includes("not-ios"));
  assert.equal(decision.fallback, "inbox");
});

test("missing Web Push or passkeys closes the gate", () => {
  const noPush = evaluateIosGate({ env: { ...IOS_ENV, hasPushManager: false }, m10: READY_M10 });
  assert.ok(noPush.reasons.includes("web-push-unsupported"));
  assert.equal(noPush.pwaPathUsable, false);
  const noPasskeys = evaluateIosGate({ env: { ...IOS_ENV, hasPublicKeyCredential: false }, m10: READY_M10 });
  assert.ok(noPasskeys.reasons.includes("passkeys-unsupported"));
});

test("M10 facts are enforced individually", () => {
  const cases: Array<[Partial<M10GateFacts>, IosGateReason]> = [
    [{ androidApprovalRoundTripP95Ms: null }, "android-round-trip-unproven"],
    [{ androidApprovalRoundTripP95Ms: M10_THRESHOLDS.approvalRoundTripP95Ms }, "android-round-trip-unproven"],
    [{ offlineReplaySuccessRate: 0.98 }, "offline-replay-unproven"],
    [{ offlineReplaySuccessRate: null }, "offline-replay-unproven"],
    [{ biometricStepUpVerified: false }, "biometric-step-up-unverified"],
    [{ appStorePrecheckPassed: false }, "app-store-precheck-missing"],
  ];
  for (const [patch, reason] of cases) {
    const decision = evaluateIosGate({ env: IOS_ENV, m10: { ...READY_M10, ...patch } });
    assert.equal(decision.open, false, reason);
    assert.ok(decision.reasons.includes(reason), reason);
  }
});

test("native need can be proven by APNs reliability instead of funnel drop-off", () => {
  const pwaHealthy = evaluateIosGate({
    env: IOS_ENV,
    m10: { ...READY_M10, iosPwaFunnelDropoff: false, apnsReliabilityNeed: false },
  });
  assert.ok(pwaHealthy.reasons.includes("native-need-unproven"));
  assert.equal(pwaHealthy.pwaPathUsable, true);
  assert.match(pwaHealthy.summary, /stays gated/);

  const apnsNeeded = evaluateIosGate({
    env: IOS_ENV,
    m10: { ...READY_M10, iosPwaFunnelDropoff: false, apnsReliabilityNeed: true },
  });
  assert.equal(apnsNeeded.open, true);
});
