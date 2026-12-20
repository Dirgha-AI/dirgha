/**
 * iOS capability gate (M12).
 *
 * The native iOS build is an optional, gated track. This module turns a
 * snapshot of the facts the gate depends on into a decision, so the decision
 * is testable without an Apple device, an Xcode build or the network. When the
 * gate is closed the caller shows the honest reason and falls back to the
 * in-app approvals inbox instead of pretending a native capability exists.
 *
 * Gate logic (also documented in mobile/IOS-BUILD.md):
 * - Capability detection: iOS + installed web app + Web Push + passkeys.
 * - Native build gate (from M10): Android approval round-trip proven
 *   (p95 < 10s), offline replay proven (>= 99%), biometric step-up verified,
 *   a measured iOS PWA funnel drop-off or an APNs reliability need, and the
 *   App Store pre-check passed.
 */

export type IosGateFallback = "inbox";

/** Browser facts, injected so detection never touches globals in tests. */
export interface WebCapabilityEnv {
  userAgent: string;
  /** True when running from the Home Screen (display-mode standalone). */
  standalone: boolean;
  secureContext: boolean;
  hasNotification: boolean;
  hasServiceWorker: boolean;
  hasPushManager: boolean;
  hasPublicKeyCredential: boolean;
  /** iPadOS reports a desktop user agent; touch points disambiguate it. */
  maxTouchPoints?: number;
}

export interface IosCapabilities {
  isIos: boolean;
  installed: boolean;
  webPush: boolean;
  passkeys: boolean;
}

const IOS_UA = /iPad|iPhone|iPod/;

export function detectIosCapabilities(env: WebCapabilityEnv): IosCapabilities {
  const isIos =
    IOS_UA.test(env.userAgent) ||
    (/Macintosh/.test(env.userAgent) && (env.maxTouchPoints ?? 0) > 1);
  return {
    isIos,
    installed: env.standalone,
    webPush:
      env.secureContext &&
      env.hasNotification &&
      env.hasServiceWorker &&
      env.hasPushManager,
    // Whether a platform authenticator exists is checked asynchronously by
    // the passkey adapter; this flag only covers the API surface.
    passkeys: env.secureContext && env.hasPublicKeyCredential,
  };
}

/** Evidence the M10 hardening sprint must produce before iOS native work. */
export interface M10GateFacts {
  /** p95 of push -> open -> decide on the proven Android loop, in ms. */
  androidApprovalRoundTripP95Ms: number | null;
  /** Share of queued offline decisions replayed successfully, 0..1. */
  offlineReplaySuccessRate: number | null;
  biometricStepUpVerified: boolean;
  /** Material install/push drop-off measured on the iOS web app. */
  iosPwaFunnelDropoff: boolean;
  /** APNs is needed for reliability/background behavior the web app lacks. */
  apnsReliabilityNeed: boolean;
  appStorePrecheckPassed: boolean;
}

export const M10_THRESHOLDS = {
  approvalRoundTripP95Ms: 10_000,
  offlineReplaySuccessRate: 0.99,
} as const;

export type IosGateReason =
  | "not-ios"
  | "pwa-not-installed"
  | "web-push-unsupported"
  | "passkeys-unsupported"
  | "android-round-trip-unproven"
  | "offline-replay-unproven"
  | "biometric-step-up-unverified"
  | "native-need-unproven"
  | "app-store-precheck-missing";

export const IOS_GATE_MESSAGES: Record<IosGateReason, string> = {
  "not-ios": "The native iOS track only applies to iOS devices.",
  "pwa-not-installed":
    "Install the app to the Home Screen to receive push approvals on iOS.",
  "web-push-unsupported":
    "This iOS version cannot receive web push. Approvals stay in your inbox.",
  "passkeys-unsupported":
    "Passkeys are unavailable, so approval step-up cannot be verified here.",
  "android-round-trip-unproven":
    "The approval round-trip has not met its latency gate on a proven device yet.",
  "offline-replay-unproven":
    "Offline approval replay has not met its success gate yet.",
  "biometric-step-up-unverified":
    "Biometric step-up for approvals has not been verified yet.",
  "native-need-unproven":
    "The installed web app meets the need, so a native iOS build is not justified yet.",
  "app-store-precheck-missing":
    "The App Store pre-check has not passed yet.",
};

export interface IosGateDecision {
  /** Native iOS build/test-flight track may proceed. */
  open: boolean;
  /** The installed web app can already push and step up approvals. */
  pwaPathUsable: boolean;
  capabilities: IosCapabilities;
  reasons: IosGateReason[];
  /** Honest, human-readable lines for each reason. */
  messages: string[];
  /** Where approval UI goes while the gate is closed. */
  fallback: IosGateFallback | null;
  summary: string;
}

export interface IosGateInput {
  env: WebCapabilityEnv;
  m10: M10GateFacts;
}

export function evaluateIosGate(input: IosGateInput): IosGateDecision {
  const capabilities = detectIosCapabilities(input.env);
  const reasons: IosGateReason[] = [];

  if (!capabilities.isIos) reasons.push("not-ios");
  if (capabilities.isIos && !capabilities.installed) reasons.push("pwa-not-installed");
  if (capabilities.isIos && !capabilities.webPush) reasons.push("web-push-unsupported");
  if (capabilities.isIos && !capabilities.passkeys) reasons.push("passkeys-unsupported");

  const { m10 } = input;
  const roundTrip = m10.androidApprovalRoundTripP95Ms;
  if (roundTrip === null || roundTrip >= M10_THRESHOLDS.approvalRoundTripP95Ms) {
    reasons.push("android-round-trip-unproven");
  }
  const replay = m10.offlineReplaySuccessRate;
  if (replay === null || replay < M10_THRESHOLDS.offlineReplaySuccessRate) {
    reasons.push("offline-replay-unproven");
  }
  if (!m10.biometricStepUpVerified) reasons.push("biometric-step-up-unverified");
  if (!m10.iosPwaFunnelDropoff && !m10.apnsReliabilityNeed) reasons.push("native-need-unproven");
  if (!m10.appStorePrecheckPassed) reasons.push("app-store-precheck-missing");

  const pwaPathUsable =
    capabilities.isIos && capabilities.installed && capabilities.webPush && capabilities.passkeys;
  const open = reasons.length === 0;
  const messages = reasons.map((reason) => IOS_GATE_MESSAGES[reason]);
  const fallback: IosGateFallback | null = open ? null : "inbox";
  const summary = open
    ? "Native iOS track is open. Continue with the TestFlight smoke checklist."
    : pwaPathUsable
      ? "Home Screen push works. The native iOS track stays gated until it is justified."
      : "Push approvals are unavailable here. Showing your approvals inbox instead.";

  return { open, pwaPathUsable, capabilities, reasons, messages, fallback, summary };
}
