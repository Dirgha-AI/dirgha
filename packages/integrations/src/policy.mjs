import { DEFAULT_APPROVAL_TTL_SECONDS, verifyApproval } from './approvals.mjs';

/**
 * Policy gate. Fail closed, in the Lokahi spirit: the model is untrusted,
 * enforcement lives outside the model's context, and missing evidence never
 * becomes permission.
 *
 * Rules, first match wins:
 *  1. Unknown connection, revoked connection, unknown tool  -> deny
 *  2. Tool not in the connection's allow-list (when set)     -> deny;
 *     explicit `allowedTools: []` denies write/spend (fail closed),
 *     `null`/undefined means unrestricted (SEC-GAP-1)
 *  3. read access                                            -> allow
 *  4. write access                                           -> allow only with human approval
 *  5. spend access                                           -> approval + amount within mandate caps:
 *     - `maxSingleAmount` (original per-call cap)            -> SPEND_LIMIT
 *     - `maxDailyAmount` / `maxMonthlyAmount` (T-317)        -> SPEND_LIMIT_WINDOW_DAILY / _MONTHLY
 *     - `fourEyesThreshold` (T-318): at/above it, a signed approval record
 *       whose approver differs from the requesting agent     -> FOUR_EYES_REQUIRED /
 *       SELF_APPROVAL / APPROVAL_EXPIRED / APPROVAL_INVALID
 *
 * Mandate schema (all fields optional, backward compatible — absent means
 * the check does not apply, exactly as before T-317/T-318):
 *   mandate.maxSingleAmount     number  per-call cap
 *   mandate.maxDailyAmount      number  rolling 24h cap (see computeSpendUsage)
 *   mandate.maxMonthlyAmount    number  rolling 30d cap
 *   mandate.fourEyesThreshold   number  spend >= this needs a signed distinct-approver record
 *   mandate.approvalTtlSeconds  number  approval record lifetime (default DEFAULT_APPROVAL_TTL_SECONDS)
 *   mandate.currency            string  informational, echoed at connect time
 *
 * Window usage is NOT trusted from the caller: the gateway derives it from
 * the persisted audit log (computeSpendUsage over allowed spend entries)
 * on every decision, so counters cannot be reset by a restart and an
 * approval minted earlier is re-checked against the window as it stands
 * when the approval is presented.
 */

/** Rolling window lengths: "daily" = trailing 24h, "monthly" = trailing 30d. */
export const DAILY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const MONTHLY_WINDOW_MS = 30 * DAILY_WINDOW_MS;

function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/** A usable mandate cap: finite, non-negative number. Anything else = unset. */
function capOf(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function toDate(value) {
  if (value instanceof Date) return value;
  if (value !== undefined && value !== null) return new Date(value);
  return new Date();
}

/**
 * Derive rolling-window spend usage for one connection from audit entries.
 * Counts policy-allowed spend entries (`decision: 'allow'`, `access:
 * 'spend'`, numeric `amount`, this connection) inside the trailing window.
 * Since SEC-GAP-1 that is the pre-fetch intent entry; the post-fetch
 * settlement/failure entries are not 'allow' and never re-count.
 * Conservative by design: an allowed spend counts even if the upstream
 * later returned an error, matching the audit's decision semantics.
 * Pre-T-317 audit entries carry no amount and therefore do not count.
 * `resetAt` is when the oldest contributing spend ages out of the window
 * (or now + window when the window is empty).
 */
export function computeSpendUsage(entries, connectionId, now = new Date()) {
  const nowMs = toDate(now).getTime();
  const windows = {
    daily: { used: 0, oldest: null, windowMs: DAILY_WINDOW_MS },
    monthly: { used: 0, oldest: null, windowMs: MONTHLY_WINDOW_MS },
  };
  for (const entry of entries ?? []) {
    if (entry.decision !== 'allow' || entry.access !== 'spend') continue;
    if (entry.connectionId !== connectionId) continue;
    if (typeof entry.amount !== 'number' || !Number.isFinite(entry.amount)) continue;
    const tsMs = Date.parse(entry.ts);
    if (Number.isNaN(tsMs) || tsMs > nowMs) continue;
    for (const w of Object.values(windows)) {
      if (tsMs > nowMs - w.windowMs) {
        w.used += entry.amount;
        if (w.oldest === null || tsMs < w.oldest) w.oldest = tsMs;
      }
    }
  }
  const finish = (w) => ({
    used: round2(w.used),
    resetAt: new Date((w.oldest ?? nowMs) + w.windowMs).toISOString(),
  });
  const daily = finish(windows.daily);
  const monthly = finish(windows.monthly);
  return {
    dailyUsed: daily.used,
    dailyResetAt: daily.resetAt,
    monthlyUsed: monthly.used,
    monthlyResetAt: monthly.resetAt,
  };
}

export function evaluatePolicy({ connection, tool, approved, amount, amountMismatch = null, agentId, approval, approvalKey, providerId, windowUsage, now }) {
  if (!connection) return deny('CONNECTION_NOT_FOUND', 'no such connection');
  if (connection.revoked) return deny('CONNECTION_REVOKED', 'connection has been revoked');
  if (!tool) return deny('TOOL_NOT_FOUND', 'no such tool');
  const allowed = connection.allowedTools;
  if (Array.isArray(allowed)) {
    if (allowed.length === 0) {
      // SEC-GAP-1: explicit empty allow-list is deny-all for write/spend,
      // not allow-all. Reads remain available; null stays unrestricted.
      if (tool.access !== 'read') {
        return deny('TOOL_NOT_ALLOWED', 'tool is not on this connection allow-list (empty allow-list denies write/spend)');
      }
    } else if (!allowed.includes(tool.id)) {
      return deny('TOOL_NOT_ALLOWED', 'tool is not on this connection allow-list');
    }
  }
  if (tool.access === 'read') {
    return { decision: 'allow', code: 'READ_ALLOWED', reason: 'read tool on an allowed connection' };
  }
  if (tool.access === 'write') {
    if (approved !== true) {
      return deny('APPROVAL_REQUIRED', 'write tools require explicit human approval');
    }
    return { decision: 'allow', code: 'WRITE_APPROVED', reason: 'human approval recorded' };
  }
  if (tool.access === 'spend') {
    const mandate = connection.mandate ?? {};
    // SEC-GAP-1: with four-eyes configured, the requesting agent identity
    // must be explicit (host-asserted). Never derive it from the approval
    // record — that auto-satisfied the self-approval check. Legacy
    // behaviour (no approval key configured) is unchanged.
    if (approvalKey && (typeof agentId !== 'string' || agentId.trim().length === 0)) {
      return deny('AGENT_ID_REQUIRED', 'spend with four-eyes approval configured requires an explicit agentId asserted by the host');
    }
    // SEC-GAP-1: the gateway binds the policy amount to the payload that
    // will actually be forwarded; a split param/payload amount is a deny.
    if (typeof amountMismatch === 'string' && amountMismatch.length > 0) {
      return deny('AMOUNT_MISMATCH', amountMismatch);
    }
    const amountValid = typeof amount === 'number' && Number.isFinite(amount) && amount >= 0;

    // Four-eyes (T-318): at/above the threshold, `approved: true` is not
    // enough — a signed record from a distinct approver is required, and it
    // is verified here, at presentation time, before any window is charged.
    const threshold = capOf(mandate.fourEyesThreshold);
    const fourEyesApplies = amountValid && threshold !== undefined && amount >= threshold;
    if (fourEyesApplies) {
      if (!approvalKey) {
        return deny('APPROVAL_KEY_NOT_CONFIGURED', 'mandate.fourEyesThreshold is set but the server has no approval signing key (DIRGHA_INTEGRATIONS_APPROVAL_KEY); refusing spend');
      }
      if (!approval || typeof approval !== 'object') {
        return deny('FOUR_EYES_REQUIRED', `spend ${amount} meets the four-eyes threshold ${threshold}; a signed approval from a human approver distinct from the requesting agent is required`);
      }
      const verdict = verifyApproval(approval, approvalKey, {
        now: toDate(now),
        ttlSeconds: capOf(mandate.approvalTtlSeconds) || DEFAULT_APPROVAL_TTL_SECONDS,
        expected: { agentId, providerId, toolId: tool.id, connectionId: connection.id, amount },
      });
      if (!verdict.ok) return deny(verdict.code, verdict.reason);
    } else if (approved !== true) {
      return deny('APPROVAL_REQUIRED', 'spend tools require explicit human approval');
    }
    if (!amountValid) {
      return deny('AMOUNT_REQUIRED', 'spend tools require a numeric amount');
    }
    const cap = capOf(mandate.maxSingleAmount);
    if (cap !== undefined && amount > cap) {
      return deny('SPEND_LIMIT', `amount ${amount} exceeds mandate cap ${cap}`);
    }
    // Cumulative rolling windows (T-317). Re-derived by the gateway from
    // the audit log for this decision, so this is also the approval-time
    // budget re-check for four-eyes spends.
    const dailyCap = capOf(mandate.maxDailyAmount);
    if (dailyCap !== undefined) {
      if (!windowUsage || typeof windowUsage.dailyUsed !== 'number') {
        return deny('SPEND_LIMIT_WINDOW_DAILY', 'daily spend usage is unavailable; refusing spend (fail closed)');
      }
      const used = round2(windowUsage.dailyUsed);
      if (round2(used + amount) > dailyCap) {
        return deny('SPEND_LIMIT_WINDOW_DAILY', `daily spend window: used ${used} + amount ${amount} exceeds cap ${dailyCap}; window resets at ${windowUsage.dailyResetAt}`);
      }
    }
    const monthlyCap = capOf(mandate.maxMonthlyAmount);
    if (monthlyCap !== undefined) {
      if (!windowUsage || typeof windowUsage.monthlyUsed !== 'number') {
        return deny('SPEND_LIMIT_WINDOW_MONTHLY', 'monthly spend usage is unavailable; refusing spend (fail closed)');
      }
      const used = round2(windowUsage.monthlyUsed);
      if (round2(used + amount) > monthlyCap) {
        return deny('SPEND_LIMIT_WINDOW_MONTHLY', `monthly spend window: used ${used} + amount ${amount} exceeds cap ${monthlyCap}; window resets at ${windowUsage.monthlyResetAt}`);
      }
    }
    // Rule ids that allowed this spend (T-319 settlement evidence): the
    // base approval rule plus every mandate rule actually configured and
    // passed for this call.
    const rules = ['SPEND_APPROVED'];
    if (cap !== undefined) rules.push('MANDATE_MAX_SINGLE_AMOUNT');
    if (dailyCap !== undefined) rules.push('MANDATE_MAX_DAILY_AMOUNT');
    if (monthlyCap !== undefined) rules.push('MANDATE_MAX_MONTHLY_AMOUNT');
    if (fourEyesApplies) rules.push('FOUR_EYES_APPROVAL');
    return { decision: 'allow', code: 'SPEND_APPROVED', reason: 'approval and mandate check passed', rules };
  }
  return deny('UNKNOWN_ACCESS', `unknown tool access class: ${tool.access}`);
}

function deny(code, reason) {
  return { decision: 'deny', code, reason };
}
