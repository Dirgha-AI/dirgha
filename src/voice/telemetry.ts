/**
 * Transcript-free voice telemetry.
 *
 * Ported from Sancho's apps/web/src/voice/voiceTelemetry.ts. Voice flows
 * handle transcripts and audio metadata; operational telemetry must never
 * carry any of that: only closed-set fields (surface, locale, adapter name,
 * outcome, timing, repair reason) are allowed. `sanitizeVoiceTelemetry`
 * copies only the allowlisted fields, so an accidental extra property (a
 * transcript, a prompt, a file path) is dropped before it reaches a log sink
 * or the `--json` output.
 */

export const VOICE_TELEMETRY_SURFACES = ["readback", "dictation", "cli"] as const;
export type VoiceTelemetrySurface = (typeof VOICE_TELEMETRY_SURFACES)[number];

export const VOICE_TELEMETRY_OUTCOMES = [
  "ended",
  "stopped",
  "unavailable",
  "failed",
  "blocked",
  "accepted",
  "repair",
  "confirmed",
  "rejected",
] as const;
export type VoiceTelemetryOutcome = (typeof VOICE_TELEMETRY_OUTCOMES)[number];

export const VOICE_REPAIR_REASONS = ["empty", "low_confidence", "no_speech"] as const;
export type VoiceRepairReason = (typeof VOICE_REPAIR_REASONS)[number];

export interface VoiceTelemetryEvent {
  readonly surface: VoiceTelemetrySurface;
  readonly locale: string;
  readonly adapter: string;
  readonly outcome: VoiceTelemetryOutcome;
  readonly atMs: number;
  readonly durationMs?: number;
  readonly timeToStartMs?: number;
  readonly withinBudget?: boolean;
  readonly repair?: VoiceRepairReason;
  readonly offline?: boolean;
}

/** Keys that may ever appear in an emitted telemetry record. */
export const VOICE_TELEMETRY_ALLOWED_KEYS = [
  "surface",
  "locale",
  "adapter",
  "outcome",
  "atMs",
  "durationMs",
  "timeToStartMs",
  "withinBudget",
  "repair",
  "offline",
] as const;

const SURFACE_SET: ReadonlySet<string> = new Set(VOICE_TELEMETRY_SURFACES);
const OUTCOME_SET: ReadonlySet<string> = new Set(VOICE_TELEMETRY_OUTCOMES);
const REPAIR_SET: ReadonlySet<string> = new Set(VOICE_REPAIR_REASONS);
const LOCALE_PATTERN = /^[A-Za-z0-9-]{2,16}$/;

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Returns a fresh allowlisted record or null when the event is malformed.
 * Never copies unknown properties, never serialises free text.
 */
export function sanitizeVoiceTelemetry(raw: VoiceTelemetryEvent | Record<string, unknown>): VoiceTelemetryEvent | null {
  const candidate = raw as Record<string, unknown>;
  const surface = candidate.surface;
  const outcome = candidate.outcome;
  const locale = candidate.locale;
  const adapter = candidate.adapter;
  const atMs = candidate.atMs;
  if (typeof surface !== "string" || !SURFACE_SET.has(surface)) return null;
  if (typeof outcome !== "string" || !OUTCOME_SET.has(outcome)) return null;
  if (typeof locale !== "string" || !LOCALE_PATTERN.test(locale)) return null;
  if (typeof adapter !== "string" || adapter.length === 0 || adapter.length > 32) return null;
  if (!isFiniteNonNegative(atMs)) return null;

  const clean: {
    surface: VoiceTelemetrySurface;
    locale: string;
    adapter: string;
    outcome: VoiceTelemetryOutcome;
    atMs: number;
    durationMs?: number;
    timeToStartMs?: number;
    withinBudget?: boolean;
    repair?: VoiceRepairReason;
    offline?: boolean;
  } = {
    surface: surface as VoiceTelemetrySurface,
    locale,
    adapter,
    outcome: outcome as VoiceTelemetryOutcome,
    atMs,
  };
  if (isFiniteNonNegative(candidate.durationMs)) clean.durationMs = candidate.durationMs;
  if (isFiniteNonNegative(candidate.timeToStartMs)) clean.timeToStartMs = candidate.timeToStartMs;
  if (typeof candidate.withinBudget === "boolean") clean.withinBudget = candidate.withinBudget;
  if (typeof candidate.repair === "string" && REPAIR_SET.has(candidate.repair)) {
    clean.repair = candidate.repair as VoiceRepairReason;
  }
  if (typeof candidate.offline === "boolean") clean.offline = candidate.offline;
  return clean;
}

export interface VoiceTelemetrySink {
  record(event: VoiceTelemetryEvent | Record<string, unknown>): void;
  events(): readonly VoiceTelemetryEvent[];
}

/** In-memory sink for tests and local diagnostics; stores only sanitized records. */
export function createVoiceTelemetrySink(): VoiceTelemetrySink {
  const buffer: VoiceTelemetryEvent[] = [];
  return {
    record(event: VoiceTelemetryEvent | Record<string, unknown>): void {
      const clean = sanitizeVoiceTelemetry(event);
      if (clean !== null) buffer.push(clean);
    },
    events(): readonly VoiceTelemetryEvent[] {
      return [...buffer];
    },
  };
}
