/**
 * The 45-second approval window, counted against the server's clock.
 *
 * The desktop's clock and the control plane's clock are two different clocks.
 * A countdown computed from `Date.now()` drifts by whatever the skew is, and
 * the failure that produces is the worst kind: the button says four seconds
 * remain when the server has already refused with 410. `GET /api/v1/approvals`
 * returns `serverTime`, so every countdown measures from that instead, and the
 * window is derived from `expiresAt` — never from a locally stored start time.
 */

import type { ApprovalRecord, ApprovalStatus } from "./controlPlaneContract";

/** Server clock minus local clock, in milliseconds, sampled at response time. */
export function serverOffset(serverTime: string, localNowMs = Date.now()): number {
  const parsed = Date.parse(serverTime);
  return Number.isFinite(parsed) ? parsed - localNowMs : 0;
}

export function serverNow(nowMs: number, offsetMs: number): number {
  return nowMs + offsetMs;
}

export function remainingSeconds(
  approval: Pick<ApprovalRecord, "status" | "expiresAt">,
  nowMs: number,
  offsetMs: number,
): number {
  if (approval.status !== "pending") return 0;
  const expires = Date.parse(approval.expiresAt);
  if (!Number.isFinite(expires)) return 0;
  const remaining = Math.floor((expires - serverNow(nowMs, offsetMs)) / 1000);
  return remaining > 0 ? remaining : 0;
}

/**
 * What the row is right now. A pending row whose window has closed is expired
 * even before the server reaps it, and the UI says so rather than offering a
 * button that can only 410.
 */
export function liveStatus(
  approval: Pick<ApprovalRecord, "status" | "expiresAt">,
  nowMs: number,
  offsetMs: number,
): ApprovalStatus {
  if (approval.status !== "pending") return approval.status;
  return remainingSeconds(approval, nowMs, offsetMs) > 0 ? "pending" : "expired";
}

/** `45s`, `9s`, `0s` — the unit the drawer is counting in. */
export function formatRemaining(seconds: number): string {
  const clamped = Math.max(0, Math.floor(seconds));
  return `${clamped}s`;
}

/** Fraction of the window still open, for a bar that only ever shrinks. */
export function windowProgress(ttlSeconds: number, remaining: number): number {
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) return 0;
  return Math.min(1, Math.max(0, remaining / ttlSeconds));
}
