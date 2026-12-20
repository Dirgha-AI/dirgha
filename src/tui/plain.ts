/**
 * Screen-reader / plain output mode.
 *
 * Linear, ASCII-safe, no-ANSI, no-spinner, no-alternate-screen rendering.
 * Used when the user passes `--plain`, sets `screenReaderMode: true` in
 * config, exports DIRGHA_PLAIN / DIRGHA_SCREEN_READER, or runs under
 * TERM=dumb. The event stream keeps the same content as the styled
 * renderer, but every marker is a literal `[label]` so status never
 * depends on colour, box-drawing characters, or animation.
 */

import type { AgentEvent } from '../kernel/types.js';
import { isPlainEnv } from './theme.js';
import { summarizeToolInput, summarizeToolOutput } from './renderer.js';

export const PLAIN_KEYBOARD_HINTS = [
  'Plain mode: type your message and press Enter.',
  'Slash commands start with / — /help lists them.',
  'Ctrl+C cancels an active turn; press it twice at an empty prompt to exit.',
  'Colours, spinners, animations and the alternate screen are disabled.',
].join('\n');

export interface PlainModeConfig {
  screenReaderMode?: boolean;
  reducedMotion?: boolean;
}

/** Resolve whether plain/screen-reader output is active. */
export function isPlainMode(
  config?: PlainModeConfig,
  env: Parameters<typeof isPlainEnv>[0] = typeof process !== 'undefined' ? process.env : undefined,
): boolean {
  return config?.screenReaderMode === true || isPlainEnv(env);
}

/** Resolve reduced-motion from config/env (`DIRGHA_REDUCED_MOTION=1`). */
export function isReducedMotion(
  config?: PlainModeConfig,
  env: Record<string, string | undefined> | undefined = typeof process !== 'undefined' ? process.env : undefined,
): boolean {
  if (config?.reducedMotion === true) return true;
  const raw = env?.DIRGHA_REDUCED_MOTION;
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

/** Strip ANSI escape sequences (CSI/OSC and 2-byte escapes). */
export function stripAnsi(input: string): string {
  // eslint-disable-next-line no-control-regex
  return input.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[@-Z\\-_])/g, '');
}

export interface PlainRendererOptions {
  showThinking?: boolean;
  write?: (chunk: string) => void;
}

/**
 * Linear event renderer. Guarantees output contains no ANSI escapes,
 * no braille spinner frames (U+2800–U+28FF), and no box-drawing chars.
 */
export function createPlainRenderer(opts: PlainRendererOptions = {}) {
  const write = opts.write ?? ((chunk: string) => {
    try {
      process.stdout.write(chunk);
    } catch (e: unknown) {
      const code = (e as { code?: string } | null)?.code;
      if (code !== 'EPIPE' && code !== 'EIO') throw e;
    }
  });
  const showThinking = opts.showThinking ?? false;
  const toolNames = new Map<string, string>();
  let thinkingOpen = false;

  return (event: AgentEvent): void => {
    switch (event.type) {
      case 'text_start':
        if (thinkingOpen) {
          write('\n');
          thinkingOpen = false;
        }
        return;
      case 'text_delta':
        write(event.delta);
        return;
      case 'text_end':
        return;
      case 'thinking_start':
        if (showThinking) {
          thinkingOpen = true;
          write('\n[thinking] ');
        }
        return;
      case 'thinking_delta':
        if (showThinking) write(event.delta);
        return;
      case 'thinking_end':
        if (showThinking && thinkingOpen) {
          thinkingOpen = false;
          write('\n');
        }
        return;
      case 'tool_exec_start': {
        toolNames.set(event.id, event.name);
        const summary = summarizeToolInput(event.name, event.input);
        write(`\n[tool] ${event.name}${summary ? ` ${summary}` : ''}\n`);
        return;
      }
      case 'tool_exec_progress':
        write(`[tool] ${event.message}\n`);
        return;
      case 'tool_exec_end': {
        const name = toolNames.get(event.id) ?? 'tool';
        toolNames.delete(event.id);
        const verdict = event.isError ? 'error' : 'done';
        write(`[tool ${verdict}] ${name} ${event.durationMs}ms\n`);
        const preview = summarizeToolOutput(event.output, event.isError);
        if (preview) write(`  ${preview}\n`);
        return;
      }
      case 'error':
        write(`\n[error] ${event.message}\n`);
        return;
      case 'turn_end':
        write('\n');
        return;
      case 'agent_end':
        return;
    }
  };
}
