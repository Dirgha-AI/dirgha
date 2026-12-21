import { describe, expect, it } from 'vitest';
import { Writable } from 'node:stream';
import { EventEmitter } from 'node:events';
import * as React from 'react';
import { render } from 'ink';
import { HelpOverlay, KEYBOARD_SHORTCUTS } from '../ink/components/HelpOverlay.js';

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

class FakeStdin extends EventEmitter {
  isTTY = true;
  setEncoding() {}
  read(): Buffer | null {
    return null;
  }
  resume() {}
  pause() {}
  setRawMode() {
    return this;
  }
  ref() {}
  unref() {}
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function mountHelp(columns = 80, rows = 80) {
  const stdout = new CaptureStream();
  stdout.columns = columns;
  stdout.rows = rows;
  const stderr = new CaptureStream();
  const stdin = new FakeStdin();
  const ink = render(
    React.createElement(HelpOverlay, { slashCommands: [], onClose: () => {} }),
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      exitOnCtrlC: false,
      patchConsole: false,
      debug: true,
    },
  );
  await sleep(200);
  const frame =
    stdout.frames
      .map(strip)
      .map((f) => f.replace(/\n+$/, ''))
      .filter((f) => f.trim().length > 0)
      .at(-1) ?? '';
  return {
    frame,
    cleanup: async () => {
      ink.unmount();
      await sleep(80);
    },
  };
}

describe('HelpOverlay keyboard shortcut list', () => {
  it('renders every KEYBOARD_SHORTCUTS entry', async () => {
    const m = await mountHelp();
    expect(m.frame).toContain('Keyboard');
    for (const kb of KEYBOARD_SHORTCUTS) {
      expect(m.frame).toContain(kb.key);
      expect(m.frame).toContain(kb.desc);
    }
    await m.cleanup();
  });

  it('covers the keys wired in the TUI input handlers', async () => {
    // Regression guard for the stale list: each key below is handled in
    // App.tsx, InputBox.tsx, use-transcript-scroll.ts, ApprovalPrompt.tsx,
    // ModelSwitchPrompt.tsx or the overlay pickers.
    const wired = [
      'Ctrl+C',
      'Ctrl+M',
      'Ctrl+H',
      '?',
      'Ctrl+U',
      'Ctrl+Y',
      'Ctrl+T',
      'Ctrl+E',
      'Alt+M',
      'Alt+↑/↓',
      '↑ / ↓',
      'Tab / ⇧Tab',
      'PgUp / PgDn',
      'End',
      'Esc',
      'i',
      'y / a / n / d',
      'y / n / p',
    ];
    const keys = new Set(KEYBOARD_SHORTCUTS.map((kb) => kb.key));
    for (const key of wired) {
      expect(keys.has(key), `missing shortcut: ${key}`).toBe(true);
    }
  });

  it('has no duplicate entries', () => {
    const keys = KEYBOARD_SHORTCUTS.map((kb) => kb.key);
    expect(new Set(keys).size).toBe(keys.length);
  });
});
