import { describe, expect, it, vi } from 'vitest';
import { PassThrough, Writable } from 'node:stream';
import * as React from 'react';
import { render } from 'ink';
import { DiffView } from '../ink/components/DiffView.js';
import type { DiffSnapshot } from '../../diff/types.js';

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[=>]/g;
const strip = (s: string): string => s.replace(ANSI, '').replace(/\r/g, '');

class CaptureStream extends Writable {
  frames: string[] = [];
  columns = 100;
  rows = 24;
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
  ref(): this {
    return this;
  }
  unref(): this {
    return this;
  }
}

function hunk(header: string, start: number) {
  return {
    header,
    oldStart: start,
    oldLines: 3,
    newStart: start,
    newLines: 3,
    lines: [
      { kind: 'context' as const, text: `context ${start}`, oldNo: start, newNo: start },
      { kind: 'del' as const, text: `old ${start}`, oldNo: start + 1 },
      { kind: 'add' as const, text: `new ${start}`, newNo: start + 1 },
    ],
  };
}

const SNAPSHOT: DiffSnapshot = {
  scope: 'working',
  files: [
    {
      path: 'src/app.ts',
      status: 'modified',
      additions: 1,
      deletions: 1,
      hunks: [hunk('@@ -1,3 +1,3 @@', 1)],
    },
    {
      path: 'src/other.ts',
      status: 'modified',
      additions: 2,
      deletions: 2,
      hunks: [hunk('@@ -1,3 +1,3 @@', 1), hunk('@@ -40,3 +40,3 @@', 40)],
    },
  ],
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function mountInteractive(columns = 100, rows = 24, onReviewedChange = vi.fn(), onExit = vi.fn()) {
  const stdout = new CaptureStream();
  stdout.columns = columns;
  stdout.rows = rows;
  const stderr = new CaptureStream();
  const stdin = new FakeTtyInput();
  const ink = render(
    React.createElement(DiffView, {
      snapshot: SNAPSHOT,
      interactive: true,
      onReviewedChange,
      onExit,
    }),
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      exitOnCtrlC: false,
      patchConsole: false,
      debug: true,
    },
  );
  const nonEmptyFrames = (): string[] =>
    stdout.frames
      .map(strip)
      .map((f) => f.replace(/\n+$/, ''))
      .filter((f) => f.trim().length > 0);
  const lastFrame = (): string => nonEmptyFrames().at(-1) ?? '';
  const waitFor = async (predicate: (frame: string) => boolean, label: string): Promise<string> => {
    const started = Date.now();
    for (;;) {
      const frame = lastFrame();
      if (predicate(frame)) return frame;
      if (Date.now() - started > 2500) throw new Error(`timed out waiting for ${label}: ${frame}`);
      await sleep(20);
    }
  };
  const press = async (ch: string, expect?: (frame: string) => boolean, label = ch): Promise<string> => {
    stdin.write(ch);
    if (expect) return waitFor(expect, label);
    await sleep(40);
    return lastFrame();
  };
  return {
    onReviewedChange,
    onExit,
    lastFrame,
    waitFor,
    press,
    cleanup: async () => {
      ink.unmount();
      await sleep(80);
    },
  };
}

describe('DiffView interactive review', () => {
  it('opens on the first file and moves between files with n and p', async () => {
    const m = mountInteractive(100, 24);
    await m.waitFor((f) => f.includes('Review · file 1/2 · src/app.ts'), 'initial file');
    expect(m.lastFrame()).toContain('hunk 1/1 · unreviewed');

    const second = await m.press('n', (f) => f.includes('Review · file 2/2 · src/other.ts'), 'next file');
    expect(second).toContain('hunk 1/2');
    expect(second).toContain('new 1');

    const first = await m.press('p', (f) => f.includes('Review · file 1/2 · src/app.ts'), 'previous file');
    expect(first).toContain('new 1');
    await m.cleanup();
  });

  it('navigates hunks and scrolls the selected hunk to the top of the viewport', async () => {
    const m = mountInteractive(100, 24);
    await m.waitFor((f) => f.includes('file 1/2'), 'initial file');
    await m.press('n', (f) => f.includes('file 2/2'), 'second file');

    const bodyLines = (frame: string): string[] => frame.split('\n').slice(1, -1);
    expect(bodyLines(m.lastFrame()).some((line) => line.includes('@@ -1,3 +1,3 @@'))).toBe(true);

    const next = await m.press('j', (f) => f.includes('hunk 2/2'), 'second hunk');
    // The second hunk (not the first) is the top body line once navigated to.
    expect(bodyLines(next)[0]).toContain('@@ -40,3 +40,3 @@');

    const back = await m.press('k', (f) => f.includes('hunk 1/2'), 'first hunk');
    expect(bodyLines(back)[0]).toContain('@@ -1,3 +1,3 @@');
    await m.cleanup();
  });

  it('marks a file reviewed and calls onReviewedChange with the new set', async () => {
    const m = mountInteractive(100, 24);
    await m.waitFor((f) => f.includes('unreviewed'), 'initial state');

    const marked = await m.press('m', (f) => f.includes('· reviewed'), 'reviewed');
    expect(marked).toContain('src/app.ts · hunk 1/1 · reviewed');
    expect(m.onReviewedChange).toHaveBeenCalledTimes(1);
    expect(m.onReviewedChange.mock.calls[0]?.[0]).toBe('src/app.ts');
    expect(m.onReviewedChange.mock.calls[0]?.[1]).toBe(true);
    expect([...(m.onReviewedChange.mock.calls[0]?.[2] as Set<string>)]).toEqual(['src/app.ts']);

    const unmarked = await m.press('m', (f) => f.includes('unreviewed'), 'unreviewed again');
    expect(unmarked).toContain('unreviewed');
    expect(m.onReviewedChange).toHaveBeenCalledTimes(2);
    expect(m.onReviewedChange.mock.calls[1]?.[1]).toBe(false);
    await m.cleanup();
  });

  it('toggles split and unified with s', async () => {
    const m = mountInteractive(100, 24);
    await m.waitFor((f) => f.includes('Review · file 1/2'), 'initial frame');
    // Auto at 100 columns is split; s switches to unified.
    expect(m.lastFrame()).toContain('new 1');

    await m.press('s');
    await m.waitFor((f) => f.includes('Review · file 1/2'), 'after toggle');
    const afterFirst = m.lastFrame();
    expect(afterFirst).not.toContain(' │ ');

    await m.press('s');
    await m.waitFor((f) => f.includes('Review · file 1/2'), 'after second toggle');
    expect(m.lastFrame()).not.toBe(afterFirst);
    await m.cleanup();
  });

  it('closes on q through onExit', async () => {
    const m = mountInteractive(100, 24);
    await m.waitFor((f) => f.includes('Review · file 1/2'), 'initial frame');
    await m.press('q');
    expect(m.onExit).toHaveBeenCalledTimes(1);
    await m.cleanup();
  });

  it('cycles files with a left click on the header row', async () => {
    const m = mountInteractive(100, 24);
    await m.waitFor((f) => f.includes('Review · file 1/2 · src/app.ts'), 'initial file');
    const next = await m.press(
      '\x1b[<0;5;1M',
      (f) => f.includes('Review · file 2/2 · src/other.ts'),
      'clicked file',
    );
    expect(next).toContain('Review · file 2/2 · src/other.ts');
    await m.cleanup();
  });

  it('scrolls the diff with the mouse wheel', async () => {
    const m = mountInteractive(100, 5);
    await m.waitFor((f) => f.includes('Review · file 1/2'), 'initial frame');
    await m.press('n', (f) => f.includes('file 2/2'), 'second file');
    const before = m.lastFrame();
    const after = await m.press('\x1b[<65;10;5M', (f) => f !== before, 'wheel down');
    const bodyBefore = before.split('\n').slice(1, -1);
    const bodyAfter = after.split('\n').slice(1, -1);
    expect(bodyAfter[0]).not.toBe(bodyBefore[0]);
    expect(after).toContain('@@ -40,3 +40,3 @@');
    await m.cleanup();
  });

  it('opens the context menu on right click and marks reviewed on left click', async () => {
    const m = mountInteractive(100, 24);
    await m.waitFor((f) => f.includes('unreviewed'), 'initial state');
    await m.press(
      '\x1b[<2;10;5M',
      (f) => f.includes('Context menu: [Mark reviewed]'),
      'context menu',
    );
    const marked = await m.press(
      '\x1b[<0;10;5M',
      (f) => f.includes('· reviewed'),
      'menu applied',
    );
    expect(marked).not.toContain('Context menu:');
    expect(m.onReviewedChange).toHaveBeenCalledTimes(1);
    expect(m.onReviewedChange.mock.calls[0]?.[0]).toBe('src/app.ts');
    expect(m.onReviewedChange.mock.calls[0]?.[1]).toBe(true);
    await m.cleanup();
  });
});
