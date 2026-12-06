import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { loadCatalog, createCatalogIndex, validateCatalog } from '../src/catalog.mjs';
import { DEFAULT_CATALOG } from '../src/runtime.mjs';

describe('catalog', () => {
  test('tier-0 catalog loads and validates', async () => {
    const catalog = createCatalogIndex(await loadCatalog(DEFAULT_CATALOG));
    assert.equal(catalog.providers.length, 15);
    assert.ok(catalog.toolCount() >= 50, `expected >=50 tools, got ${catalog.toolCount()}`);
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
