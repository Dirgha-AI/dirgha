/**
 * Notification boundary for the CLI/TUI.
 *
 * One service fans a small, typed event (`task_complete`,
 * `approval_needed`, `error`) out to pluggable sinks. Terminal (OSC 777)
 * and desktop sinks are built in; both are injectable so tests assert the
 * exact bytes/commands without touching a real terminal or spawning
 * anything. Everything leaving the service is sanitised first:
 *
 *   - control characters are stripped, so a title can never inject a
 *     terminal escape sequence;
 *   - credential-looking substrings (API keys, bearer tokens,
 *     `token=...`, plus any explicitly supplied secret values) are
 *     redacted;
 *   - title/body are truncated to a terminal-friendly length.
 *
 * Notifications are opt-in outside a TTY: `resolveNotificationConfig`
 * defaults `enabled` to `isTTY`, so piped/headless runs stay silent
 * unless the user explicitly turns them on.
 */

import { spawn } from "node:child_process";

import type { ApprovalBus, AgentEvent } from "../kernel/types.js";
import type { EventStream } from "../kernel/event-stream.js";

export type NotificationKind = "task_complete" | "approval_needed" | "error";

export const NOTIFICATION_KINDS: readonly NotificationKind[] = [
  "task_complete",
  "approval_needed",
  "error",
];

export interface NotificationEvent {
  kind: NotificationKind;
  title: string;
  body?: string;
}

export interface NotificationConfig {
  /** Master switch. Defaults to `isTTY`. */
  enabled?: boolean;
  /** Desktop notifications (spawns a platform helper). Default false. */
  desktop?: boolean;
  /** Terminal OSC notification. Default true when enabled. */
  terminal?: boolean;
  /** Restrict to these kinds. Default: all. */
  events?: NotificationKind[];
}

export interface ResolvedNotificationConfig {
  enabled: boolean;
  desktop: boolean;
  terminal: boolean;
  events: ReadonlySet<NotificationKind>;
}

/** Resolve user config against environment defaults. */
export function resolveNotificationConfig(
  partial: NotificationConfig | undefined,
  opts: { isTTY?: boolean } = {},
): ResolvedNotificationConfig {
  const isTTY = opts.isTTY ?? process.stdout.isTTY === true;
  const enabled = partial?.enabled ?? isTTY;
  const validKinds = (partial?.events ?? []).filter(
    (k): k is NotificationKind =>
      (NOTIFICATION_KINDS as readonly string[]).includes(k),
  );
  return {
    enabled,
    desktop: enabled && (partial?.desktop ?? false),
    terminal: enabled && (partial?.terminal ?? true),
    events: new Set(validKinds.length > 0 ? validKinds : NOTIFICATION_KINDS),
  };
}

// ── Sanitisation ─────────────────────────────────────────────────────

const MAX_TITLE = 120;
const MAX_BODY = 400;

/** Patterns that look like credentials. Order matters: specific first. */
const SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g, "[redacted-key]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{10,}\b/g, "[redacted-token]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, "[redacted-token]"],
  [/\bAKIA[0-9A-Z]{12,}\b/g, "[redacted-key]"],
  [/\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, "Bearer [redacted]"],
  [
    /\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|passwd)\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)/gi,
    "$1[redacted]",
  ],
];

/**
 * Collect secret-looking values from the environment so notifications can
 * redact known BYOK keys even when they do not match a generic token shape.
 * Variable names are matched conservatively; short values are ignored by
 * `redactNotificationText`.
 */
export function collectNotificationSecrets(
  env: Record<string, string | undefined> = process.env,
): string[] {
  const SENSITIVE = /(?:API_KEY|_KEY|_TOKEN|TOKEN_|SECRET|PASSWORD|CREDENTIAL|_AUTH)/i;
  const out: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (!value || value.length < 6) continue;
    if (!SENSITIVE.test(name)) continue;
    // Skip benign bootstrap paths/values that only share a suffix.
    if (name === "SSH_AUTH_SOCK" || name === "SSH_AGENT_PID") continue;
    out.push(value);
  }
  return out;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Remove C0/C1 control characters (keeps normal whitespace). */
export function stripControlChars(value: string): string {
   
  return value.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g, "");
}

/**
 * Redact credential-looking substrings. `extraSecrets` covers values the
 * caller knows about (e.g. configured provider keys) that no regex would
 * recognise; values shorter than 6 chars are ignored to avoid nuking
 * ordinary words.
 */
export function redactNotificationText(
  value: string,
  extraSecrets: Iterable<string> = [],
): string {
  let out = stripControlChars(value);
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  for (const secret of extraSecrets) {
    if (typeof secret !== "string" || secret.length < 6) continue;
    out = out.replace(new RegExp(escapeRegExp(secret), "g"), "[redacted]");
  }
  return out;
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/** Sanitise one event at the service boundary. */
export function sanitizeNotificationEvent(
  event: NotificationEvent,
  extraSecrets: Iterable<string> = [],
): NotificationEvent {
  const title =
    truncate(redactNotificationText(event.title, extraSecrets), MAX_TITLE) ||
    "(untitled)";
  const body =
    event.body === undefined
      ? undefined
      : truncate(redactNotificationText(event.body, extraSecrets), MAX_BODY);
  return body === undefined ? { kind: event.kind, title } : { kind: event.kind, title, body };
}

// ── Sinks ───────────────────────────────────────────────────────────

export interface NotificationSink {
  name: string;
  /** Used to honour the terminal/desktop switches in config. */
  kind?: "terminal" | "desktop";
  notify(event: NotificationEvent): void | Promise<void>;
}

export interface TerminalNotificationSinkOptions {
  write: (chunk: string) => void;
  isTTY?: boolean;
}

/**
 * Emit an OSC 777 notification (rxvt-unicode, kitty, wezterm, foot, ...).
 * Non-TTY output is a no-op: writing escapes into a pipe would corrupt it.
 */
export function createTerminalNotificationSink(
  opts: TerminalNotificationSinkOptions,
): NotificationSink {
  const isTTY = opts.isTTY ?? true;
  return {
    name: "terminal",
    kind: "terminal",
    notify(event) {
      if (!isTTY) return;
      const title = event.title.replace(/;/g, ":");
      const body = (event.body ?? "").replace(/;/g, ":");
      opts.write(`\x1b]777;notify;${title};${body}\x07`);
    },
  };
}

export interface SpawnedProcessLike {
  once?(event: string, listener: (...args: unknown[]) => void): unknown;
  unref?(): void;
}

export type NotificationSpawn = (
  command: string,
  args: string[],
  options: { detached?: boolean; stdio?: "ignore" },
) => SpawnedProcessLike;

export interface DesktopNotificationSinkOptions {
  platform?: NodeJS.Platform;
  spawn?: NotificationSpawn;
  env?: Record<string, string | undefined>;
  onError?: (message: string) => void;
}

function defaultSpawn(
  command: string,
  args: string[],
  options: { detached?: boolean; stdio?: "ignore" },
): SpawnedProcessLike {
  const child = spawn(command, args, {
    detached: options.detached ?? true,
    stdio: "ignore",
  });
  // A missing helper binary must never crash the CLI with an unhandled
  // 'error' event.
  child.on("error", () => {});
  return child;
}

function appleScriptString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * Best-effort desktop notification. Linux uses notify-send (only when a
 * display is present), macOS uses osascript. Windows has no built-in
 * toast helper and is a no-op here — the terminal sink still works.
 */
export function createDesktopNotificationSink(
  opts: DesktopNotificationSinkOptions = {},
): NotificationSink {
  const platform = opts.platform ?? process.platform;
  const run = opts.spawn ?? defaultSpawn;
  const env = opts.env ?? process.env;
  return {
    name: "desktop",
    kind: "desktop",
    notify(event) {
      const title = event.title;
      const body = event.body ?? "";
      let command: string;
      let args: string[];
      if (platform === "linux") {
        if (!env["DISPLAY"] && !env["WAYLAND_DISPLAY"]) return;
        command = "notify-send";
        args = [title, body];
      } else if (platform === "darwin") {
        command = "osascript";
        args = [
          "-e",
          `display notification ${appleScriptString(body)} with title ${appleScriptString(title)}`,
        ];
      } else {
        return;
      }
      try {
        run(command, args, { detached: true, stdio: "ignore" }).unref?.();
      } catch (err) {
        opts.onError?.(
          `desktop notification failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  };
}

// ── Service ─────────────────────────────────────────────────────────

export interface NotificationDelivery {
  event: NotificationEvent;
  deliveredTo: string[];
  skipped?: "disabled" | "filtered";
}

export interface NotificationServiceOptions {
  config?: NotificationConfig;
  sinks: NotificationSink[];
  isTTY?: boolean;
  /** Known secret values to redact in addition to the pattern list. */
  secrets?: Iterable<string>;
  onError?: (message: string) => void;
}

/** Fans sanitised events out to the configured sinks. */
export class NotificationService {
  readonly config: ResolvedNotificationConfig;
  private readonly sinks: NotificationSink[];
  private readonly secrets: string[];
  private readonly onError?: (message: string) => void;

  constructor(opts: NotificationServiceOptions) {
    this.config = resolveNotificationConfig(opts.config, {
      isTTY: opts.isTTY,
    });
    this.sinks = opts.sinks;
    this.secrets = [...(opts.secrets ?? [])];
    if (opts.onError) this.onError = opts.onError;
  }

  async notify(event: NotificationEvent): Promise<NotificationDelivery> {
    const sanitized = sanitizeNotificationEvent(event, this.secrets);
    if (!this.config.enabled) {
      return { event: sanitized, deliveredTo: [], skipped: "disabled" };
    }
    if (!this.config.events.has(sanitized.kind)) {
      return { event: sanitized, deliveredTo: [], skipped: "filtered" };
    }
    const deliveredTo: string[] = [];
    for (const sink of this.sinks) {
      if (sink.kind === "terminal" && !this.config.terminal) continue;
      if (sink.kind === "desktop" && !this.config.desktop) continue;
      try {
        await sink.notify(sanitized);
        deliveredTo.push(sink.name);
      } catch (err) {
        this.onError?.(
          `notification sink ${sink.name} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return { event: sanitized, deliveredTo };
  }
}

/** Build a service from config with the standard terminal+desktop sinks. */
export function createNotificationService(
  opts: NotificationServiceOptions,
): NotificationService {
  return new NotificationService(opts);
}

// ── Bridges ─────────────────────────────────────────────────────────

/**
 * Wrap an approval bus so a pending approval also fires a notification
 * before the blocking prompt. The wrapped bus is otherwise identical.
 */
export function notifyApprovalBus(
  bus: ApprovalBus,
  service: NotificationService,
): ApprovalBus {
  return {
    requiresApproval: (toolName, input) => bus.requiresApproval(toolName, input),
    ...(bus.canPrompt ? { canPrompt: () => bus.canPrompt!() } : {}),
    async request(req) {
      void service.notify({
        kind: "approval_needed",
        title: `Approval needed: ${req.tool}`,
        body: req.summary,
      });
      return bus.request(req);
    },
  };
}

/**
 * Subscribe to agent events and notify on turn completion and errors.
 * Returns an unsubscribe function.
 */
export function notifyOnAgentEvents(
  events: EventStream,
  service: NotificationService,
): () => void {
  return events.subscribe((event: AgentEvent) => {
    if (event.type === "agent_end") {
      void service.notify({
        kind: "task_complete",
        title: "Dirgha turn complete",
        body: `stop=${event.stopReason} in=${event.usage.inputTokens} out=${event.usage.outputTokens}`,
      });
    } else if (event.type === "error") {
      void service.notify({
        kind: "error",
        title: "Dirgha error",
        body: event.message,
      });
    }
  });
}
