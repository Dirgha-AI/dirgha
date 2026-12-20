/**
 * Biometric step-up: required, unavailable, passcode fallback, lockout.
 *
 * Run with:
 *   node --experimental-strip-types --test mobile/test/biometrics.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BiometricStepUp,
  biometryName,
  type BiometricBridge,
  type BiometricOutcome,
  type StepUpPolicy,
} from "../src/ios/biometrics.ts";

const POLICY: StepUpPolicy = {
  required: true,
  risk: "high",
  allowDeviceCredentialFallback: false,
  reason: "Approve the run",
};

interface FakeBridge extends BiometricBridge {
  calls: Array<{ allowDeviceCredential: boolean; reason: string }>;
}

function fakeBridge(options: {
  available?: boolean;
  type?: "face" | "touch" | "none" | "unknown";
  outcome?: BiometricOutcome;
  availabilityError?: Error;
} = {}): FakeBridge {
  const calls: FakeBridge["calls"] = [];
  return {
    calls,
    async availability() {
      if (options.availabilityError) throw options.availabilityError;
      return { available: options.available ?? true, type: options.type ?? "face" };
    },
    async authenticate(input) {
      calls.push(input);
      return options.outcome ?? { ok: true, method: "biometric" };
    },
  };
}

test("a policy that does not require step-up never prompts", async () => {
  const bridge = fakeBridge();
  const result = await new BiometricStepUp(bridge).run({ ...POLICY, required: false });
  assert.deepEqual(result, { status: "not-required" });
  assert.equal(bridge.calls.length, 0);
});

test("Face ID success authenticates", async () => {
  const result = await new BiometricStepUp(fakeBridge({ type: "face" })).run(POLICY);
  assert.deepEqual(result, { status: "authenticated", method: "biometric" });
});

test("Touch ID is named honestly", async () => {
  assert.equal(biometryName("touch"), "Touch ID");
  assert.equal(biometryName("none"), "biometrics");
});

test("a passcode fallback is used only when the policy allows it", async () => {
  const bridge = fakeBridge({ outcome: { ok: true, method: "device-credential" } });
  const result = await new BiometricStepUp(bridge).run({
    ...POLICY,
    risk: "low",
    allowDeviceCredentialFallback: true,
  });
  assert.deepEqual(result, { status: "authenticated", method: "device-credential" });
  assert.deepEqual(bridge.calls, [{ allowDeviceCredential: true, reason: POLICY.reason }]);
});

test("unavailable biometrics fall back to the inbox when passcode is not allowed", async () => {
  const bridge = fakeBridge({ available: false, type: "face" });
  const result = await new BiometricStepUp(bridge).run(POLICY);
  assert.equal(result.status, "fallback");
  assert.equal(result.status === "fallback" && result.fallback, "inbox");
  assert.match(result.status === "fallback" ? result.message : "", /Face ID is unavailable/);
  assert.equal(bridge.calls.length, 0);
});

test("unavailable biometrics try the passcode path when the policy allows it", async () => {
  const bridge = fakeBridge({ available: false, type: "touch", outcome: { ok: true, method: "device-credential" } });
  const result = await new BiometricStepUp(bridge).run({ ...POLICY, allowDeviceCredentialFallback: true });
  assert.deepEqual(result, { status: "authenticated", method: "device-credential" });
  assert.equal(bridge.calls[0]?.allowDeviceCredential, true);
});

test("unavailable biometrics and a refused passcode stay in the inbox", async () => {
  const bridge = fakeBridge({ available: false, outcome: { ok: false, error: "credential-fallback" } });
  const result = await new BiometricStepUp(bridge).run({ ...POLICY, allowDeviceCredentialFallback: true });
  assert.equal(result.status, "fallback");
  assert.equal(result.status === "fallback" && result.fallback, "inbox");
});

test("lockout, denial and cancellation are retryable blocks, not silent approvals", async () => {
  for (const error of ["lockout", "denied", "cancelled"] as const) {
    const bridge = fakeBridge({ outcome: { ok: false, error } });
    const result = await new BiometricStepUp(bridge).run(POLICY);
    assert.equal(result.status, "blocked", error);
    assert.equal(result.status === "blocked" && result.retryable, true, error);
  }
});

test("a credential fallback from the OS offers the inbox", async () => {
  const bridge = fakeBridge({ outcome: { ok: false, error: "credential-fallback" } });
  const result = await new BiometricStepUp(bridge).run({ ...POLICY, allowDeviceCredentialFallback: true });
  assert.equal(result.status, "fallback");
  assert.match(result.status === "fallback" ? result.message : "", /passcode/i);
});

test("throwing bridges degrade honestly instead of approving", async () => {
  const availability = await new BiometricStepUp(fakeBridge({ availabilityError: new Error("x") })).run(POLICY);
  assert.equal(availability.status, "fallback");

  const authenticate: BiometricBridge = {
    async availability() {
      return { available: true, type: "face" };
    },
    async authenticate() {
      throw new Error("native missing");
    },
  };
  const result = await new BiometricStepUp(authenticate).run(POLICY);
  assert.equal(result.status, "fallback");
  assert.equal(result.status === "fallback" && result.fallback, "inbox");
});
