/**
 * Mobile observability and GA gates.
 *
 * Injectable crash reporting with consent and redaction, anonymous activation
 * funnel counters, crash-free/ANR gates, push approval SLO and staged-rollout
 * decisions. No transport is bundled: the app injects a sink, and the default
 * is an honest unavailable adapter.
 */

export {
  BoundedBreadcrumbs,
} from "./breadcrumbs.ts";
export type {
  Breadcrumb,
  BreadcrumbLevel,
  BreadcrumbOptions,
  BreadcrumbRecord,
} from "./breadcrumbs.ts";

export {
  CrashReporter,
  MemoryCrashSink,
  UnavailableCrashSink,
} from "./crash-reporter.ts";
export type {
  ConsentState,
  CrashEvent,
  CrashReporterOptions,
  CrashSeverity,
  CrashSink,
  ReporterState,
  ReporterStatus,
} from "./crash-reporter.ts";

export {
  ACTIVATION_STAGES,
  ActivationFunnel,
  isOpaqueSessionId,
} from "./funnel.ts";
export type {
  ActivationEvent,
  ActivationStage,
  FunnelOptions,
  FunnelSnapshot,
  FunnelStep,
} from "./funnel.ts";

export {
  DEFAULT_RELIABILITY_THRESHOLDS,
  computeReliability,
  evaluateReliabilityGate,
  formatRate,
} from "./reliability.ts";
export type {
  GateCheck,
  ReliabilityGateResult,
  ReliabilityStats,
  ReliabilityThresholds,
  SessionRecord,
} from "./reliability.ts";

export {
  DEFAULT_PUSH_SLO,
  evaluatePushSlo,
  percentile,
  pushLatencies,
  summarizePushLatency,
} from "./push-slo.ts";
export type {
  PushDeliveryRecord,
  PushLatencySummary,
  PushSloReason,
  PushSloResult,
  PushSloThresholds,
} from "./push-slo.ts";

export {
  PLAY_ROLLOUT_STAGES,
  RolloutController,
  evaluateRollout,
} from "./rollout.ts";
export type {
  RolloutControllerOptions,
  RolloutDecision,
  RolloutEvaluation,
  RolloutHealth,
  RolloutOptions,
  RolloutSignals,
  RolloutStage,
} from "./rollout.ts";

export {
  isSensitiveKey,
  redactString,
  redactValue,
} from "./redact.ts";
export type { Redacted, RedactionOptions } from "./redact.ts";
