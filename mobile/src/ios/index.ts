/**
 * iOS native track (M12): capability-gated adapters for APNs push,
 * Face ID/Touch ID step-up, QR pairing, VoiceOver markup and the shared
 * bundle contract. Every native capability is injectable and reports an
 * honest unavailable state instead of faking success.
 */

export * from "./capability-gate.ts";
export * from "./apns.ts";
export * from "./biometrics.ts";
export * from "./qr-pairing.ts";
export * from "./voiceover.ts";
export * from "./bundle-contract.ts";
export * from "./push-latency.ts";
