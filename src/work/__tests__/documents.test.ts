import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLocalProvider, localWorkFilePath } from '../local-provider.js';
import {
  LocalWorkDocuments,
  WORK_DOCUMENT_BUNDLE_SCHEMA,
  type WorkDocument,
  type WorkDocumentBundle,
} from '../documents.js';

describe('local work documents (A10)', () => {
  let cwd: string;
  let other: string;
  let store: LocalWorkDocuments;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'dirgha-work-documents-'));
    other = await mkdtemp(join(tmpdir(), 'dirgha-work-documents-other-'));
    store = new LocalWorkDocuments(cwd);
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
    await rm(other, { recursive: true, force: true });
  });

  it('creates every typed document and persists its normalized local references', async () => {
    const provider = createLocalProvider({ cwd });
    await provider.createProject!({ name: 'Core' });
    const item = await provider.create({ title: 'Implement documents', description: '' });
    const types = ['spec', 'prd', 'note', 'decision'] as const;
    for (const [index, documentType] of types.entries()) {
      const created = await store.create({
        title: ` ${documentType} title `,
        documentType,
        body: `# Body ${index}`,
        project: 'Core',
        workItemId: item.id,
        priority: 2,
        labels: ['Design', 'design,agent'],
        source: { kind: 'agent', agent: 'session-123', path: 'draft.md' },
      });
      expect(created).toMatchObject({
        id: `doc-${index + 1}`,
        externalId: `DOC-${index + 1}`,
        title: `${documentType} title`,
        documentType,
        project: 'project-1',
        workItemId: item.id,
        labels: ['Design', 'agent'],
        revision: 1,
        source: { kind: 'agent', agent: 'session-123', path: 'draft.md' },
      });
      expect((await store.get(created.externalId)).body).toBe(`# Body ${index}`);
    }
    expect(await store.list({ project: 'Core' })).toHaveLength(4);
    await expect(new LocalWorkDocuments(cwd).list()).resolves.toHaveLength(4);
  });

  it('builds nested trees, returns ancestry and prevents parent cycles', async () => {
    const root = await store.create({ title: 'Product', project: undefined });
    const prd = await store.create({ title: 'PRD', documentType: 'prd', parentId: root.externalId });
    const spec = await store.create({ title: 'Spec', documentType: 'spec', parentId: prd.id });
    const note = await store.create({ title: 'Note', parentId: prd.id });
    await expect(store.update(root.id, { parentId: spec.id })).rejects.toThrow(/cycle/);
    await expect(store.update(prd.id, { parentId: prd.id })).rejects.toThrow(/cycle/);
    await expect(store.update(spec.id, { parentId: 'DOC-999' })).rejects.toThrow(/not found/);
    expect((await store.ancestry(note.externalId)).map((entry) => entry.id)).toEqual([root.id, prd.id, note.id]);
    expect((await store.tree(root.id))[0]).toMatchObject({
      id: root.id,
      children: [{ id: prd.id, children: [{ id: spec.id }, { id: note.id }] }],
    });
    expect((await store.tree()).map((entry) => entry.id)).toEqual([root.id]);
    await expect(store.update(spec.id, { parentId: root.id })).resolves.toMatchObject({ parentId: root.id, revision: 2 });
    expect((await store.tree(prd.id))[0]?.children.map((entry) => entry.id)).toEqual([note.id]);
    expect((await store.get(spec.id)).parentId).toBe(root.id);
  });

  it('searches, filters, sorts and limits without mutating returned store objects', async () => {
    const root = await store.create({ title: 'Shared product spec', body: 'offline acceptance criteria', priority: 1, labels: ['docs'] });
    await store.create({ title: 'Agent notes', body: 'offline implementation', documentType: 'note', parentId: root.id });
    await store.create({ title: 'Old decision', documentType: 'decision', body: 'Ship native first.' });
    expect((await store.list({ query: 'offline implementation' })).map((entry) => entry.title)).toEqual(['Agent notes']);
    expect((await store.list({ query: 'DOCS' })).map((entry) => entry.id)).toEqual([root.id]);
    expect((await store.list({ documentType: 'decision' })).map((entry) => entry.title)).toEqual(['Old decision']);
    expect((await store.list({ root: true })).map((entry) => entry.id)).toEqual([root.id, 'doc-3']);
    expect((await store.list({ parentId: root.externalId })).map((entry) => entry.id)).toEqual(['doc-2']);
    expect((await store.list({ sort: 'title', order: 'desc', limit: 2 })).map((entry) => entry.title)).toEqual([
      'Shared product spec', 'Old decision',
    ]);
    const copy = await store.get(root.id);
    copy.title = 'local mutation';
    expect((await store.get(root.id)).title).toBe('Shared product spec');
  });

  it('updates and detaches fields with revisions, but never rewrites a no-op', async () => {
    const item = await createLocalProvider({ cwd }).create({ title: 'Linked item', description: '' });
    const first = await store.create({ title: 'Draft', body: 'Before', labels: ['a'], workItemId: item.id, priority: 3 });
    const noop = await store.update(first.id, { title: ' Draft ' });
    expect(noop.revision).toBe(1);
    expect(noop.updatedAt).toBe(first.updatedAt);
    const updated = await store.update(first.id, {
      title: 'Accepted decision', documentType: 'decision', body: 'After', parentId: null,
      workItemId: null, priority: null, labels: ['result', 'result'],
    });
    expect(updated).toMatchObject({ revision: 2, documentType: 'decision', body: 'After', labels: ['result'] });
    expect(updated.updatedAt >= first.updatedAt).toBe(true);
    expect(updated.workItemId).toBeUndefined();
    expect(updated.priority).toBeUndefined();
  });

  it('exports a complete subtree, not its siblings or its ancestors', async () => {
    const root = await store.create({ title: 'Root' });
    const branch = await store.create({ title: 'Branch', parentId: root.id });
    await store.create({ title: 'Leaf', parentId: branch.id });
    await store.create({ title: 'Excluded sibling', parentId: root.id });
    const output = join(other, 'share', 'branch.json');
    const result = await store.share(branch.id, output);
    expect(result).toMatchObject({ schema: WORK_DOCUMENT_BUNDLE_SCHEMA, rootDocumentId: branch.id, path: output, count: 2 });
    const bundle = JSON.parse(await readFile(output, 'utf8')) as WorkDocumentBundle;
    expect(bundle.documents.map((entry) => entry.id)).toEqual([branch.id, 'doc-3']);
    expect(bundle.documents[0]?.parentId).toBe(root.id);
    expect(await store.tree(branch.id)).toHaveLength(1);
  });

  it('round-trips subtree ids and revisions, safely detaching external roots', async () => {
    const root = await store.create({ title: 'Root' });
    const branch = await store.create({ title: 'Branch', parentId: root.id });
    await store.create({ title: 'Leaf', parentId: branch.id });
    await store.update('doc-3', { title: 'Leaf v2', labels: ['shared'] });
    const file = join(other, 'bundle.json');
    await store.share(branch.id, file);
    const imported = await new LocalWorkDocuments(other).import({ input: file });
    expect(imported.roots).toEqual([branch.id]);
    expect(imported.documents.map((entry) => entry.id)).toEqual([branch.id, 'doc-3']);
    expect((await new LocalWorkDocuments(other).get(branch.id)).parentId).toBeUndefined();
    expect((await new LocalWorkDocuments(other).get('doc-3')).parentId).toBe(branch.id);
    expect((await new LocalWorkDocuments(other).get('doc-3')).revision).toBe(2);
    expect((await new LocalWorkDocuments(other).get('doc-3')).source.kind).toBe('bundle');
    expect(await new LocalWorkDocuments(other).tree(branch.id)).toMatchObject([{ id: branch.id, children: [{ id: 'doc-3' }] }]);
  });

  it('attaches shared subtrees and explicitly clears unavailable shared references', async () => {
    const provider = createLocalProvider({ cwd });
    await provider.createProject!({ name: 'Origin project' });
    const item = await provider.create({ title: 'Origin item', description: '' });
    const root = await store.create({ title: 'Ancestor' });
    const branch = await store.create({ title: 'Shared PRD', documentType: 'prd', parentId: root.id, project: 'Origin project', workItemId: item.id, priority: 1 });
    await store.create({ title: 'Child note', parentId: branch.id });
    const file = join(other, 'clear-references.json');
    await store.share(branch.id, file);
    const recipient = new LocalWorkDocuments(other);
    const recipientProvider = createLocalProvider({ cwd: other });
    await recipientProvider.createProject!({ name: 'Unrelated recipient project' });
    await recipientProvider.create({ title: 'Unrelated recipient item', description: '' });
    await recipient.create({ title: 'Destination' });
    await expect(recipient.import({ input: file, parentId: 'doc-1' })).rejects.toThrow(/re-bound automatically/);
    const imported = await recipient.import({ input: file, parentId: 'doc-1', project: null, workItemId: null, priority: 3, agent: 'recipient' });
    expect(imported.roots).toEqual([branch.id]);
    expect(imported.documents).toMatchObject([
      { id: branch.id, parentId: 'doc-1', documentType: 'prd', priority: 3, source: { kind: 'bundle', agent: 'recipient' } },
      { parentId: branch.id, priority: 3 },
    ]);
    for (const document of imported.documents) {
      expect(document.project).toBeUndefined();
      expect(document.workItemId).toBeUndefined();
    }

    const reboundCwd = join(other, 'rebinding-recipient');
    const rebound = new LocalWorkDocuments(reboundCwd);
    const reboundProvider = createLocalProvider({ cwd: reboundCwd });
    await reboundProvider.createProject!({ name: 'Explicit recipient project' });
    const reboundItem = await reboundProvider.create({ title: 'Explicit recipient item', description: '' });
    const explicitlyRebound = await rebound.import({ input: file, project: 'Explicit recipient project', workItemId: reboundItem.id });
    expect(explicitlyRebound.documents[0]).toMatchObject({ project: 'project-1', workItemId: reboundItem.id });
  });

  it('rejects a bundle whose exported root cycles back through a descendant', async () => {
    const root = await store.create({ title: 'Boundary root' });
    const child = await store.create({ title: 'Boundary child', parentId: root.id });
    const shared = await store.share(root.id, join(other, 'boundary-cycle.json'));
    const bundle = JSON.parse(await readFile(shared.path, 'utf8')) as WorkDocumentBundle;
    bundle.documents.find((entry) => entry.id === root.id)!.parentId = child.id;
    await writeFile(join(other, 'root-cycle.json'), JSON.stringify(bundle));
    const before = await readFile(join(cwd, '.dirgha/work/documents.json'), 'utf8');
    await expect(store.import({ input: join(other, 'root-cycle.json') })).rejects.toThrow('cycle');
    expect(await readFile(join(cwd, '.dirgha/work/documents.json'), 'utf8')).toBe(before);
  });

  it('imports into an explicit parent and never partially applies colliding bundles', async () => {
    await store.create({ title: 'Original page', body: 'keep me' });
    await store.create({ title: 'Destination parent' });
    const before = await readFile(join(cwd, '.dirgha/work/documents.json'), 'utf8');
    const bundle: WorkDocumentBundle = {
      schema: WORK_DOCUMENT_BUNDLE_SCHEMA,
      exportedAt: new Date(0).toISOString(),
      rootDocumentId: 'doc-1',
      documents: [
        { id: 'doc-1', externalId: 'DOC-1', title: 'Collision', documentType: 'note', body: 'do not replace', labels: [], source: { kind: 'local' }, revision: 1, createdAt: 'a', updatedAt: 'a' },
      ],
    };
    const file = join(other, 'collision.json');
    await writeFile(file, JSON.stringify(bundle));
    await expect(store.import({ input: file, parentId: 'doc-2' })).rejects.toThrow(/reuse document ids/);
    expect(await readFile(join(cwd, '.dirgha/work/documents.json'), 'utf8')).toBe(before);
    expect((await store.get('doc-1')).body).toBe('keep me');
    expect((await store.get('doc-1')).revision).toBe(1);
  });

  it('rejects malformed, cyclic, sideways and unknown-reference bundles without writes', async () => {
    const existing = await store.create({ title: 'Preserve' });
    const before = await readFile(join(cwd, '.dirgha/work/documents.json'), 'utf8');
    const entry: WorkDocument = {
      id: 'doc-2', externalId: 'DOC-2', title: 'Imported', documentType: 'note', body: '', labels: [],
      source: { kind: 'local' }, revision: 1, createdAt: 'a', updatedAt: 'a',
    };
    const bundle: WorkDocumentBundle = { schema: WORK_DOCUMENT_BUNDLE_SCHEMA, exportedAt: 'a', rootDocumentId: entry.id, documents: [entry] };
    const cases: unknown[] = [
      'not-json',
      { ...bundle, schema: 'other' },
      { ...bundle, documents: [{ ...entry, id: 'wrong' }] },
      { ...bundle, documents: [{ ...entry, revision: 0 }] },
      { ...bundle, documents: [{ ...entry, revision: Number.MAX_SAFE_INTEGER }] },
      { ...bundle, documents: [{ ...entry, parentId: entry.id }] },
      { ...bundle, documents: [{ ...entry, workItemId: 'local:local-999' }] },
      { ...bundle, documents: [{ ...entry, project: 'missing-project' }] },
      { ...bundle, documents: [{ ...entry, parentId: entry.id }] },
      { ...bundle, documents: [entry, { ...entry, id: 'doc-3', externalId: 'DOC-3', title: 'sideways' }] },
    ];
    for (const [index, value] of cases.entries()) {
      const file = join(other, `bad-${index}.json`);
      await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
      await expect(store.import({ input: file })).rejects.toThrow();
      expect(await readFile(join(cwd, '.dirgha/work/documents.json'), 'utf8')).toBe(before);
    }
    expect((await store.list()).map((entry) => entry.id)).toEqual([existing.id]);
    const validPriorityTarget = join(other, 'valid-invalid-priority.json');
    await writeFile(validPriorityTarget, JSON.stringify(bundle));
    await expect(store.import({ input: validPriorityTarget, priority: 5 as WorkDocument['priority'] })).rejects.toThrow(/priority/);
    expect(await readFile(join(cwd, '.dirgha/work/documents.json'), 'utf8')).toBe(before);
  });

  it('never overwrites a share target, even one it previously created', async () => {
    const root = await store.create({ title: 'Shared' });
    const file = join(other, 'existing.json');
    await writeFile(file, 'do not delete');
    await expect(store.share(root.id, file)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readFile(file, 'utf8')).toBe('do not delete');
    const created = join(other, 'owned.json');
    await store.share(root.id, created);
    const before = await readFile(created, 'utf8');
    await expect(store.share(root.id, created)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readFile(created, 'utf8')).toBe(before);
  });

  it('imports Markdown and nested directories with explicit agent provenance', async () => {
    const parent = await store.create({ title: 'Inbound' });
    const input = join(other, 'incoming');
    await mkdir(join(input, 'specs', 'api'), { recursive: true });
    await writeFile(join(input, 'README.md'), '# Product notes\n\nKeep this **Markdown**.\n');
    await writeFile(join(input, 'specs', 'api', 'search.md'), '# Search specification\n\nAcceptance: offline search.\n');
    await writeFile(join(input, 'specs', 'api', 'ignored.txt'), 'not Markdown');
    const imported = await store.import({ input, parentId: parent.id, project: undefined, agent: 'agent-session/7', priority: 2 });
    expect(imported.documents).toHaveLength(4);
    expect(imported.roots).toEqual(['doc-2', 'doc-3']);
    const all = await store.list();
    expect(all.filter((entry) => entry.source.agent === 'agent-session/7')).toHaveLength(4);
    const specs = all.find((entry) => entry.title === 'specs')!;
    const api = all.find((entry) => entry.title === 'api')!;
    const readme = all.find((entry) => entry.title === 'Product notes')!;
    const spec = all.find((entry) => entry.title === 'Search specification')!;
    expect(readme).toMatchObject({ parentId: parent.id, documentType: 'note', body: '\nKeep this **Markdown**.\n' });
    expect(api.parentId).toBe(specs.id);
    expect(api.priority).toBe(2);
    expect(spec).toMatchObject({ parentId: api.id, body: '\nAcceptance: offline search.\n' });
    expect(spec.source.path).toBe('specs/api/search.md');
    expect(all.some((entry) => entry.body === 'not Markdown')).toBe(false);
    expect(imported.roots).toEqual(['doc-2', 'doc-3']);
    const next = await store.create({ title: 'After import' });
    expect(Number(next.id.slice(4))).toBeGreaterThan(Number(spec.id.slice(4)));
  });

  it('imports a single Markdown file, inline text and bundle text', async () => {
    const file = join(other, 'fallback-name.md');
    await writeFile(file, 'plain body');
    const markdown = await store.import({ input: file, documentType: 'spec', agent: 'a' });
    expect(markdown.documents[0]).toMatchObject({ title: 'fallback name', body: 'plain body', documentType: 'spec' });
    const inline = await store.import({ text: '# Generated\n\nBody', title: 'Inline note', agent: 'a' });
    expect(inline.documents[0]).toMatchObject({ title: 'Inline note', body: '# Generated\n\nBody' });
    const rawBundle = JSON.parse(await readFile(await store.share(inline.roots[0]!, join(other, 'inline.json')).then((result) => result.path), 'utf8'));
    rawBundle.documents[0].id = 'doc-50';
    rawBundle.documents[0].externalId = 'DOC-50';
    rawBundle.rootDocumentId = 'doc-50';
    const bundle = await store.import({ text: JSON.stringify(rawBundle), format: 'bundle' });
    expect(bundle.roots).toEqual(['doc-50']);
    expect((await store.create({ title: 'Next' })).id).toBe('doc-51');
  });

  it('does not follow directory symlinks during agent import', async () => {
    const input = join(other, 'drfa');
    const outside = join(other, 'outside');
    await mkdir(input, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, 'outside.md'), '# Outside');
    await symlink(outside, join(input, 'escape'), 'dir');
    await writeFile(join(input, 'inside.md'), '# Inside');
    const imported = await store.import({ input });
    expect(imported.documents.map((entry) => entry.title)).toEqual(['Inside']);
  });

  it('rejects empty/failed directory imports atomically and malformed stores fail closed', async () => {
    await expect(store.import({ input: join(other, 'missing') })).rejects.toThrow(/not found/);
    const empty = join(other, 'empty');
    await mkdir(empty, { recursive: true });
    await expect(store.import({ input: empty })).rejects.toThrow(/No Markdown/);
    await expect(store.list()).resolves.toEqual([]);
    await mkdir(join(cwd, '.dirgha/work'), { recursive: true });
    await writeFile(join(cwd, '.dirgha/work/documents.json'), '{malformed');
    await expect(store.list()).rejects.toThrow(/not valid JSON/);
    await writeFile(join(cwd, '.dirgha/work/documents.json'), JSON.stringify({ version: 1, nextId: 1, documents: [{ id: 'doc-1' }] }));
    await expect(store.list()).rejects.toThrow(/externalId must be a string/);
    await expect(store.create({ title: 'Must not write' })).rejects.toThrow(/externalId must be a string/);
    expect((JSON.parse(await readFile(join(cwd, '.dirgha/work/documents.json'), 'utf8')) as { documents: unknown[] }).documents).toEqual([{ id: 'doc-1' }]);
  });

  it('preserves Markdown content while selecting only a real heading outside fences', async () => {
    const file = join(other, 'leading-blanks.md');
    const source = '\nIntroductory prose.\n```markdown\n# Example code, not a title\n```\n# Actual title\nBody stays.\n';
    await writeFile(file, source);
    const imported = await store.import({ input: file });
    expect(imported.documents[0]).toMatchObject({
      title: 'Actual title',
      body: '\nIntroductory prose.\n```markdown\n# Example code, not a title\n```\nBody stays.\n',
    });
    const overridden = await store.import({ input: file, title: 'Explicit title' });
    expect(overridden.documents[0]).toMatchObject({ title: 'Explicit title', body: source });
  });

  it('refuses unsafe imported counters and revisions without corrupting the store', async () => {
    const root = await store.create({ title: 'Boundary source' });
    const shared = await store.share(root.id, join(other, 'boundary-source.json'));
    const bundle = JSON.parse(await readFile(shared.path, 'utf8')) as WorkDocumentBundle;
    const boundary = { ...bundle.documents[0]!, id: `doc-${Number.MAX_SAFE_INTEGER - 1}`, externalId: `DOC-${Number.MAX_SAFE_INTEGER - 1}` };
    const unsupported = { ...boundary, id: `doc-${Number.MAX_SAFE_INTEGER}`, externalId: `DOC-${Number.MAX_SAFE_INTEGER}` };
    const bad = join(other, 'unsupported-counter.json');
    await writeFile(bad, JSON.stringify({ ...bundle, rootDocumentId: unsupported.id, documents: [unsupported] }));
    await expect(store.import({ input: bad })).rejects.toThrow(/counter range/);
    const good = join(other, 'safe-boundary.json');
    await writeFile(good, JSON.stringify({ ...bundle, rootDocumentId: boundary.id, documents: [boundary] }));
    await store.import({ input: good });
    const before = await readFile(join(cwd, '.dirgha/work/documents.json'), 'utf8');
    await expect(store.create({ title: 'No unsafe next id' })).rejects.toThrow(/exhausted/);
    expect(await readFile(join(cwd, '.dirgha/work/documents.json'), 'utf8')).toBe(before);
  });

  it('allows explicit bundle overrides to replace or clear imported metadata', async () => {
    await store.create({ title: 'Shared metadata', documentType: 'spec', priority: 4, labels: ['original'] });
    const shared = await store.share('doc-1', join(other, 'metadata.json'));
    const recipient = new LocalWorkDocuments(join(other, 'recipient'));
    const imported = await recipient.import({ input: shared.path, priority: null, documentType: 'decision', labels: ['received', 'local'] });
    expect(imported.documents[0]).toMatchObject({ documentType: 'decision', labels: ['received', 'local'] });
    expect(imported.documents[0]?.priority).toBeUndefined();
  });

  it('serializes concurrent store mutations and preserves every created document', async () => {
    const created = await Promise.all(Array.from({ length: 20 }, (_, index) =>
      new LocalWorkDocuments(cwd).create({ title: `Concurrent ${index}` }),
    ));
    expect(new Set(created.map((entry) => entry.id)).size).toBe(20);
    expect(await store.list()).toHaveLength(20);
    expect(await readFile(join(cwd, '.dirgha/work/documents.json.lock'), 'utf8').catch(() => '')).toBe('');
  });

  it('stops directory traversal at the Markdown-file limit without writing', async () => {
    const input = join(other, 'many-files');
    await mkdir(input, { recursive: true });
    await Promise.all(Array.from({ length: 1001 }, (_, index) => writeFile(join(input, `${String(index).padStart(4, '0')}.md`), `# ${index}`)));
    await expect(store.import({ input })).rejects.toThrow(/limited to 1000/);
    await expect(store.list()).resolves.toEqual([]);
  });

  it('preserves custom work-file paths while storing documents beside default items', () => {
    expect(localWorkFilePath(cwd, 'custom/items.json')).toBe(join(cwd, 'custom/items.json'));
    expect(localWorkFilePath(cwd)).toBe(join(cwd, '.dirgha/work/items.json'));
  });
});
