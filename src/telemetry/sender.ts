/**
 * Event sender for `dirgha telemetry` opt-in users.
 *
 * Privacy: see docs/privacy/CLI-TELEMETRY.md. We only send what is
 * declared there: version, OS family, Node version, command name,
 * error class, anonymous session id. Never prompts, responses, file
 * contents, keys, or PII.
 *
 * Implementation notes:
 *   - Uses the documented first-party proxy endpoint
 *     (https://t.dirgha.ai/v1/cli) by default; `dirgha telemetry endpoint`
 *     can override it for self-hosted collectors.
 *   - The `api_key` is a public write-only project capture key. It is
 *     designed to be embedded in client code and is not a secret.
 *   - Fire-and-forget: an 8s timeout, drops silently on any error.
 *     Telemetry failure must NEVER affect the user's command.
 *   - Sender is a no-op when telemetry is disabled, when
 *     `DIRGHA_TELEMETRY` is a hard-off value, or when no session id exists.
 *   - The body is always the exact five-field envelope:
 *     `api_key`, `event`, `distinct_id`, `properties`, `timestamp`.
 */

import { platform } from 'node:os';
import { createHash } from 'node:crypto';
import {
  DEFAULT_ENDPOINT,
  readTelemetryConfig,
} from '../cli/subcommands/telemetry.js';
import { createTelemetryClient } from '../observability/telemetry.js';
import { assertSafeFetchUrlAsync } from '../utils/url-guard.js';

// Public project capture key — provided by the project owner. This is
// not a secret: it is a write-only client key that only permits event
// capture. Read access and admin operations require a separate server
// key which we never embed.
const POSTHOG_PUBLIC_KEY = 'phc_nmVd4XhA4PX8U7sk6Nwpr5xYzNAhxYQ2vZXSksfi89uD';
// 8s upper bound: long enough for cold DNS + TLS handshake on slow
// runners. Caller does NOT wait this long — main.ts caps the wait at 1s
// so the user-perceived delay is capped low.
const SEND_TIMEOUT_MS = 8000;

const COMMAND_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const ERROR_CLASS_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,59}$/;
const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+([-+][A-Za-z0-9.-]+)?$/;

/**
 * Minimal telemetry payload. We deliberately avoid os_release, arch,
 * and duration_ms — they add fingerprinting surface without giving us
 * actionable signal at our scale. If a real bug needs that detail we
 * ask the user to file an issue with `dirgha doctor` output instead.
 *
 * Properties total:
 *   - version:      semver of @dirgha/code (or "unknown")
 *   - os:           'linux' | 'macos' | 'win' | 'other'  (no kernel version)
 *   - node:         'v22' | 'v20' | 'v18'                 (major only)
 *   - command:      sanitised verb on cli_command; optional on cli_error
 *   - error_class:  only on cli_error events (no message, no stack)
 */
export interface TelemetryEvent {
  event: string;
  command?: string;
  version: string;
  os: string;
  node: string;
  error_class?: string;
}

/**
 * Stable, anonymous distinct_id. Hashed from the session id we minted
 * on opt-in (~/.dirgha/telemetry-id) so the value never leaves the user's
 * machine in raw form. SHA-256 truncated to 16 hex chars (64 bits) — large
 * enough to avoid collisions in our cohort, small enough to fit in a row.
 */
function distinctId(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 16);
}

/** Sanitise the command verb: trim/lowercase, strict allowlist, else "other". */
function sanitizeCommand(command: string | undefined): string {
  if (typeof command !== 'string') return 'other';
  const normalized = command.trim().toLowerCase();
  return COMMAND_RE.test(normalized) ? normalized : 'other';
}

/** Sanitise an error class name; never accept messages or stacks. */
function sanitizeErrorClass(errorClass: string | undefined): string {
  if (typeof errorClass !== 'string') return 'Error';
  return ERROR_CLASS_RE.test(errorClass) ? errorClass : 'Error';
}

/** Sanitise the CLI version; anything non-semver-ish becomes "unknown". */
function sanitizeVersion(version: string | undefined): string {
  if (typeof version !== 'string') return 'unknown';
  return VERSION_RE.test(version) ? version : 'unknown';
}

/** Map raw `os.platform()` to the four buckets we care about. Anything
 *  else falls into 'other' so we never emit raw kernel strings. */
function osBucket(plat: string): string {
  const normalized = plat.trim().toLowerCase();
  if (normalized === 'linux') return 'linux';
  if (normalized === 'darwin' || normalized === 'macos') return 'macos';
  if (normalized === 'win32' || normalized === 'win' || normalized === 'windows') {
    return 'win';
  }
  return 'other';
}

/** Major Node version only — drops the patch level so we can't fingerprint
 *  from Node releases beyond what we actually need to detect regressions. */
function nodeMajor(v: string | undefined): string {
  if (typeof v !== 'string') return 'unknown';
  const m = v.trim().match(/^v?(\d+)/);
  return m ? `v${m[1]}` : 'unknown';
}

/** Build the properties object — strictly the minimal, sanitised fields. */
function buildProperties(ev: TelemetryEvent): Record<string, string> {
  const out: Record<string, string> = {
    version: sanitizeVersion(ev.version),
    os: osBucket(ev.os),
    node: nodeMajor(ev.node),
  };
  if (ev.event === 'cli_command') {
    out.command = sanitizeCommand(ev.command);
  } else if (ev.event === 'cli_error') {
    if (ev.command !== undefined) out.command = sanitizeCommand(ev.command);
    out.error_class = sanitizeErrorClass(ev.error_class);
  }
  return out;
}

/**
 * Send a single event. Returns true on success, false otherwise (incl.
 * when telemetry is disabled or the event name is unknown). Never throws
 * — telemetry must never affect the calling code path.
 */
export async function sendEvent(ev: TelemetryEvent): Promise<boolean> {
  try {
    if (ev.event !== 'cli_command' && ev.event !== 'cli_error') return false;

    const cfg = readTelemetryConfig();
    // No anonymous id means the user never opted in: nothing to send.
    if (!cfg.sessionId) return false;

    const endpoint =
      typeof cfg.endpoint === 'string' && /^https?:\/\//i.test(cfg.endpoint)
        ? cfg.endpoint
        : DEFAULT_ENDPOINT;

    const body = {
      api_key: POSTHOG_PUBLIC_KEY,
      event: ev.event,
      distinct_id: distinctId(cfg.sessionId),
      properties: buildProperties(ev),
      timestamp: new Date().toISOString(),
    };

    // The opt-in gate lives in observability/telemetry.ts: when telemetry
    // is off the injected sender below is never invoked, so there is zero
    // network activity. The sender is a dependency, not a global, which is
    // what makes that boundary testable.
    const client = createTelemetryClient(
      {
        enabled: cfg.enabled,
        hardDisabled: cfg.hardDisabled,
        endpoint,
        sessionId: cfg.sessionId,
      },
      async (payload, url) => {
        // AbortSignal.timeout() is the Node 20+ idiomatic way; behaves better
        // than manual setTimeout+AbortController (which was firing prematurely
        // in observed runs — the modern helper handles edge cases like the
        // signal already being aborted at fetch-init time).
        await assertSafeFetchUrlAsync(url);
        const r = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          redirect: 'manual',
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        });
        return r.ok;
      },
    );
    return await client.emit(body);
  } catch (e) {
    // Swallow EVERY error. Network drop, DNS fail, malformed config —
    // none of it should bubble up to the user. Telemetry is non-essential.
    if (process.env.DIRGHA_TELEMETRY_DEBUG) {
      // Diagnostic-only path; default builds keep this silent.
      console.error('[telemetry] send failed:', (e as Error).message);
    }
    return false;
  }
}

/** Convenience for command-launch events. Five-field minimum payload. */
export async function trackCommand(command: string, version: string): Promise<boolean> {
  return sendEvent({
    event: 'cli_command',
    command,
    version,
    os: osBucket(platform()),
    node: nodeMajor(process.version),
  });
}

/** Convenience for error events. Six-field payload (adds error_class). */
export async function trackError(errorClass: string, command: string, version: string): Promise<boolean> {
  return sendEvent({
    event: 'cli_error',
    command,
    version,
    error_class: errorClass,
    os: osBucket(platform()),
    node: nodeMajor(process.version),
  });
}

/**
 * Test hook — the unit tests assert that disabled config + missing
 * sessionId both short-circuit before any network call, and that
 * sanitisation produces only safe values.
 */
export const __test = {
  distinctId,
  buildProperties,
  sanitizeCommand,
  sanitizeErrorClass,
  sanitizeVersion,
  osBucket,
  nodeMajor,
  POSTHOG_PUBLIC_KEY,
  DEFAULT_ENDPOINT,
};
