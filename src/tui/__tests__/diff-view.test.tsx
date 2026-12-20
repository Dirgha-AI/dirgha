import { describe, expect, it } from 'vitest';
import { Writable } from 'node:stream';
import { EventEmitter } from 'node:events';
import * as React from 'react';
import { render } from 'ink';
import { DiffView } from '../ink/components/DiffView.js';
import { renderDiffLines } from '../../diff/render.js';
import type { DiffSnapshot } from '../../diff/types.js';

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[=>]/g;
const strip = (s: string): string => s.replace(ANSI, '').replace(/\r/g, '');

class CaptureStream extends Writable {
  frames: string[] = [];
  columns = 80;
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

const SNAPSHOT: DiffSnapshot = {
  scope: 'working',
  files: [
    {
      path: 'src/app.ts',
      status: 'modified',
      additions: 1,
      deletions: 1,
      hunks: [
        {
          header: '@@ -1,3 +1,3 @@',
          oldStart: 1,
          oldLines: 3,
          newStart: 1,
          newLines: 3,
          lines: [
            { kind: 'context', text: 'export function main() {', oldNo: 1, newNo: 1 },
            { kind: 'del', text: '  return "old";', oldNo: 2 },
            { kind: 'add', text: '  return "new";', newNo: 2 },
            { kind: 'context', text: '}', oldNo: 3, newNo: 3 },
          ],
        },
      ],
    },
  ],
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function expectedFrame(columns: number, rows: number): string {
  return renderDiffLines(SNAPSHOT, {
    width: columns,
    height: rows,
    layout: 'auto',
  }).lines.join('\n');
}

function mountDiffView(columns = 80, rows = 24) {
  const stdout = new CaptureStream();
  stdout.columns = columns;
  stdout.rows = rows;
  const stderr = new CaptureStream();
  const stdin = new FakeStdin();
  const ink = render(
    React.createElement(DiffView, { snapshot: SNAPSHOT }),
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      exitOnCtrlC: false,
      patchConsole: false,
      debug: true,
    },
  );
  const resize = (cols: number, rs: number): void => {
    stdout.columns = cols;
    stdout.rows = rs;
    stdout.emit('resize');
  };
  const nonEmptyFrames = (from = 0): string[] =>
    stdout.frames
      .slice(from)
      .map(strip)
      .map((f) => f.replace(/\n+$/, ''))
      .filter((f) => f.trim().length > 0);
  const lastFrame = (): string => nonEmptyFrames().at(-1) ?? '';
  return {
    stdout,
    stdin,
    ink,
    resize,
    nonEmptyFrames,
    lastFrame,
    cleanup: async () => {
      ink.unmount();
      await sleep(80);
    },
  };
}

describe('DiffView ink surface', () => {
  it('renders unified at 80x24 and switches to split at 120x40', async () => {
    const m = mountDiffView(80, 24);
    await sleep(200);
    expect(m.lastFrame()).toBe(expectedFrame(80, 24));
    expect(m.lastFrame()).toContain('Diff · working · unified');
    expect(m.lastFrame()).not.toContain(' │ ');

    m.resize(120, 40);
    await sleep(200);
    expect(m.lastFrame()).toBe(expectedFrame(120, 40));
    expect(m.lastFrame()).toContain('Diff · working · split');
    expect(m.lastFrame()).toContain(' │ ');

    m.resize(80, 24);
    await sleep(200);
    expect(m.lastFrame()).toBe(expectedFrame(80, 24));
    expect(m.lastFrame()).toContain('Diff · working · unified');

    await m.cleanup();
  });

  it('resize storm emits only complete, correctly-sized frames (zero flicker/jitter)', async () => {
    const m = mountDiffView(80, 24);
    await sleep(200);
    const baselineFrames = m.stdout.frames.length;

    // 60 rapid resizes alternating narrow/wide, ending wide.
    for (let i = 0; i < 60; i++) {
      const wide = i % 2 === 0;
      m.resize(wide ? 120 : 80, wide ? 40 : 24);
    }
    m.resize(120, 40);
    await sleep(300);

    const newFrames = m.stdout.frames.slice(baselineFrames);
    const nonEmpty = m.nonEmptyFrames(baselineFrames);
    expect(nonEmpty.length).toBeGreaterThan(0);
    // Bounded: at most one complete frame per resize event plus settle.
    // (Ink may also emit erase-only repaint clears when width shrinks.)
    expect(nonEmpty.length).toBeLessThanOrEqual(62);
    expect(newFrames.length).toBeLessThanOrEqual(2 * 61 + 4);

    const narrowExpected = expectedFrame(80, 24);
    const wideExpected = expectedFrame(120, 40);
    for (const frame of nonEmpty) {
      // Every rendered frame must be a complete render at a valid size:
      // no torn lines, no partial header, no mixed/stale layout.
      expect([narrowExpected, wideExpected]).toContain(frame);
    }
    // Empty writes are erase-only Ink repaint clears, never partial content.
    for (const raw of newFrames) {
      const stripped = strip(raw);
      if (stripped.trim().length === 0) {
        expect(stripped).not.toContain('Diff');
      }
    }
    expect(m.lastFrame()).toBe(wideExpected);
    expect(m.lastFrame()).toContain('Diff · working · split');

    await m.cleanup();
  });

  it('pure renderer survives a resize storm deterministically with no ANSI output', () => {
    const sizes: Array<[number, number]> = [];
    for (let i = 0; i < 120; i++) {
      const widths = [80, 120, 100, 99, 60, 140];
      const heights = [24, 40, 30, 20];
      sizes.push([
        widths[i % widths.length]!,
        heights[i % heights.length]!,
      ]);
    }
    sizes.push([120, 40]);

    const frames = sizes.map(([width, height]) => {
      const rendered = renderDiffLines(SNAPSHOT, {
        width,
        height,
        layout: 'auto',
      });
      expect(rendered.lines.length).toBeLessThanOrEqual(height);
      for (const line of rendered.lines) {
        expect(line.length).toBeLessThanOrEqual(width);
        expect(line).not.toMatch(/\x1b/);
      }
      expect(rendered.layout).toBe(width >= 100 ? 'split' : 'unified');
      return rendered.lines.join('\n');
    });

    const final = frames.at(-1)!;
    expect(final).toBe(expectedFrame(120, 40));
    // Returning to a prior size reproduces the exact same frame (no jitter).
    expect(frames[0]).toBe(expectedFrame(80, 24));
    expect(frames[1]).toBe(expectedFrame(120, 40));
    expect(frames[2]).toBe(expectedFrame(100, 40));
    expect(frames[3]).toBe(expectedFrame(99, 30));
  });
});
