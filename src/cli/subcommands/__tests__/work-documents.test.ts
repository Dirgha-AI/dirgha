import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkSubcommand } from '../work.js';
import type { WorkDocument, WorkDocumentBundle } from '../../../work/documents.js';

function captureOutput(): { stdout: string; stderr: string; clear(): void; restore(): void } {
  const out: string[] = [];
  const err: string[] = [];
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { out.push(String(chunk)); return true; });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { err.push(String(chunk)); return true; });
  return {
    get stdout() { return out.join(''); },
    get stderr() { return err.join(''); },
    clear: () => { out.length = 0; err.length = 0; },
    restore: () => { outSpy.mockRestore(); errSpy.mockRestore(); },
  };
}

function json<T>(text: string): T { return JSON.parse(text) as T; }

describe('dirgha work doc (A10)', () => {
  let cwd: string;
  let other: string;
  let output: ReturnType<typeof captureOutput>;
  const sub = createWorkSubcommand();

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'dirgha-work-doc-cli-'));
    other = await mkdtemp(join(tmpdir(), 'dirgha-work-doc-cli-other-'));
    output = captureOutput();
  });

  afterEach(async () => {
    output.restore();
    await rm(cwd, { recursive: true, force: true });
    await rm(other, { recursive: true, force: true });
  });

  async function run(args: string[], cwdOverride = cwd): Promise<number> {
    const code = await sub.run(args, { cwd: cwdOverride });
    return code;
  }

  it('documents the complete local-only surface and aliases', async () => {
    expect(await run(['doc', '--help'])).toBe(0);
    expect(output.stdout).toContain('spec|prd|note|decision');
    expect(output.stdout).toContain('not a public URL or remote sync');
    expect(output.stdout).toContain('--bundle');
    for (const alias of ['document', 'docs', 'documents']) {
      output.clear();
      expect(await run([alias, '--help'])).toBe(0);
      expect(output.stdout).toContain('work doc');
    }
    output.clear();
    expect(await run(['--json', 'documents', 'list'])).toBe(0);
    expect(json<WorkDocument[]>(output.stdout)).toEqual([]);
  });

  it('creates, reads, updates and searches typed nested pages end to end', async () => {
    expect(await run(['project', 'create', '--name', 'Documents', '--json'])).toBe(0);
    expect(await run(['new', '--title', 'A10 implementation', '--description', 'Documents'])).toBe(0);
    output.clear();
    expect(await run(['doc', 'create', '--title', 'Product requirements', '--kind', 'prd', '--body', '# Goals', '--project', 'Documents', '--item', 'local-1', '--labels', 'design,agent', '--priority', '2', '--json'])).toBe(0);
    const prd = json<WorkDocument>(output.stdout);
    expect(prd).toMatchObject({ id: 'doc-1', externalId: 'DOC-1', project: 'project-1', workItemId: 'local:local-1', labels: ['design', 'agent'] });
    output.clear();
    expect(await run(['doc', 'new', '--title', 'Storage specification', '--kind', 'spec', '--parent', 'DOC-1', '--body', 'Atomic JSON', '--json'])).toBe(0);
    const spec = json<WorkDocument>(output.stdout);
    expect(spec.parentId).toBe(prd.id);
    output.clear();
    expect(await run(['doc', 'show', 'DOC-1'])).toBe(0);
    expect(output.stdout).toContain('# Goals');
    expect(output.stdout).toContain('Path: DOC-1');
    output.clear();
    expect(await run(['doc', 'tree', '--json'])).toBe(0);
    expect(json<Array<{ id: string; children: Array<{ id: string }> }>>(output.stdout)).toMatchObject([{ id: 'doc-1', children: [{ id: 'doc-2' }] }]);
    output.clear();
    expect(await run(['doc', 'list', '--query', 'atomic', '--kind', 'spec', '--json'])).toBe(0);
    expect(json<WorkDocument[]>(output.stdout).map((entry) => entry.id)).toEqual(['doc-2']);
    output.clear();
    expect(await run(['doc', 'edit', 'DOC-2', '--title', 'Final spec', '--body', 'Atomic JSON with restart', '--parent', 'none', '--item', 'none', '--priority', 'none', '--json'])).toBe(0);
    expect(json<WorkDocument>(output.stdout)).toMatchObject({ title: 'Final spec', body: 'Atomic JSON with restart', revision: 2 });
    expect(json<WorkDocument>(output.stdout).parentId).toBeUndefined();
    output.clear();
    expect(await run(['doc', 'update', 'DOC-1', '--title', 'Renamed PRD', '--json'])).toBe(0);
    expect(json<WorkDocument>(output.stdout)).toMatchObject({ title: 'Renamed PRD', labels: ['design', 'agent'], revision: 2 });
    output.clear();
    expect(await run(['doc', 'update', 'DOC-1', '--project', 'none', '--json'])).toBe(0);
    const detachedProject = json<WorkDocument>(output.stdout);
    expect(detachedProject.revision).toBe(3);
    expect(detachedProject.project).toBeUndefined();
    output.clear();
    expect(await run(['doc', 'list', '--provider', 'linear'])).toBe(1);
    expect(output.stderr).toContain('always uses the local workspace');
  });

  it('executes recursive agent Markdown import from the CLI', async () => {
    expect(await run(['new', '--title', 'Linked import work', '--description', 'Context for imported pages']), output.stderr).toBe(0);
    output.clear();
    const input = join(other, 'generated');
    await mkdir(join(input, 'decisions'), { recursive: true });
    await writeFile(join(input, 'README.md'), '# Imported notes\n\n**Keep provenance.**\n');
    await writeFile(join(input, 'decisions', 'local-first.md'), '# Local first\n\nChosen for offline use.\n');
    await writeFile(join(input, 'decisions', 'excluded.txt'), 'ignore');
    const directoryImport = await run(['doc', 'import', input, '--agent', 'session/abc', '--item', 'local-1', '--priority', '2', '--json']);
    if (directoryImport !== 0) throw new Error(`Directory import failed: ${output.stdout}${output.stderr}`);
    expect(directoryImport).toBe(0);
    const imported = json<{ documents: WorkDocument[]; roots: string[] }>(output.stdout);
    expect(imported.documents).toHaveLength(3);
    expect(imported.documents.find((document) => document.title === 'decisions')).toMatchObject({ documentType: 'note', workItemId: 'local:local-1', priority: 2 });
    expect(imported.documents.every((document) => document.source.kind === 'agent')).toBe(true);
    expect(imported.documents.every((document) => document.source.agent === 'session/abc')).toBe(true);
    output.clear();
    expect(await run(['docs', 'tree', '--json'])).toBe(0);
    expect(output.stdout).toContain('Local first');
    output.clear();
    expect(await run(['doc', 'list', '--root', '--json'])).toBe(0);
    expect(json<WorkDocument[]>(output.stdout).every((document) => !document.parentId)).toBe(true);
  });

  it('shares and imports a subtree end to end without silently publishing', async () => {
    await run(['doc', 'create', '--title', 'Root', '--json']);
    await run(['doc', 'create', '--title', 'Child', '--parent', 'doc-1', '--body', 'Nested', '--json']);
    output.clear();
    const file = join(other, 'shared.json');
    expect(await run(['doc', 'share', 'DOC-1', '--out', file, '--json'])).toBe(0);
    const shared = json<{ schema: string; count: number; path: string }>(output.stdout);
    expect(shared).toMatchObject({ schema: 'dirgha.work-documents.v1', count: 2, path: file });
    const bundle = json<WorkDocumentBundle>(await readFile(file, 'utf8'));
    expect(bundle.documents.map((entry) => entry.title)).toEqual(['Root', 'Child']);
    expect(bundle.documents[0]?.source.agent).toBeUndefined();
    output.clear();
    expect(await run(['doc', 'import', file, '--agent', 'recipient-session', '--json'], other)).toBe(0);
    const received = json<{ documents: WorkDocument[] }>(output.stdout);
    expect(received.documents.map((entry) => entry.id)).toEqual(['doc-1', 'doc-2']);
    expect(received.documents.every((entry) => entry.source.kind === 'bundle')).toBe(true);
    expect(received.documents.every((entry) => entry.source.agent === 'recipient-session')).toBe(true);
    expect(await readdir(join(other, '.dirgha/work'))).toEqual(['documents.json']);
  });

  it('imports explicit Markdown file formats and rejects directories without changing the store', async () => {
    const file = join(other, 'manual.md');
    await writeFile(file, '# Manual format\n\nImported without extension inference.');
    expect(await run(['doc', 'import', file, '--format', 'markdown', '--json']), output.stderr).toBe(0);
    expect(json<{ documents: WorkDocument[] }>(output.stdout).documents[0]).toMatchObject({
      id: 'doc-1', title: 'Manual format', documentType: 'note',
    });
    output.clear();
    await mkdir(join(other, 'directory'));
    await writeFile(join(other, 'directory', 'nested.md'), '# Nested');
    expect(await run(['doc', 'import', join(other, 'directory'), '--format', 'markdown', '--json'])).toBe(1);
    expect(json<{ error: string }>(output.stdout).error).toContain('not a directory');
    expect(await readdir(join(cwd, '.dirgha/work'))).toEqual(['documents.json']);
  });

  it('imports Markdown and bundles through stdin without losing body or structure', async () => {
    const markdown = vi.spyOn(process.stdin, Symbol.asyncIterator).mockImplementation(async function* () {
      yield Buffer.from('# Generated\n\nOffline body.');
    });
    const code = await run(['doc', 'import', '--stdin', '--title', 'Stdin decision', '--kind', 'decision', '--agent', 'session/stdin', '--json']);
    expect(code, `${output.stdout}${output.stderr}`).toBe(0);
    expect(json<{ documents: WorkDocument[] }>(output.stdout).documents[0]).toMatchObject({
      id: 'doc-1', title: 'Stdin decision', documentType: 'decision', body: '# Generated\n\nOffline body.',
      source: { kind: 'agent', agent: 'session/stdin', path: 'stdin' },
    });
    markdown.mockRestore();
    output.clear();
    expect(await run(['doc', 'share', '--out', join(other, 'stdin.json'), 'DOC-1'])).toBe(0);
    const bundle = await readFile(join(other, 'stdin.json'), 'utf8');
    output.clear();
    const bundleInput = vi.spyOn(process.stdin, Symbol.asyncIterator).mockImplementation(async function* () {
      yield Buffer.from(bundle);
    });
    const bundleCode = await run(['doc', 'import', '--stdin', '--bundle', '--agent', 'bundle/stdin', '--json'], other);
    expect(bundleCode, `${output.stdout}${output.stderr}`).toBe(0);
    expect(json<{ documents: WorkDocument[] }>(output.stdout).documents[0]).toMatchObject({
      id: 'doc-1', body: '# Generated\n\nOffline body.', source: { kind: 'bundle', agent: 'bundle/stdin' },
    });
    bundleInput.mockRestore();
  });

  it('reads body files verbatim and applies bundle metadata overrides from the CLI', async () => {
    const body = '\n# Authored heading\n\nKeep every byte.\n';
    const bodyFile = join(other, 'body.md');
    await writeFile(bodyFile, body);
    expect(await run(['doc', 'create', '--title', 'Body file', '--body-file', bodyFile, '--json']), output.stderr).toBe(0);
    expect(json<WorkDocument>(output.stdout).body).toBe(body);
    output.clear();
    expect(await run(['doc', 'share', 'DOC-1', '--out', join(other, 'metadata.json')])).toBe(0);
    const bundle = json<WorkDocumentBundle>(await readFile(join(other, 'metadata.json'), 'utf8'));
    bundle.documents[0]!.documentType = 'spec';
    bundle.documents[0]!.priority = 4;
    bundle.documents[0]!.labels = ['original'];
    const overridden = join(other, 'metadata-overrides.json');
    await writeFile(overridden, JSON.stringify(bundle));
    output.clear();
    expect(await run(['doc', 'import', overridden, '--kind', 'decision', '--labels', 'received,local', '--priority', 'none', '--json'], other), output.stderr).toBe(0);
    const imported = json<{ documents: WorkDocument[] }>(output.stdout).documents[0]!;
    expect(imported).toMatchObject({ body, documentType: 'decision', labels: ['received', 'local'] });
    expect(imported.priority).toBeUndefined();
  });

  it('fails closed on invalid refs, duplicate imports and existing share paths', async () => {
    await run(['doc', 'create', '--title', 'Original', '--body', 'Original contents', '--json']);
    const storePath = join(cwd, '.dirgha/work/documents.json');
    const before = await readFile(storePath, 'utf8');
    const existing = join(other, 'existing.json');
    await writeFile(existing, 'preserve this file');
    output.clear();
    expect(await run(['doc', 'share', 'doc-1', '--out', existing], cwd)).toBe(1);
    expect(output.stderr).toContain('EEXIST');
    expect(await readFile(existing, 'utf8')).toBe('preserve this file');
    output.clear();
    expect(await run(['doc', 'update', 'doc-1', '--parent', 'doc-1'])).toBe(1);
    expect(output.stderr).toContain('cycle');
    expect(await readFile(storePath, 'utf8')).toBe(before);
    output.clear();
    expect(await run(['doc', 'create', '--title', 'Bad item', '--item', 'local-404'])).toBe(1);
    expect(output.stderr).toContain('not found');
    expect(await readFile(storePath, 'utf8')).toBe(before);
    // Read the canonical exported shape rather than inventing an alternate input.
    await run(['doc', 'share', 'doc-1', '--out', join(other, 'one.json')]);
    const canonical = json<WorkDocumentBundle>(await readFile(join(other, 'one.json'), 'utf8'));
    output.clear();
    expect(await run(['doc', 'import', join(other, 'one.json'), '--json'])).toBe(1);
    expect(json<{ error: string }>(output.stdout).error).toContain('reuse document ids');
    expect(await readFile(storePath, 'utf8')).toBe(before);
    expect(canonical.rootDocumentId).toBe('doc-1');
    const validPriorityTarget = join(other, 'valid-invalid-priority.json');
    await writeFile(validPriorityTarget, JSON.stringify({
      ...canonical,
      rootDocumentId: 'doc-2',
      documents: [{ ...canonical.documents[0]!, id: 'doc-2', externalId: 'DOC-2' }],
    }));
    output.clear();
    expect(await run(['doc', 'import', validPriorityTarget, '--priority', '5', '--json']), output.stderr).toBe(1);
    expect(json<{ error: string }>(output.stdout).error).toContain('priority');
    expect(await readFile(storePath, 'utf8')).toBe(before);
  });

  it('rejects missing-title stdin without reading uncontrolled process input', async () => {
    const stdin = vi.spyOn(process.stdin, Symbol.asyncIterator).mockImplementation(async function* () {
      yield Buffer.from('# stdin usage test\n');
    });
    expect(await run(['doc', 'import', '--stdin', '--json'])).toBe(1);
    expect(json<{ error: string }>(output.stdout).error).toContain('--title');
    expect(stdin).toHaveBeenCalled();
  });

  it('returns machine-readable usage errors and validates options', async () => {
    for (const args of [
      ['doc', 'create', '--body', 'missing title', '--json'],
      ['doc', 'create', '--title', 'Bad kind', '--kind', 'unknown', '--json'],
      ['doc', 'list', '--limit', 'nope', '--json'],
      ['doc', 'create', '--title', 'Ambiguous', '--body', 'a', '--body-file', 'b', '--json'],
      ['doc', 'show', '--json'],
      ['doc', 'share', 'DOC-1', '--json'],
      ['doc', 'import', 'one.md', 'two.md', '--json'],
      ['doc', 'import', '--from', 'one.md', 'two.md', '--json'],
      ['doc', 'import', '--stdin', '--bundle', '--format', 'markdown', '--json'],
      ['doc', 'import', '--from', 'one.md', '--format', 'bundle', '--json'],
      ['doc', 'import', '--stdin', '--format', 'bundle', '--json'],
      ['doc', 'import', '--stdin', '--bundle', '--from', 'one.json', '--json'],
      ['doc', 'import', '--stdin', '--from', 'one.md', '--json'],
    ]) {
      output.clear();
      expect(await run(args)).toBe(1);
      expect(json<{ error: string }>(output.stdout).error).toBeTruthy();
    }
    output.clear();
    expect(await run(['doc', 'does-not-exist', '--json'])).toBe(1);
    expect(json<{ error: string }>(output.stdout).error).toContain('Unknown doc verb');
  });
});
