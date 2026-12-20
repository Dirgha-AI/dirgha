import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_LINES,
  renderDiffLines,
  renderDiffView,
  resolveLayout,
  SPLIT_MIN_WIDTH,
  truncateLine,
  wrapText,
} from '../render.js';
import type { DiffFile, DiffSnapshot } from '../types.js';

const README_FILE: DiffFile = {
  path: 'README.md',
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
        { kind: 'context', text: '# Demo', oldNo: 1, newNo: 1 },
        { kind: 'del', text: 'old tagline', oldNo: 2 },
        { kind: 'add', text: 'new tagline', newNo: 2 },
        { kind: 'context', text: '', oldNo: 3, newNo: 3 },
      ],
    },
  ],
};

const APP_FILE: DiffFile = {
  path: 'src/app.ts',
  status: 'modified',
  additions: 1,
  deletions: 1,
  hunks: [
    {
      header: '@@ -10,3 +10,3 @@ export function main() {',
      oldStart: 10,
      oldLines: 3,
      newStart: 10,
      newLines: 3,
      lines: [
        { kind: 'context', text: 'export function main() {', oldNo: 10, newNo: 10 },
        { kind: 'del', text: '  const greeting = "hello";', oldNo: 11 },
        {
          kind: 'add',
          text: '  const greeting = "hello, world — this is a deliberately long line to exercise word wrap";',
          newNo: 11,
        },
        { kind: 'context', text: '  return greeting;', oldNo: 12, newNo: 12 },
      ],
    },
  ],
};

const WORKING_SNAPSHOT: DiffSnapshot = {
  scope: 'working',
  files: [APP_FILE, README_FILE],
};

const ANSI_RX = /\x1b/;

describe('diff renderer golden snapshots', () => {
  it('80x24 uses unified layout (golden)', () => {
    const rendered = renderDiffLines(WORKING_SNAPSHOT, {
      width: 80,
      height: 24,
    });
    expect(rendered.layout).toBe('unified');
    expect(rendered.lines.length).toBeLessThanOrEqual(24);
    for (const line of rendered.lines) {
      expect(line.length).toBeLessThanOrEqual(80);
      expect(ANSI_RX.test(line)).toBe(false);
    }
    expect(rendered.lines.join('\n')).toMatchSnapshot();
  });

  it('120x40 uses split layout (golden)', () => {
    const rendered = renderDiffLines(WORKING_SNAPSHOT, {
      width: 120,
      height: 40,
    });
    expect(rendered.layout).toBe('split');
    expect(rendered.lines.length).toBeLessThanOrEqual(40);
    for (const line of rendered.lines) {
      expect(line.length).toBeLessThanOrEqual(120);
      expect(ANSI_RX.test(line)).toBe(false);
    }
    const output = rendered.lines.join('\n');
    expect(output).toContain(' │ ');
    expect(output).toMatchSnapshot();
  });

  it('output is deterministic across repeated renders', () => {
    const a = renderDiffView(WORKING_SNAPSHOT, { width: 80, height: 24 });
    const b = renderDiffView(WORKING_SNAPSHOT, { width: 80, height: 24 });
    expect(a).toBe(b);
  });
});

describe('layout selection by width', () => {
  it('auto picks split only when width permits', () => {
    expect(resolveLayout('auto', 80)).toBe('unified');
    expect(resolveLayout('auto', SPLIT_MIN_WIDTH - 1)).toBe('unified');
    expect(resolveLayout('auto', SPLIT_MIN_WIDTH)).toBe('split');
    expect(resolveLayout('auto', 120)).toBe('split');
  });

  it('explicit unified always stays unified; explicit split falls back below threshold', () => {
    expect(resolveLayout('unified', 120)).toBe('unified');
    expect(resolveLayout('split', 80)).toBe('unified');
    expect(resolveLayout('split', 120)).toBe('split');
  });

  it('explicit split at 80 cols reports unified fallback in the header', () => {
    const rendered = renderDiffLines(WORKING_SNAPSHOT, {
      width: 80,
      height: 24,
      layout: 'split',
    });
    expect(rendered.layout).toBe('unified');
    expect(rendered.lines[0]).toContain('unified');
    expect(rendered.lines[0]).toContain(`split needs ${SPLIT_MIN_WIDTH} cols`);
  });

  it('explicit unified at 120 cols keeps unified lines', () => {
    const rendered = renderDiffLines(WORKING_SNAPSHOT, {
      width: 120,
      height: 40,
      layout: 'unified',
    });
    expect(rendered.layout).toBe('unified');
    expect(rendered.lines.join('\n')).not.toContain(' │ ');
    expect(rendered.lines[0]).toContain('unified');
  });
});

describe('word wrap', () => {
  const longText =
    '  const greeting = "hello, world — this is a deliberately long line to exercise word wrap and stay inside the viewport";';
  const file: DiffFile = {
    path: 'src/long.ts',
    status: 'modified',
    additions: 1,
    deletions: 1,
    hunks: [
      {
        header: '@@ -1,2 +1,2 @@',
        oldStart: 1,
        oldLines: 2,
        newStart: 1,
        newLines: 2,
        lines: [
          { kind: 'del', text: '  const greeting = "hello";', oldNo: 1 },
          { kind: 'add', text: longText, newNo: 1 },
          { kind: 'context', text: '  export {};', oldNo: 2, newNo: 2 },
        ],
      },
    ],
  };
  const snapshot: DiffSnapshot = { scope: 'working', files: [file] };

  it('wrapText breaks long lines at word boundaries without exceeding width', () => {
    const chunks = wrapText(longText, 30);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(30);
    expect(chunks.join('').replace(/\s+/g, ' ').trim()).toBe(
      longText.replace(/\s+/g, ' ').trim(),
    );
  });

  it('wrapped diff keeps every line within width and expands the long line', () => {
    const wrapped = renderDiffLines(snapshot, {
      width: 60,
      height: 30,
      layout: 'unified',
      wordWrap: true,
    });
    const unwrapped = renderDiffLines(snapshot, {
      width: 60,
      height: 30,
      layout: 'unified',
      wordWrap: false,
    });
    for (const line of wrapped.lines) expect(line.length).toBeLessThanOrEqual(60);
    for (const line of unwrapped.lines) expect(line.length).toBeLessThanOrEqual(60);
    expect(wrapped.lines.length).toBeGreaterThan(unwrapped.lines.length);
    expect(wrapped.lines.some((l) => l.includes('exercise word wrap'))).toBe(true);
    expect(unwrapped.lines.some((l) => l.endsWith('…'))).toBe(true);
  });

  it('split mode wraps each pane independently and stays within width', () => {
    const rendered = renderDiffLines(snapshot, {
      width: 120,
      height: 30,
      layout: 'split',
      wordWrap: true,
    });
    for (const line of rendered.lines) expect(line.length).toBeLessThanOrEqual(120);
    const panes = rendered.lines.filter((l) => l.includes(' │ '));
    expect(panes.length).toBeGreaterThan(2);
    expect(panes.some((l) => l.includes('hello, world'))).toBe(true);
  });
});

describe('empty and error states', () => {
  it('renders working tree clean state', () => {
    const out = renderDiffView(
      {
        scope: 'working',
        files: [],
        emptyReason: 'No changes in the working tree.',
      },
      { width: 80, height: 24 },
    );
    expect(out).toContain('Diff · working · unified');
    expect(out).toContain('No changes in the working tree.');
    expect(out.split('\n').length).toBeLessThanOrEqual(24);
  });

  it('renders branch clean state with base', () => {
    const out = renderDiffView(
      {
        scope: 'branch',
        base: 'main',
        files: [],
        emptyReason: 'No changes against main.',
      },
      { width: 80, height: 24 },
    );
    expect(out).toContain('Diff · branch · base main · unified');
    expect(out).toContain('No changes against main.');
  });

  it('renders honest last-turn empty state when no diff was recorded', () => {
    const out = renderDiffView(
      {
        scope: 'last-turn',
        files: [],
        emptyReason:
          'No last-turn diff available (no file edits recorded in the previous turn).',
      },
      { width: 80, height: 24 },
    );
    expect(out).toContain('Diff · last turn · unified');
    expect(out).toContain('No last-turn diff available');
  });

  it('renders not-a-repository state', () => {
    const out = renderDiffView(
      { scope: 'working', files: [], notRepo: true },
      { width: 80, height: 24 },
    );
    expect(out).toContain('Not a git repository.');
    expect(out).toContain('/diff inside a git work tree');
  });

  it('renders error state with wrapped message', () => {
    const out = renderDiffView(
      {
        scope: 'branch',
        base: 'nope',
        files: [],
        error: 'Base ref "nope" not found. Pass --base <ref>.',
      },
      { width: 40, height: 24 },
    );
    expect(out).toContain('Error: Base ref "nope" not found.');
    for (const line of out.split('\n')) expect(line.length).toBeLessThanOrEqual(40);
  });
});

describe('large diff truncation and sanitization', () => {
  const bigLines = Array.from({ length: 400 }, (_, i) => ({
    kind: 'add' as const,
    text: `line ${i + 1} of a very large generated diff`,
    newNo: i + 1,
  }));
  const bigSnapshot: DiffSnapshot = {
    scope: 'working',
    files: [
      {
        path: 'big.txt',
        status: 'added',
        additions: bigLines.length,
        deletions: 0,
        hunks: [
          {
            header: `@@ -0,0 +1,${bigLines.length} @@`,
            oldStart: 0,
            oldLines: 0,
            newStart: 1,
            newLines: bigLines.length,
            lines: bigLines,
          },
        ],
      },
    ],
  };

  it('caps rendered output to viewport height and adds a truncation footer', () => {
    const rendered = renderDiffLines(bigSnapshot, { width: 80, height: 24 });
    expect(rendered.truncated).toBe(true);
    expect(rendered.omittedLines).toBeGreaterThan(0);
    expect(rendered.lines.length).toBe(24);
    expect(rendered.lines.at(-1)).toMatch(/more lines truncated \(23 of \d+ lines shown\)/);
    for (const line of rendered.lines) expect(line.length).toBeLessThanOrEqual(80);
  });

  it('default line cap applies when no height is given', () => {
    const rendered = renderDiffLines(bigSnapshot, { width: 80 });
    expect(rendered.lines.length).toBe(DEFAULT_MAX_LINES);
    expect(rendered.truncated).toBe(true);
  });

  it('renders binary and collector-truncated file markers honestly', () => {
    const out = renderDiffView(
      {
        scope: 'working',
        files: [
          {
            path: 'assets/logo.png',
            status: 'added',
            additions: 0,
            deletions: 0,
            hunks: [],
            binary: true,
          },
          {
            path: 'huge.log',
            status: 'added',
            additions: 0,
            deletions: 0,
            hunks: [],
            truncated: true,
            note: 'untracked file too large to preview (900000 bytes)',
          },
        ],
      },
      { width: 100, height: 40 },
    );
    expect(out).toContain('logo.png');
    expect(out).toContain('Binary file — diff not shown.');
    expect(out).toContain('untracked file too large to preview');
    expect(out).toContain('(truncated)');
  });

  it('strips ANSI/control escapes from diff content', () => {
    const out = renderDiffView(
      {
        scope: 'working',
        files: [
          {
            path: 'evil.ts',
            status: 'modified',
            additions: 1,
            deletions: 1,
            hunks: [
              {
                header: '@@ -1,1 +1,1 @@',
                oldStart: 1,
                oldLines: 1,
                newStart: 1,
                newLines: 1,
                lines: [
                  { kind: 'del', text: '\x1b[31mred\x1b[0m\x07' },
                  { kind: 'add', text: '\x1b]0;title\x07clean\ttext' },
                ],
              },
            ],
          },
        ],
      },
      { width: 80, height: 24, layout: 'unified' },
    );
    expect(ANSI_RX.test(out)).toBe(false);
    expect(out).toContain('red');
    expect(out).toContain('clean    text');
  });

  it('truncateLine bounds single lines with an ellipsis', () => {
    expect(truncateLine('abcdef', 4)).toBe('abc…');
    expect(truncateLine('abc', 4)).toBe('abc');
  });
});
