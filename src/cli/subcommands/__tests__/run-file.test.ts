import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseFlags } from '../../flags.js';
import {
  MAX_ATTACHMENT_BYTES,
  loadFileAttachments,
  withAttachments,
} from '../../run-attachments.js';
import { runSubcommand } from '../run.js';
import { capture } from './capture-stdio.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dirgha-run-file-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('dirgha run -f/--file attachments', () => {
  it('collects repeatable --file and -f values without eating the prompt', () => {
    const parsed = parseFlags([
      '-f',
      'notes.txt',
      '--file',
      'spec.md',
      '--file=data.json',
      'summarize these',
    ]);
    expect(parsed.multi.file).toEqual(['notes.txt', 'spec.md', 'data.json']);
    expect(parsed.positionals).toEqual(['summarize these']);
  });

  it('formats attachments as <file path> blocks and prefixes the prompt', () => {
    writeFileSync(join(dir, 'notes.txt'), 'hello file\n');
    const result = loadFileAttachments(['notes.txt'], dir);
    expect('error' in result).toBe(false);
    if ('error' in result) return;
    expect(result.block).toBe('<file path="notes.txt">\nhello file\n\n</file>');
    expect(withAttachments('do the thing', result.block)).toContain('do the thing');
    expect(withAttachments('do the thing', result.block).startsWith('<file path="notes.txt">')).toBe(true);
    expect(withAttachments('plain', '')).toBe('plain');
  });

  it('rejects missing, directory, binary and oversized files', () => {
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'bin.dat'), Buffer.from([1, 0, 2, 3]));
    writeFileSync(join(dir, 'big.txt'), 'x'.repeat(MAX_ATTACHMENT_BYTES + 1));

    expect(loadFileAttachments(['nope.txt'], dir)).toEqual({
      error: '--file: cannot read "nope.txt": no such file',
    });
    expect(loadFileAttachments(['sub'], dir)).toEqual({
      error: '--file: "sub" is not a regular file',
    });
    expect(loadFileAttachments(['bin.dat'], dir)).toEqual({
      error: '--file: "bin.dat" looks binary; only text files are supported',
    });
    expect(loadFileAttachments(['big.txt'], dir)).toEqual({
      error: `--file: "big.txt" is ${MAX_ATTACHMENT_BYTES + 1} bytes; limit is ${MAX_ATTACHMENT_BYTES} bytes`,
    });
  });

  it('returns exit 2 with a clear message for a missing attachment', async () => {
    const res = await capture(() =>
      runSubcommand.run(['-f', 'missing.txt', 'prompt', '--output-format', 'json'], { cwd: dir }),
    );
    expect(res.code).toBe(2);
    expect(res.err).toContain('--file: cannot read "missing.txt"');
  });

  it('lists --file in its usage text', async () => {
    const res = await capture(() => runSubcommand.run(['--help'], { cwd: dir }));
    expect(res.code).toBe(0);
    expect(res.out).toContain('-f, --file <path>');
  });
});
