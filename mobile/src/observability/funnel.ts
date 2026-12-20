/**
 * Activation funnel with anonymous, per-session counters.
 *
 * Only the fixed stage list is accepted, and session ids are opaque: anything
 * that looks like an e-mail address or a phone number is rejected rather than
 * stored. Snapshots expose counts and conversion ratios only - never a
 * session id. Memory is bounded by a configurable session cap.
 */

export const ACTIVATION_STAGES = [
  "install",
  "first_open",
  "sign_in",
  "device_paired",
  "push_permission",
  "run_opened",
  "approval_shown",
  "approval_decided",
] as const;

export type ActivationStage = (typeof ACTIVATION_STAGES)[number];

const STAGE_INDEX: ReadonlyMap<string, number> = new Map(
  ACTIVATION_STAGES.map((stage, index) => [stage, index]),
);

export interface ActivationEvent {
  stage: ActivationStage | string;
  /** Opaque per-install session id; never emitted in a snapshot. */
  sessionId: string;
  at?: number;
}

export interface FunnelStep {
  stage: ActivationStage;
  sessions: number;
  /** Sessions reaching this stage / sessions reaching the first stage. */
  conversionFromStart: number;
  /** Sessions reaching this stage / sessions reaching the previous stage. */
  conversionFromPrevious: number;
  /** Sessions lost between the previous stage and this one. */
  dropOffFromPrevious: number;
}

export interface FunnelSnapshot {
  totalSessions: number;
  steps: FunnelStep[];
}

export interface FunnelOptions {
  /** Bound on distinct sessions kept in memory. */
  maxSessions?: number;
  maxSessionIdLength?: number;
}

const DEFAULT_MAX_SESSIONS = 10_000;
const DEFAULT_MAX_ID = 128;

const EMAIL_LIKE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const PHONE_LIKE = /^\+?[\d\s().-]{10,}$/;

/** Opaque ids only: reject anything that could carry a person's identity. */
export function isOpaqueSessionId(
  id: string,
  maxLength = DEFAULT_MAX_ID,
): boolean {
  if (typeof id !== "string") return false;
  const trimmed = id.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) return false;
  if (EMAIL_LIKE.test(trimmed) || PHONE_LIKE.test(trimmed)) return false;
  return true;
}

function ratio(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : numerator / denominator;
}

export class ActivationFunnel {
  private readonly reached = new Map<ActivationStage, Set<string>>();
  private readonly highest = new Map<string, number>();
  private readonly maxSessions: number;
  private readonly maxSessionIdLength: number;

  constructor(options: FunnelOptions = {}) {
    this.maxSessions = Math.max(0, options.maxSessions ?? DEFAULT_MAX_SESSIONS);
    this.maxSessionIdLength = options.maxSessionIdLength ?? DEFAULT_MAX_ID;
    for (const stage of ACTIVATION_STAGES) this.reached.set(stage, new Set());
  }

  /**
   * Record one stage for one session. Returns false for an unknown stage, a
   * non-opaque session id, a session already past this stage, or when the
   * session cap is reached.
   */
  record(event: ActivationEvent): boolean {
    const index = STAGE_INDEX.get(event.stage);
    if (index === undefined) return false;
    if (
      !isOpaqueSessionId(event.sessionId, this.maxSessionIdLength)
    ) {
      return false;
    }
    const sessionId = event.sessionId.trim();

    const previous = this.highest.get(sessionId);
    if (previous === undefined) {
      if (this.highest.size >= this.maxSessions) return false;
    } else if (index <= previous) {
      // De-duplicate: one session counts at most once per stage, in order.
      return false;
    }

    this.highest.set(sessionId, index);
    this.reached.get(ACTIVATION_STAGES[index])?.add(sessionId);
    return true;
  }

  recordMany(events: readonly ActivationEvent[]): number {
    let accepted = 0;
    for (const event of events) if (this.record(event)) accepted += 1;
    return accepted;
  }

  snapshot(): FunnelSnapshot {
    const counts = ACTIVATION_STAGES.map(
      (stage) => this.reached.get(stage)?.size ?? 0,
    );
    const steps: FunnelStep[] = ACTIVATION_STAGES.map((stage, index) => {
      const sessions = counts[index];
      const previous = index === 0 ? sessions : counts[index - 1];
      return {
        stage,
        sessions,
        conversionFromStart: ratio(sessions, counts[0]),
        conversionFromPrevious: index === 0 ? 1 : ratio(sessions, previous),
        dropOffFromPrevious: index === 0 ? 0 : previous - sessions,
      };
    });
    return { totalSessions: this.highest.size, steps };
  }

  reset(): void {
    this.highest.clear();
    for (const stage of ACTIVATION_STAGES) this.reached.get(stage)?.clear();
  }
}
