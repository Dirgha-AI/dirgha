/**
 * Runtime status snapshot shared by `/status` and `dirgha status`.
 * Pure formatting helpers so the output is snapshot-testable without a
 * live REPL.
 */

export interface RuntimeStatusInput {
  model: string;
  provider?: string;
  sessionId: string;
  /** Wall-clock start of the process/session, epoch ms. */
  startedAtMs?: number;
  /** Injectable clock for tests. Defaults to Date.now(). */
  nowMs?: number;
  /** Tokens currently occupying the context window. */
  contextTokens?: number;
  /** Model context-window size, tokens. */
  contextWindow?: number;
}

/** Compact human duration: "42s", "5m 03s", "2h 11m". */
export function formatUptime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  const totalSeconds = Math.floor(ms / 1000);
  const seconds = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const hours = Math.floor(totalSeconds / 3600);
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  return `${seconds}s`;
}

/**
 * Context-window fill percentage, clamped to 0..100. Returns undefined
 * when either number is missing so callers can print "unknown" instead
 * of a fake 0%.
 */
export function contextPercent(
  tokens: number | undefined,
  window: number | undefined,
): number | undefined {
  if (typeof tokens !== 'number' || typeof window !== 'number') return undefined;
  if (!Number.isFinite(tokens) || !Number.isFinite(window) || window <= 0) return undefined;
  const pct = (Math.max(0, tokens) / window) * 100;
  return Math.min(100, pct);
}

function formatCount(n: number): string {
  return n.toLocaleString('en-US');
}

/** Render the status block as plain lines (no ANSI). */
export function renderRuntimeStatus(input: RuntimeStatusInput): string {
  const nowMs = input.nowMs ?? Date.now();
  const uptime =
    typeof input.startedAtMs === 'number'
      ? formatUptime(nowMs - input.startedAtMs)
      : 'unknown';
  const pct = contextPercent(input.contextTokens, input.contextWindow);
  const context =
    pct === undefined
      ? 'unknown'
      : `${pct.toFixed(1)}% (${formatCount(input.contextTokens ?? 0)} / ${formatCount(input.contextWindow ?? 0)} tokens)`;

  const rows: Array<[string, string]> = [
    ['model', input.model || 'unknown'],
    ['provider', input.provider ?? 'unknown'],
    ['session', input.sessionId || 'unknown'],
    ['context', context],
    ['uptime', uptime],
  ];
  const width = Math.max(...rows.map(([label]) => label.length));
  return [
    'Dirgha runtime status',
    ...rows.map(([label, value]) => `  ${label.padEnd(width)} : ${value}`),
  ].join('\n');
}
