import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createVault, parseKey } from './vault.mjs';
import { createStore } from './store.mjs';
import { loadCatalog, createCatalogIndex } from './catalog.mjs';
import { createGateway } from './gateway.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CATALOG = join(here, '..', 'catalog', 'providers.json');

/**
 * Wire vault + store + catalog + gateway from operator configuration.
 * The key is required: a credential store without encryption at rest is
 * not a thing we ship, even in development.
 */
export async function createRuntime({
  catalogPath = DEFAULT_CATALOG,
  dataFile = null,
  key = process.env.DIRGHA_INTEGRATIONS_KEY,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15000,
  approvalKey = process.env.DIRGHA_INTEGRATIONS_APPROVAL_KEY || null,
} = {}) {
  if (!key) {
    throw new Error('DIRGHA_INTEGRATIONS_KEY is required (32 bytes, hex or base64)');
  }
  const vault = createVault(parseKey(key));
  const catalogData = await loadCatalog(catalogPath);
  const catalog = createCatalogIndex(catalogData);
  const store = createStore({ file: dataFile, vault });
  await store.init();
  const gateway = createGateway({ catalog, store, fetchImpl, timeoutMs, approvalKey });
  return { vault, catalog, store, gateway };
}
