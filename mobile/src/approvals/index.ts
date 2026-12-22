/**
 * Mobile approval round-trip (M7).
 *
 * Deep link → approval sheet → biometric step-up (approve only) → idempotent
 * decide → SSE ack, with offline queueing and honest unavailable states. All
 * platform capabilities are injected; nothing here imports a Capacitor plugin.
 */

export * from "./types.ts";
export * from "./control-plane-api.ts";
export * from "./deep-link.ts";
export * from "./biometrics.ts";
export * from "./sse.ts";
export * from "./outbox.ts";
export * from "./decide.ts";
export * from "./sheet.ts";
