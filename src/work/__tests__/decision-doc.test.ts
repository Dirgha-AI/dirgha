import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DECISION_DOC_TITLE,
  LINEAR_DOCUMENT_CREATE_MUTATION,
  LINEAR_DOCUMENT_UPDATE_MUTATION,
  LINEAR_DOCUMENTS_BY_TITLE_QUERY,
  buildDecisionDocContainer,
  createLinearDocumentClient,
  planDecisionDocSync,
  renderDecisionLogDocument,
  syncDecisionDoc,
  type LinearDocumentClient,
  type LinearDocumentSummary,
} from '../decision-doc.js';
import type { WorkDecisionSummary } from '../decisions.js';

function summary(overrides: Partial<WorkDecisionSummary> = {}): WorkDecisionSummary {
  return {
    receiptId: 'work-decision-aaa',
    actionId: 'work.decision:local-1:ALLOW:triage.accept',
    workItemId: 'local:local-1',
    workItemExternalId: 'local-1',
    decision: 'ALLOW',
    reasonCode: 'triage.accept',
    rationale: 'Clear reproduction.',
    proposedAction: 'Move to in_progress',
    actor: 'salik',
    issuedAt: '2026-12-30T10:00:00.000Z',
    issuer: 'dirgha-cli',
    keyId: 'key-1',
    ...overrides,
  };
}

describe('decision log document rendering', () => {
  it('renders a deterministic Markdown table sorted by issued time then receipt id', () => {
    const log = renderDecisionLogDocument([
      summary({ receiptId: 'work-decision-bbb', decision: 'DENY', issuedAt: '2026-12-30T11:00:00.000Z', reasonCode: 'scope.defer' }),
      summary({ receiptId: 'work-decision-aaa' }),
    ]);
    expect(log).toBe(renderDecisionLogDocument([
      summary({ receiptId: 'work-decision-aaa' }),
      summary({ receiptId: 'work-decision-bbb', decision: 'DENY', issuedAt: '2026-12-30T11:00:00.000Z', reasonCode: 'scope.defer' }),
    ]));
    expect(log).toContain('# Dirgha decision log');
    expect(log).toContain('2 decision receipt(s)');
    expect(log.indexOf('work-decision-aaa')).toBeLessThan(log.indexOf('work-decision-bbb'));
    expect(log).toContain('| 2026-12-30T10:00:00.000Z | ALLOW | local:local-1 | triage.accept | salik | work-decision-aaa | key-1 |');
    expect(log).toContain('Proposed action: Move to in_progress');
  });

  it('uses a custom title, escapes pipes and handles missing fields and empty logs', () => {
    const log = renderDecisionLogDocument(
      [
        summary({ reasonCode: 'scope|defer', rationale: null, workItemId: null, keyId: null, receiptId: null }),
        summary({ receiptId: 'work-decision-ccc', rationale: 'multi\nline', issuedAt: '2026-12-30T12:00:00.000Z' }),
      ],
      { title: 'Ops decisions' },
    );
    expect(log).toContain('# Ops decisions');
    expect(log).toContain('| scope\\|defer |');
    expect(log).toContain('| — |');
    expect(log).toContain('(no rationale recorded)');
    expect(log).toContain('multi\nline');
    expect(renderDecisionLogDocument([])).toContain('No work decisions recorded.');
  });
});

describe('decision document container', () => {
  it('accepts at most one container and trims values', () => {
    expect(buildDecisionDocContainer({})).toBeUndefined();
    expect(buildDecisionDocContainer({ projectId: ' P-LIN-123 ' })).toEqual({ projectId: 'P-LIN-123' });
    expect(buildDecisionDocContainer({ issueId: 'ENG-12', teamId: '' })).toEqual({ issueId: 'ENG-12' });
    expect(() => buildDecisionDocContainer({ projectId: 'P-1', teamId: 'T-1' })).toThrow(/Choose one Linear document container/);
  });
});

describe('decision document planner', () => {
  it('plans create, update, unchanged and explicit --doc-id updates', () => {
    const summaries = [summary()];
    const create = planDecisionDocSync({ summaries, container: { projectId: 'P-1' } });
    expect(create.action).toBe('create');
    expect(create.title).toBe(DEFAULT_DECISION_DOC_TITLE);
    expect(create.container).toEqual({ projectId: 'P-1' });
    expect(create.documentId).toBeUndefined();
    expect(create.content).toBe(renderDecisionLogDocument(summaries));

    const unchanged = planDecisionDocSync({
      summaries,
      existing: { id: 'doc-1', title: DEFAULT_DECISION_DOC_TITLE, content: create.content },
    });
    expect(unchanged.action).toBe('unchanged');
    expect(unchanged.documentId).toBe('doc-1');

    const update = planDecisionDocSync({
      summaries,
      existing: { id: 'doc-1', title: DEFAULT_DECISION_DOC_TITLE, content: '# stale' },
    });
    expect(update.action).toBe('update');
    expect(update.documentId).toBe('doc-1');

    const explicit = planDecisionDocSync({ summaries, documentId: 'doc-9', title: 'Ops log' });
    expect(explicit.action).toBe('update');
    expect(explicit.documentId).toBe('doc-9');
    expect(explicit.title).toBe('Ops log');
    expect(explicit.updateTitle).toBe(true);

    const byIdOnly = planDecisionDocSync({ summaries, documentId: 'doc-9' });
    expect(byIdOnly.action).toBe('update');
    expect(byIdOnly.updateTitle).toBe(false);
    expect(byIdOnly.content).toContain('# Dirgha decision log');
  });
});

function fakeClient(existing?: LinearDocumentSummary) {
  const calls: Array<{ op: string; args: unknown }> = [];
  const client: LinearDocumentClient = {
    async findDocumentByTitle(title) {
      calls.push({ op: 'find', args: title });
      return existing;
    },
    async createDocument(input) {
      calls.push({ op: 'create', args: input });
      return { id: 'doc-new', title: input.title, content: input.content };
    },
    async updateDocument(id, input) {
      calls.push({ op: 'update', args: { id, input } });
      return { id, title: input.title ?? '', content: input.content ?? '' };
    },
  };
  return { client, calls };
}

describe('decision document sync', () => {
  it('dry-run never touches the client and reports the planned action', async () => {
    const { client, calls } = fakeClient();
    const result = await syncDecisionDoc({ summaries: [summary()], client, apply: false, container: { projectId: 'P-1' } });
    expect(result).toMatchObject({ dry_run: true, action: 'create', applied: false, container: { projectId: 'P-1' } });
    expect(result.reason).toContain('dry run');
    expect(calls).toHaveLength(0);
  });

  it('apply creates with the container, updates on difference and skips unchanged', async () => {
    const created = fakeClient();
    const createdResult = await syncDecisionDoc({
      summaries: [summary()],
      client: created.client,
      apply: true,
      container: { projectId: 'P-LIN-123' },
    });
    expect(createdResult).toMatchObject({ dry_run: false, action: 'create', applied: true, document_id: 'doc-new' });
    expect(created.calls.map((call) => call.op)).toEqual(['find', 'create']);
    expect(created.calls[1]!.args).toMatchObject({ projectId: 'P-LIN-123', title: DEFAULT_DECISION_DOC_TITLE });

    const existing = { id: 'doc-1', title: DEFAULT_DECISION_DOC_TITLE, content: '# stale' };
    const updated = fakeClient(existing);
    const updatedResult = await syncDecisionDoc({ summaries: [summary()], client: updated.client, apply: true });
    expect(updatedResult).toMatchObject({ action: 'update', applied: true, document_id: 'doc-1' });
    expect(updated.calls.map((call) => call.op)).toEqual(['find', 'update']);

    const same = fakeClient({ id: 'doc-1', title: DEFAULT_DECISION_DOC_TITLE, content: renderDecisionLogDocument([summary()]) });
    const sameResult = await syncDecisionDoc({ summaries: [summary()], client: same.client, apply: true });
    expect(sameResult).toMatchObject({ action: 'unchanged', applied: false, document_id: 'doc-1' });
    expect(same.calls.map((call) => call.op)).toEqual(['find']);
  });

  it('updates by --doc-id without renaming unless a title was given, and falls back to the requested id', async () => {
    const calls: Array<{ id: string; input: { title?: string; content?: string } }> = [];
    const client: LinearDocumentClient = {
      async findDocumentByTitle() {
        throw new Error('find must not be called with --doc-id');
      },
      async createDocument() {
        throw new Error('create must not be called');
      },
      async updateDocument(id, input) {
        calls.push({ id, input });
        return { id: '', title: 'kept', content: input.content ?? '' };
      },
    };
    const byId = await syncDecisionDoc({ summaries: [summary()], client, apply: true, documentId: 'doc-9' });
    expect(byId).toMatchObject({ action: 'update', applied: true, document_id: 'doc-9' });
    expect(calls[0]).toEqual({ id: 'doc-9', input: { content: renderDecisionLogDocument([summary()]) } });
    expect('title' in calls[0]!.input).toBe(false);

    const renamed = await syncDecisionDoc({ summaries: [summary()], client, apply: true, documentId: 'doc-9', title: 'Ops log' });
    expect(renamed.title).toBe('Ops log');
    expect(calls[1]).toEqual({ id: 'doc-9', input: { title: 'Ops log', content: renderDecisionLogDocument([summary()], { title: 'Ops log' }) } });
  });

  it('apply refuses to create without a container or without a client', async () => {
    const { client, calls } = fakeClient();
    await expect(syncDecisionDoc({ summaries: [summary()], client, apply: true })).rejects.toThrow(/requires a container/);
    expect(calls.map((call) => call.op)).toEqual(['find']);
    await expect(syncDecisionDoc({ summaries: [summary()], apply: true, container: { projectId: 'P-1' } })).rejects.toThrow(
      /requires Linear credentials/,
    );
  });
});

describe('Linear documents client', () => {
  function fakeFetch(response: { status?: number; body: unknown }) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const impl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      const status = response.status ?? 200;
      const text = typeof response.body === 'string' ? response.body : JSON.stringify(response.body);
      return {
        ok: status >= 200 && status < 300,
        status,
        text: async () => text,
        json: async () => JSON.parse(text),
      } as unknown as Response;
    }) as unknown as typeof fetch;
    return { impl, calls };
  }

  it('finds a document by exact title with the raw API key and returns the matching node', async () => {
    const { impl, calls } = fakeFetch({
      body: {
        data: {
          documents: {
            nodes: [
              { id: 'doc-other', title: 'Other', content: 'x' },
              { id: 'doc-1', title: 'Dirgha decision log', content: '# log', updatedAt: '2026-12-30T10:00:00.000Z' },
            ],
          },
        },
      },
    });
    const client = createLinearDocumentClient({ apiKey: 'lin_api_key', endpoint: 'https://linear.test/graphql', fetchImpl: impl });
    const found = await client.findDocumentByTitle('Dirgha decision log');
    expect(found).toEqual({ id: 'doc-1', title: 'Dirgha decision log', content: '# log', updatedAt: '2026-12-30T10:00:00.000Z' });
    const body = JSON.parse(String(calls[0]!.init.body)) as { query: string; variables: Record<string, unknown> };
    expect(body.query).toBe(LINEAR_DOCUMENTS_BY_TITLE_QUERY);
    expect(body.variables).toEqual({ title: 'Dirgha decision log' });
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe('lin_api_key');
    expect(calls[0]!.url).toBe('https://linear.test/graphql');
  });

  it('returns undefined when no document matches and uses Bearer for OAuth tokens', async () => {
    const { impl, calls } = fakeFetch({ body: { data: { documents: { nodes: [{ id: 'doc-2', title: 'Elsewhere' }] } } } });
    const client = createLinearDocumentClient({ accessToken: 'oauth-token', fetchImpl: impl });
    expect(await client.findDocumentByTitle('Dirgha decision log')).toBeUndefined();
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer oauth-token');
    expect(calls[0]!.url).toBe('https://api.linear.app/graphql');
  });

  it('creates and updates documents with the exact mutations and variables', async () => {
    const { impl, calls } = fakeFetch({
      body: { data: { documentCreate: { success: true, document: { id: 'doc-3', title: 'T', content: 'C' } }, documentUpdate: { success: true, document: { id: 'doc-3', title: 'T2', content: 'C2' } } } },
    });
    const client = createLinearDocumentClient({ apiKey: 'k', fetchImpl: impl });
    const created = await client.createDocument({ title: 'T', content: 'C', projectId: 'P-LIN-123' });
    expect(created).toMatchObject({ id: 'doc-3', title: 'T', content: 'C' });
    const createBody = JSON.parse(String(calls[0]!.init.body)) as { query: string; variables: { input: Record<string, unknown> } };
    expect(createBody.query).toBe(LINEAR_DOCUMENT_CREATE_MUTATION);
    expect(createBody.variables.input).toEqual({ title: 'T', content: 'C', projectId: 'P-LIN-123' });

    const updated = await client.updateDocument('doc-3', { title: 'T2', content: 'C2' });
    expect(updated).toMatchObject({ id: 'doc-3', title: 'T2', content: 'C2' });
    const updateBody = JSON.parse(String(calls[1]!.init.body)) as { query: string; variables: Record<string, unknown> };
    expect(updateBody.query).toBe(LINEAR_DOCUMENT_UPDATE_MUTATION);
    expect(updateBody.variables).toEqual({ id: 'doc-3', input: { title: 'T2', content: 'C2' } });
  });

  it('fails closed on GraphQL errors, failed mutations, non-JSON and missing credentials', async () => {
    expect(() => createLinearDocumentClient({})).toThrow(/require an API key/);
    const errors = fakeFetch({ body: { errors: [{ message: 'bad title' }] } });
    const client = createLinearDocumentClient({ apiKey: 'k', fetchImpl: errors.impl });
    await expect(client.findDocumentByTitle('T')).rejects.toThrow(/Linear API error \(HTTP 200\): bad title/);

    const failed = fakeFetch({ body: { data: { documentCreate: { success: false } } } });
    await expect(
      createLinearDocumentClient({ apiKey: 'k', fetchImpl: failed.impl }).createDocument({ title: 'T', content: 'C', teamId: 'T-1' }),
    ).rejects.toThrow(/documentCreate did not succeed/);

    const notJson = fakeFetch({ status: 500, body: '<html>oops</html>' });
    await expect(
      createLinearDocumentClient({ apiKey: 'k', fetchImpl: notJson.impl }).updateDocument('doc-1', { content: 'x' }),
    ).rejects.toThrow(/non-JSON \(HTTP 500\)/);
  });
});
