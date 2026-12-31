import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkSubcommand } from '../work.js';
import {
  LINEAR_DOCUMENT_CREATE_MUTATION,
  LINEAR_DOCUMENT_UPDATE_MUTATION,
  LINEAR_DOCUMENTS_BY_TITLE_QUERY,
} from '../../../work/decision-doc.js';

function captureOutput(): { stdout: string; stderr: string; clear(): void; restore(): void } {
  const out: string[] = [];
  const err: string[] = [];
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  return {
    get stdout() {
      return out.join('');
    },
    get stderr() {
      return err.join('');
    },
    clear: () => {
      out.length = 0;
      err.length = 0;
    },
    restore: () => {
      outSpy.mockRestore();
      errSpy.mockRestore();
    },
  };
}

describe('dirgha work decisions --sync-doc', () => {
  let dir: string;
  let output: ReturnType<typeof captureOutput>;
  let privateKeyPath: string;
  let publicKeyPath: string;
  let otherPublicKeyPath: string;
  const sub = createWorkSubcommand();

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dirgha-work-doc-'));
    output = captureOutput();
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    privateKeyPath = join(dir, 'private.pem');
    publicKeyPath = join(dir, 'public.pem');
    otherPublicKeyPath = join(dir, 'other-public.pem');
    await writeFile(privateKeyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), 'utf8');
    await writeFile(publicKeyPath, publicKey.export({ type: 'spki', format: 'pem' }).toString(), 'utf8');
    await writeFile(
      otherPublicKeyPath,
      generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      'utf8',
    );
    expect(await sub.run(['new', '--title', 'Fix parser edge case'], { cwd: dir })).toBe(0);
    output.clear();
    expect(
      await sub.run(
        ['decide', 'local-1', '--decision', 'allow', '--reason-code', 'triage.accept', '--rationale', 'Clear repro.', '--key', privateKeyPath, '--key-id', 'k1'],
        { cwd: dir },
      ),
    ).toBe(0);
    output.clear();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    output.restore();
    await rm(dir, { recursive: true, force: true });
  });

  it('plans a document in dry-run without any network call', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const code = await sub.run(['decisions', '--sync-doc', '--project', 'P-LIN-123', '--json'], { cwd: dir });
    expect(code).toBe(0);
    const parsed = JSON.parse(output.stdout) as {
      decisions: unknown[];
      docSync: { dry_run: boolean; action: string; title: string; content: string; applied: boolean; container: unknown; reason: string };
    };
    expect(parsed.decisions).toHaveLength(1);
    expect(parsed.docSync).toMatchObject({
      dry_run: true,
      action: 'create',
      title: 'Dirgha decision log',
      applied: false,
      container: { projectId: 'P-LIN-123' },
    });
    expect(parsed.docSync.content).toContain('triage.accept');
    expect(parsed.docSync.reason).toContain('dry run');
    expect(fetchSpy).not.toHaveBeenCalled();

    output.clear();
    const text = await sub.run(['decisions', '--sync-doc', '--doc-title', 'Ops log', '--doc-id', 'doc-7'], { cwd: dir });
    expect(text).toBe(0);
    expect(output.stdout).toContain("Decision document: update 'Ops log' (doc-7)");
    expect(output.stdout).toContain('Dry run: nothing sent to Linear');
  });

  it('refuses to sync when --verify finds an invalid receipt', async () => {
    const code = await sub.run(
      ['decisions', '--sync-doc', '--verify', '--public-key', otherPublicKeyPath, '--project', 'P-1', '--json'],
      { cwd: dir },
    );
    expect(code).toBe(1);
    const parsed = JSON.parse(output.stdout) as { docSync?: unknown; docSyncError?: string; verification: { ok: boolean } };
    expect(parsed.verification.ok).toBe(false);
    expect(parsed.docSync).toBeUndefined();
    expect(parsed.docSyncError).toContain('refusing to sync an unverified decision log');
  });

  it('rejects two containers and missing credentials on --apply', async () => {
    const conflict = await sub.run(['decisions', '--sync-doc', '--project', 'P-1', '--team', 'T-1'], { cwd: dir });
    expect(conflict).toBe(1);
    expect(output.stderr).toContain('Choose one Linear document container');

    output.clear();
    vi.stubEnv('LINEAR_API_KEY', '');
    vi.stubEnv('DIRGHA_LINEAR_API_KEY', '');
    vi.stubEnv('DIRGHA_LINEAR_ACCESS_TOKEN', '');
    const noCreds = await sub.run(['decisions', '--sync-doc', '--apply', '--project', 'P-1'], { cwd: dir });
    expect(noCreds).toBe(1);
    expect(output.stderr).toContain('Linear documents require an API key or access token');
  });

  it('creates the document with --apply through Linear GraphQL', async () => {
    vi.stubEnv('LINEAR_API_KEY', 'lin_api_test');
    const calls: Array<{ query: string; variables: Record<string, unknown> }> = [];
    const fetchStub = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> };
      calls.push(body);
      const data = body.query === LINEAR_DOCUMENTS_BY_TITLE_QUERY
        ? { documents: { nodes: [] } }
        : body.query === LINEAR_DOCUMENT_CREATE_MUTATION
          ? { documentCreate: { success: true, document: { id: 'doc-42', title: 'Dirgha decision log', content: 'x' } } }
          : {};
      return { ok: true, status: 200, text: async () => JSON.stringify({ data }) } as unknown as Response;
    });
    vi.stubGlobal('fetch', fetchStub);

    const code = await sub.run(['decisions', '--sync-doc', '--apply', '--project', 'P-LIN-123', '--json'], { cwd: dir });
    expect(code).toBe(0);
    const parsed = JSON.parse(output.stdout) as { docSync: { action: string; applied: boolean; document_id: string; dry_run: boolean } };
    expect(parsed.docSync).toMatchObject({ action: 'create', applied: true, document_id: 'doc-42', dry_run: false });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.variables.input).toMatchObject({
      title: 'Dirgha decision log',
      projectId: 'P-LIN-123',
    });
    expect(String((calls[1]!.variables.input as { content: string }).content)).toContain('triage.accept');
    const auth = (fetchStub.mock.calls[0]![1] as RequestInit).headers as Record<string, string>;
    expect(auth.authorization).toBe('lin_api_test');

    output.clear();
    const text = await sub.run(['decisions', '--sync-doc', '--apply', '--project', 'P-LIN-123'], { cwd: dir });
    expect(text).toBe(0);
    expect(output.stdout).toContain("Synced Linear document 'Dirgha decision log' (create).");
  });

  it('updates by --doc-id without renaming and accepts LINEAR_API_KEY when DIRGHA_LINEAR_API_KEY is blank', async () => {
    vi.stubEnv('DIRGHA_LINEAR_API_KEY', '');
    vi.stubEnv('LINEAR_API_KEY', 'lin_api_fallback');
    const calls: Array<{ query: string; variables: Record<string, unknown> }> = [];
    const fetchStub = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> };
      calls.push(body);
      const data = body.query === LINEAR_DOCUMENT_UPDATE_MUTATION
        ? { documentUpdate: { success: true, document: { id: 'doc-7', title: 'Existing handbook', content: 'x' } } }
        : {};
      return { ok: true, status: 200, text: async () => JSON.stringify({ data }) } as unknown as Response;
    });
    vi.stubGlobal('fetch', fetchStub);

    const code = await sub.run(['decisions', '--sync-doc', '--apply', '--doc-id', 'doc-7', '--json'], { cwd: dir });
    expect(code).toBe(0);
    const parsed = JSON.parse(output.stdout) as { docSync: { action: string; applied: boolean; document_id: string; title: string } };
    expect(parsed.docSync).toMatchObject({ action: 'update', applied: true, document_id: 'doc-7' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.query).toBe(LINEAR_DOCUMENT_UPDATE_MUTATION);
    expect(calls[0]!.variables.id).toBe('doc-7');
    expect(calls[0]!.variables.input).toEqual({ content: parsed.docSync && (calls[0]!.variables.input as { content: string }).content });
    expect('title' in (calls[0]!.variables.input as Record<string, unknown>)).toBe(false);
    const auth = (fetchStub.mock.calls[0]![1] as RequestInit).headers as Record<string, string>;
    expect(auth.authorization).toBe('lin_api_fallback');
  });
});
