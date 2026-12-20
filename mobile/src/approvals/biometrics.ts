/**
 * Biometric step-up boundary for approving.
 *
 * Approve is a write-class decision, so it requires a device verification
 * (Face ID / Touch ID / Android BiometricPrompt) before the decision leaves
 * the phone. Deny does not. When no biometric hardware or enrolment exists the
 * gate says so honestly and approve stays unavailable; it never falls back to
 * a silent "yes" and never shows a prompt it cannot honour.
 */

import type { ApprovalLogger } from "./types.ts";

export type BiometricAvailability = "available" | "unavailable" | "not_enrolled" | "locked_out" | "denied";

export type StepUpFailure =
  | "unavailable"
  | "not_enrolled"
  | "locked_out"
  | "denied"
  | "cancelled"
  | "failed"
  | "error";

export interface StepUpRequest {
  approvalId: string;
  /** Shown by the OS prompt; no prompt text, diff or secret goes here. */
  reason: string;
}

export interface StepUpResult {
  ok: boolean;
  reason?: StepUpFailure;
}

/**
 * Boundary over the native biometric plugin. The Capacitor implementation is
 * injected by the shell; this module never imports a plugin.
 */
export interface BiometricGate {
  availability(): Promise<BiometricAvailability>;
  authenticate(request: StepUpRequest): Promise<StepUpResult>;
}

/** Honest adapter for builds without biometric hardware or a plugin. */
export const unavailableBiometricGate: BiometricGate = {
  availability: async () => "unavailable",
  authenticate: async () => ({ ok: false, reason: "unavailable" }),
};

export interface StepUpBoundary {
  require(request: StepUpRequest): Promise<StepUpResult>;
}

function failureForAvailability(availability: Exclude<BiometricAvailability, "available">): StepUpFailure {
  switch (availability) {
    case "not_enrolled":
      return "not_enrolled";
    case "locked_out":
      return "locked_out";
    case "denied":
      return "denied";
    case "unavailable":
      return "unavailable";
  }
}

export class BiometricStepUp implements StepUpBoundary {
  private readonly gate: BiometricGate;
  private readonly logger: ApprovalLogger | undefined;

  constructor(gate: BiometricGate, logger?: ApprovalLogger) {
    this.gate = gate;
    this.logger = logger;
  }

  async require(request: StepUpRequest): Promise<StepUpResult> {
    const availability = await this.gate.availability();
    if (availability !== "available") {
      const reason = failureForAvailability(availability);
      this.logger?.("approval_step_up", { approvalId: request.approvalId, outcome: "unavailable", reason });
      return { ok: false, reason };
    }

    let result: StepUpResult;
    try {
      result = await this.gate.authenticate(request);
    } catch {
      result = { ok: false, reason: "error" };
    }
    this.logger?.("approval_step_up", {
      approvalId: request.approvalId,
      outcome: result.ok ? "ok" : "failed",
      reason: result.reason,
    });
    return result.ok ? { ok: true } : { ok: false, reason: result.reason ?? "failed" };
  }
}
