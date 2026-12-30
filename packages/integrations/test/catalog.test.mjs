import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { loadCatalog, createCatalogIndex, validateCatalog } from '../src/catalog.mjs';
import { DEFAULT_CATALOG } from '../src/runtime.mjs';

describe('catalog', () => {
  test('tier-0 catalog loads and validates', async () => {
    const catalog = createCatalogIndex(await loadCatalog(DEFAULT_CATALOG));
    assert.equal(catalog.providers.length, 20);
    assert.ok(catalog.toolCount() >= 50, `expected >=50 tools, got ${catalog.toolCount()}`);
  });

  test('instabox provider exposes sandbox lifecycle tools with approval-gated writes', async () => {
    const catalog = createCatalogIndex(await loadCatalog(DEFAULT_CATALOG));
    const provider = catalog.getProvider('instabox');
    assert.equal(provider.apiBase, 'https://api.instabox.sh');
    assert.equal(provider.auth.scheme, 'api_key_header');
    assert.equal(provider.auth.header, 'X-API-Key');
    const exec = provider.tools.find((t) => t.id === 'machines.exec');
    assert.equal(exec.access, 'write');
    assert.match(exec.description, /requires approval/i);
    assert.equal(provider.tools.find((t) => t.id === 'machines.list').access, 'read');
    const results = catalog.searchTools('heavy processing sandbox');
    assert.ok(results.some((r) => r.providerId === 'instabox'));
  });

  test('validation rejects malformed per-tool headers', async () => {
    const good = await loadCatalog(DEFAULT_CATALOG);
    const bad = structuredClone(good);
    const instabox = bad.providers.find((p) => p.id === 'instabox');
    instabox.tools[0].headers = { 'Bad Header': '$uuid' };
    assert.throws(() => validateCatalog(bad), /invalid header name/);
    const empty = structuredClone(good);
    empty.providers.find((p) => p.id === 'instabox').tools[0].headers = { 'Idempotency-Key': '' };
    assert.throws(() => validateCatalog(empty), /non-empty string/);
    const crlf = structuredClone(good);
    crlf.providers.find((p) => p.id === 'instabox').tools[0].headers = { 'Idempotency-Key': 'abc\r\nX-Evil: 1' };
    assert.throws(() => validateCatalog(crlf), /CR or LF/);
    const collision = structuredClone(good);
    collision.providers.find((p) => p.id === 'instabox').tools[0].headers = { 'x-api-key': 'catalog-value' };
    assert.throws(() => validateCatalog(collision), /collides with the credential header/);
    const authCollision = structuredClone(good);
    authCollision.providers.find((p) => p.id === 'instabox').tools[0].headers = { Authorization: 'Bearer nope' };
    assert.throws(() => validateCatalog(authCollision), /collides with the credential header/);
  });

  test('validation rejects a duplicate tool id and a non-https base', async () => {
    const good = await loadCatalog(DEFAULT_CATALOG);
    const dup = structuredClone(good);
    dup.providers[0].tools.push(structuredClone(dup.providers[0].tools[0]));
    assert.throws(() => validateCatalog(dup), /duplicate/);
    const bad = structuredClone(good);
    bad.providers[0].apiBase = 'http://api.github.com';
    assert.throws(() => validateCatalog(bad), /https/);
  });

  test('search finds write tools by intent words', async () => {
    const catalog = createCatalogIndex(await loadCatalog(DEFAULT_CATALOG));
    const results = catalog.searchTools('send email');
    assert.ok(results.some((r) => r.providerId === 'gmail' && r.toolId === 'messages.send' && r.access === 'write'));
    assert.ok(results.some((r) => r.providerId === 'resend'));
  });

  test('search filters hard by access class', async () => {
    const catalog = createCatalogIndex(await loadCatalog(DEFAULT_CATALOG));
    const results = catalog.searchTools('create', { access: 'spend' });
    assert.ok(results.every((r) => r.access === 'spend'));
    assert.ok(results.some((r) => r.providerId === 'stripe'));
  });
});
