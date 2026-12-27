/**
 * Push CLI audit entries to the Dirgha gateway so they surface in the
 * web IDE dashboard under the active agent session.
 *
 * Audit sync is opt-in and off by default. It sends only when all of:
 *   1. the telemetry toggle is on (`dirgha telemetry enable`; not
 *      hard-disabled by DIRGHA_TELEMETRY=0|false|off),
 *   2. the current gateway base URL is opted in under
 *      `telemetry.auditSync.gateways` in ~/.dirgha/config.json, and
 *   3. the CLI holds an unexpired login token.
 *
 * Destination: https://api.dirgha.ai/api/agent-sessions/<session-id>/logs
 * (override the base with DIRGHA_GATEWAY_URL).
 *
 * Every function here is fire-and-forget: network errors, auth failures,
 * and timeouts are all silently swallowed. Telemetry must never crash or
 * slow down the CLI.
 */

import type { AuditEntry } from '../safety/audit-log.js';
import { drainPending } from '../safety/audit-log.js';
import { loadToken } from '../integrations/device-auth.js';
import { assertSafeFetchUrl } from '../utils/url-guard.js';
import {
  auditSyncEnabledFor,
  resolveGatewayBase,
} from '../cli/subcommands/telemetry.js';

const PUSH_TIMEOUT_MS = 5_000;

/** Whether audit sync may send to the current gateway right now. */
export function auditSyncAllowed(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return auditSyncEnabledFor(resolveGatewayBase(env));
}

/**
 * POST each audit entry to the gateway's agent-session log endpoint.
 * Returns without sending when the user has not opted in for this gateway.
 *
 * @param sessionId  The agent session ID (from AgentLoopConfig).
 * @param entries    Audit entries returned by `drainPending()`.
 * @param token      JWT bearer token from `~/.dirgha/credentials.json`.
 */
export async function pushAuditEntries(
  sessionId: string,
  entries: AuditEntry[],
  token: string,
): Promise<void> {
  if (entries.length === 0) return;

  const base = resolveGatewayBase();
  if (!auditSyncEnabledFor(base)) return;

  const url = `${base}/api/agent-sessions/${encodeURIComponent(sessionId)}/logs`;

  for (const entry of entries) {
    try {
      assertSafeFetchUrl(url);
      const body = JSON.stringify({
        kind: entry.kind,
        ts: entry.ts,
        payload: entry.payload,
        sessionId: entry.sessionId,
      });

      await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body,
        signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
      });
    } catch {
      // Swallow every error — telemetry must never throw.
      if (process.env['DIRGHA_AUDIT_DEBUG']) {
        process.stderr.write(
          `[gateway-push] failed to push entry ${entry.id}\n`,
        );
      }
    }
  }
}

/**
 * Drain pending audit entries and push them to the gateway when the user
 * has opted in. Fully fire-and-forget — never throws, never blocks the hot path.
 * Token is loaded lazily per flush so we don't cache a stale JWT.
 */
export async function flushAuditEntries(sessionId: string): Promise<void> {
  try {
    const entries = await drainPending();
    if (entries.length === 0) return;
    if (!auditSyncAllowed()) return; // opt-in off — drop silently
    const tok = await loadToken();
    if (!tok) return; // not logged in — skip silently
    await pushAuditEntries(sessionId, entries, tok.token);
  } catch {
    // Telemetry must never crash the CLI.
  }
}
