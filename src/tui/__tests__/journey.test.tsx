/**
 * TUI journey: help overlay open → filter → close → transcript navigation.
 *
 * Journey-level companion to help-overlay.test.tsx (which checks the shortcut
 * list in isolation). It mounts the real HelpOverlay and the real
 * useTranscriptScroll hook under Ink's renderer, sends keystrokes through a
 * fake TTY stdin, and asserts on the rendered frames.
 *
 * Ink 7 reads stdin through the `readable` event + read(), so the input stream
 * here is a PassThrough with isTTY/setRawMode instead of the bare
 * EventEmitter used by the static component tests.
 */

import { describe, expect, it } from 'vitest';
import { PassThrough, Writable } from 'node:stream';
import * as React from 'react';
import { Box, Text, render, useInput } from 'ink';
import {
  HelpOverlay,
  type HelpSlashCommand,
} from '../ink/components/HelpOverlay.js';
import { useTranscriptScroll } from '../ink/use-transcript-scroll.js';

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[=>]/g;
const strip = (s: string): string => s.replace(ANSI, '').replace(/\r/g, '');

class CaptureStream extends Writable {
  frames: string[] = [];
  columns = 80;
  rows = 80;
  isTTY = true;

  _write(chunk: Buffer, _enc: string, cb: () => void): void {
    this.frames.push(chunk.toString('utf8'));
    cb();
  }
  cursorTo() {}
  clearLine() {}
  moveCursor() {}
  getWindowSize() {
    return [this.columns, this.rows];
  }
}

class FakeTtyInput extends PassThrough {
  isTTY = true;
  setRawMode(): this {
    return this;
  }
  ref(): void {}
  unref(): void {}
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const SLASH_COMMANDS: HelpSlashCommand[] = [
  { name: 'help', description: 'Show this overlay', group: 'navigation' },
  { name: 'login', description: 'Authenticate a provider', group: 'auth' },
  { name: 'session', description: 'List, resume or close sessions', group: 'session' },
  { name: 'theme', description: 'Switch the colour theme', group: 'config' },
];

const TURNS = Array.from({ length: 30 }, (_, i) => `turn-${i + 1}`);
const VISIBLE_TURNS = 8;

/**
 * Minimal journey app: a transcript scroller plus the help overlay. '?' opens
 * help (the App.tsx binding when the input is empty); Esc closes it because
 * HelpOverlay owns that key while it is mounted.
 */
function Journey(): React.JSX.Element {
  const [helpOpen, setHelpOpen] = React.useState(false);
  const scroll = useTranscriptScroll(TURNS.length, VISIBLE_TURNS, true, false);

  useInput(
    (input, key) => {
      if (input === '?' || (key.ctrl && input === 'h')) setHelpOpen(true);
    },
    { isActive: !helpOpen },
  );

  if (helpOpen) {
    return React.createElement(HelpOverlay, {
      slashCommands: SLASH_COMMANDS,
      onClose: () => setHelpOpen(false),
    });
  }

  const start = Math.max(0, scroll.pinnedEndIdx - VISIBLE_TURNS);
  const visible = TURNS.slice(start, scroll.pinnedEndIdx);
  return React.createElement(
    Box,
    { flexDirection: 'column' },
    visible.map((turn) => React.createElement(Text, { key: turn }, turn)),
    React.createElement(
      Text,
      { key: 'scroll-status' },
      `below=${scroll.belowCount} ${scroll.isAtBottom ? 'tail' : 'paused'}`,
    ),
  );
}

function mountJourney(columns = 80, rows = 80) {
  const stdout = new CaptureStream();
  stdout.columns = columns;
  stdout.rows = rows;
  const stderr = new CaptureStream();
  const stdin = new FakeTtyInput();
  const ink = render(React.createElement(Journey), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stderr: stderr as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    exitOnCtrlC: false,
    patchConsole: false,
    debug: true,
  });

  const lastFrame = (): string =>
    stdout.frames
      .map(strip)
      .map((f) => f.replace(/\n+$/, ''))
      .filter((f) => f.trim().length > 0)
      .at(-1) ?? '';

  return {
    stdout,
    stdin,
    lastFrame,
    async waitFor(
      predicate: (frame: string) => boolean,
      label: string,
      timeoutMs = 3000,
    ): Promise<string> {
      const started = Date.now();
      for (;;) {
        const frame = lastFrame();
        if (predicate(frame)) return frame;
        if (Date.now() - started > timeoutMs) {
          throw new Error(`timed out waiting for ${label}; last frame:\n${frame}`);
        }
        await sleep(25);
      }
    },
    async cleanup(): Promise<void> {
      ink.unmount();
      await sleep(80);
    },
  };
}

describe('TUI journey: help overlay and transcript navigation', () => {
  it('opens help, filters commands, closes with Esc and scrolls the transcript', async () => {
    const m = mountJourney();
    try {
      // Let Ink attach the stdin reader and run the input-handler effects.
      await sleep(100);

      const initial = await m.waitFor(
        (f) => f.includes('turn-30') && f.includes('below=0 tail'),
        'initial transcript tail',
      );
      // Eight visible turns ending at the live tail.
      expect(initial).toContain('turn-23');
      expect(initial).not.toContain('turn-22');

      // '?' opens the help overlay.
      m.stdin.write('?');
      const help = await m.waitFor(
        (f) => f.includes('Keyboard') && f.includes('/session'),
        'help overlay',
      );
      expect(help).toContain('4 commands');
      expect(help).not.toContain('turn-30');

      // Type-to-filter, one keypress at a time: Ink delivers a whole chunk as
      // one input event, and HelpOverlay only filters single-character input.
      for (const [index, char] of [...'sess'].entries()) {
        m.stdin.write(char);
        await m.waitFor(
          (f) => f.includes(`filter: "${'sess'.slice(0, index + 1)}"`),
          `filter prefix ${index + 1}`,
        );
      }
      const filtered = m.lastFrame();
      expect(filtered).toContain('1 command');
      expect(filtered).toContain('/session');
      expect(filtered).not.toContain('/login');

      // Esc closes the overlay and returns to the live transcript tail.
      m.stdin.write('\u001B');
      const closed = await m.waitFor(
        (f) => !f.includes('Keyboard') && f.includes('turn-30'),
        'help closed',
      );
      expect(closed).toContain('below=0 tail');

      // PgUp pauses the live tail; PgDn returns to it.
      m.stdin.write('\u001B[5~');
      const scrolled = await m.waitFor(
        (f) => /below=[1-9]\d* paused/.test(f),
        'transcript scrolled up',
      );
      expect(scrolled).not.toContain('turn-30');

      m.stdin.write('\u001B[6~');
      const backToTail = await m.waitFor(
        (f) => f.includes('below=0 tail') && f.includes('turn-30'),
        'transcript back at tail',
      );
      expect(backToTail).toContain('turn-30');
    } finally {
      await m.cleanup();
    }
  });
});
