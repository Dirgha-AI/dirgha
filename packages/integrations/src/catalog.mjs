import { readFile } from 'node:fs/promises';

/**
 * Provider catalog: declarative tool definitions over official REST APIs.
 * The catalog is data, not code. One generic executor serves every provider;
 * a connector hook is needed only where an API is not plain REST with a
 * bearer/API-key credential (GraphQL bodies, Stripe form encoding, Gmail
 * raw messages — handled in gateway.mjs by provider id, never by copying
 * executor logic per provider).
 */
export const AUTH_SCHEMES = new Set(['bearer', 'api_key_header', 'basic_secret', 'header_value']);
export const ACCESS = new Set(['read', 'write', 'spend']);
export const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

export class CatalogError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CatalogError';
    this.code = 'CATALOG_ERROR';
  }
}

export function validateCatalog(catalog) {
  if (!catalog || !Array.isArray(catalog.providers)) {
    throw new CatalogError('catalog.providers must be an array');
  }
  const providerIds = new Set();
  for (const provider of catalog.providers) {
    if (!provider.id || providerIds.has(provider.id)) {
      throw new CatalogError(`duplicate or missing provider id: ${provider.id}`);
    }
    providerIds.add(provider.id);
    if (!provider.name) throw new CatalogError(`${provider.id}: name is required`);
    if (!/^https:\/\//.test(provider.apiBase ?? '')) {
      throw new CatalogError(`${provider.id}: apiBase must be an https URL`);
    }
    const auth = provider.auth ?? {};
    if (!AUTH_SCHEMES.has(auth.scheme)) {
      throw new CatalogError(`${provider.id}: unknown auth scheme ${auth.scheme}`);
    }
    if (auth.scheme === 'api_key_header' || auth.scheme === 'header_value') {
      if (!auth.header) throw new CatalogError(`${provider.id}: auth.header is required for ${auth.scheme}`);
    }
    if (!Array.isArray(provider.tools) || provider.tools.length === 0) {
      throw new CatalogError(`${provider.id}: tools must be a non-empty array`);
    }
    const toolIds = new Set();
    for (const tool of provider.tools) {
      if (!tool.id || toolIds.has(tool.id)) {
        throw new CatalogError(`${provider.id}: duplicate or missing tool id ${tool.id}`);
      }
      toolIds.add(tool.id);
      if (!tool.name || !tool.description) {
        throw new CatalogError(`${provider.id}.${tool.id}: name and description are required`);
      }
      if (!ACCESS.has(tool.access)) {
        throw new CatalogError(`${provider.id}.${tool.id}: access must be read, write, or spend`);
      }
      if (!METHODS.has(tool.method)) {
        throw new CatalogError(`${provider.id}.${tool.id}: unsupported method ${tool.method}`);
      }
      if (!String(tool.path ?? '').startsWith('/')) {
        throw new CatalogError(`${provider.id}.${tool.id}: path must start with /`);
      }
      if (tool.headers !== undefined) {
        if (!tool.headers || typeof tool.headers !== 'object' || Array.isArray(tool.headers)) {
          throw new CatalogError(`${provider.id}.${tool.id}: headers must be an object of header name to value`);
        }
        const reserved = new Set(['authorization']);
        if (auth.header) reserved.add(String(auth.header).toLowerCase());
        for (const name of Object.keys(provider.headers ?? {})) reserved.add(name.toLowerCase());
        for (const [name, value] of Object.entries(tool.headers)) {
          if (!/^[A-Za-z0-9-]+$/.test(name)) {
            throw new CatalogError(`${provider.id}.${tool.id}: invalid header name ${name}`);
          }
          if (reserved.has(name.toLowerCase())) {
            throw new CatalogError(`${provider.id}.${tool.id}: header ${name} collides with the credential header`);
          }
          if (typeof value !== 'string' || value.length === 0) {
            throw new CatalogError(`${provider.id}.${tool.id}: header ${name} must be a non-empty string`);
          }
          if (/[\r\n]/.test(value)) {
            throw new CatalogError(`${provider.id}.${tool.id}: header ${name} must not contain CR or LF`);
          }
        }
      }
      if (tool.access === 'write' && !/requires approval/i.test(tool.description)) {
        throw new CatalogError(`${provider.id}.${tool.id}: write tools must flag that they require approval`);
      }
    }
  }
  return catalog;
}

export async function loadCatalog(path) {
  const raw = await readFile(path, 'utf8');
  return validateCatalog(JSON.parse(raw));
}

export function createCatalogIndex(catalog) {
  validateCatalog(catalog);
  const byId = new Map(catalog.providers.map((p) => [p.id, p]));

  function getProvider(providerId) {
    return byId.get(providerId) ?? null;
  }

  function getTool(providerId, toolId) {
    const provider = getProvider(providerId);
    if (!provider) return null;
    const tool = provider.tools.find((t) => t.id === toolId) ?? null;
    return tool ? { provider, tool } : null;
  }

  function allTools() {
    const out = [];
    for (const provider of catalog.providers) {
      for (const tool of provider.tools) out.push({ provider, tool });
    }
    return out;
  }

  /**
   * Keyword search over providers and tools. Deliberately simple scoring —
   * this is discovery for the agent, not ranking for its own sake. Exact
   * id/name hits beat description mentions; access/category filter hard.
   */
  function searchTools(query = '', { access = null, category = null, limit = 20 } = {}) {
    const tokens = String(query).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    const scored = [];
    for (const { provider, tool } of allTools()) {
      if (access && tool.access !== access) continue;
      if (category && provider.category !== category) continue;
      if (tokens.length === 0) {
        scored.push({ score: 0, providerId: provider.id, providerName: provider.name, tool });
        continue;
      }
      const hayProvider = `${provider.id} ${provider.name} ${provider.category}`.toLowerCase();
      const hayTool = `${tool.id} ${tool.name} ${tool.description}`.toLowerCase();
      let score = tokens.reduce((sum, token) => {
        if (hayTool.includes(token)) sum += 2;
        if (hayProvider.includes(token)) sum += 1;
        if (tool.id === token || provider.id === token) sum += 5;
        return sum;
      }, 0);
      if (score > 0) scored.push({ score, providerId: provider.id, providerName: provider.name, tool });
    }
    scored.sort((a, b) => b.score - a.score || a.tool.id.localeCompare(b.tool.id));
    return scored.slice(0, limit).map(({ providerId, providerName, tool }) => ({
      providerId,
      providerName,
      toolId: tool.id,
      name: tool.name,
      description: tool.description,
      access: tool.access,
      method: tool.method,
      path: tool.path,
    }));
  }

  return {
    providers: catalog.providers,
    getProvider,
    getTool,
    allTools,
    searchTools,
    toolCount: () => allTools().length,
  };
}
