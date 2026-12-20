/**
 * Face ID / Touch ID adapter (M12), injectable.
 *
 * The policy decides whether a step-up is required, whether a device passcode
 * may stand in, and what happens when biometry is unavailable. The adapter
 * never fabricates success: when it cannot authenticate, the approval stays
 * untouched and the inbox is offered instead.
 */

export type BiometryType = "face" | "touch" | "none" | "unknown";

export interface BiometricAvailability {
  available: boolean;
  type: BiometryType;
}

export type BiometricError =
  | "cancelled"
  | "denied"
  | "lockout"
  | "unavailable"
  | "credential-fallback";

export type BiometricOutcome =
  | { ok: true; method: "biometric" | "device-credential" }
  | { ok: false; error: BiometricError };

export interface BiometricBridge {
  availability(): Promise<BiometricAvailability>;
  authenticate(options: {
    reason: string;
    allowDeviceCredential: boolean;
  }): Promise<BiometricOutcome>;
}

export interface StepUpPolicy {
  required: boolean;
  risk: "low" | "high";
  /** Device passcode may stand in when biometry is unavailable. */
  allowDeviceCredentialFallback: boolean;
  reason: string;
}

export type StepUpResult =
  | { status: "not-required" }
  | { status: "authenticated"; method: "biometric" | "device-credential" }
  | { status: "fallback"; fallback: "inbox"; message: string }
  | { status: "blocked"; retryable: boolean; message: string };

export function biometryName(type: BiometryType): string {
  switch (type) {
    case "face":
      return "Face ID";
    case "touch":
      return "Touch ID";
    default:
      return "biometrics";
  }
}

export class BiometricStepUp {
  private readonly bridge: BiometricBridge;

  constructor(bridge: BiometricBridge) {
    this.bridge = bridge;
  }

  async run(policy: StepUpPolicy): Promise<StepUpResult> {
    if (!policy.required) return { status: "not-required" };

    let availability: BiometricAvailability;
    try {
      availability = await this.bridge.availability();
    } catch {
      return {
        status: "fallback",
        fallback: "inbox",
        message: "Biometrics could not be checked. Approvals stay in your inbox.",
      };
    }

    if (!availability.available) {
      if (!policy.allowDeviceCredentialFallback) {
        return {
          status: "fallback",
          fallback: "inbox",
          message: `${biometryName(availability.type)} is unavailable. Set it up in Settings or review in your inbox.`,
        };
      }
      const outcome = await this.authenticate(policy, true);
      if (outcome.ok) return { status: "authenticated", method: outcome.method };
      return {
        status: "fallback",
        fallback: "inbox",
        message: `${biometryName(availability.type)} is unavailable. Review the request in your inbox.`,
      };
    }

    const outcome = await this.authenticate(policy, policy.allowDeviceCredentialFallback);
    if (outcome.ok) return { status: "authenticated", method: outcome.method };

    switch (outcome.error) {
      case "lockout":
        return {
          status: "blocked",
          retryable: true,
          message: `${biometryName(availability.type)} is locked. Unlock your device, then try again.`,
        };
      case "cancelled":
        return { status: "blocked", retryable: true, message: "Approval was not confirmed." };
      case "denied":
        return {
          status: "blocked",
          retryable: true,
          message: `${biometryName(availability.type)} did not match. Try again or review in the app.`,
        };
      case "credential-fallback":
        return {
          status: "fallback",
          fallback: "inbox",
          message: "Use your device passcode in the app, or review the request in your inbox.",
        };
      case "unavailable":
        return {
          status: "fallback",
          fallback: "inbox",
          message: "Biometrics became unavailable. Approvals stay in your inbox.",
        };
    }
  }

  private async authenticate(
    policy: StepUpPolicy,
    allowDeviceCredential: boolean,
  ): Promise<BiometricOutcome> {
    try {
      return await this.bridge.authenticate({
        reason: policy.reason,
        allowDeviceCredential,
      });
    } catch {
      return { ok: false, error: "unavailable" };
    }
  }
}
