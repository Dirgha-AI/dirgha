import { loadCatalog, createCatalogIndex } from '../src/catalog.mjs';
import { DEFAULT_CATALOG } from '../src/runtime.mjs';
import { createVault } from '../src/vault.mjs';
import { createStore } from '../src/store.mjs';
import { createGateway } from '../src/gateway.mjs';

export const TEST_KEY = 'ab'.repeat(32);

export function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

export function mockFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    return handler(String(url), options, calls.length);
  };
  return { fetchImpl, calls };
}

export async function makeGateway(fetchImpl) {
  const catalog = createCatalogIndex(await loadCatalog(DEFAULT_CATALOG));
  const vault = createVault(TEST_KEY);
  const store = createStore({ file: null, vault });
  await store.init();
  const gateway = createGateway({ catalog, store, fetchImpl });
  return { catalog, vault, store, gateway };
}
