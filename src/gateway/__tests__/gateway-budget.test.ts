import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  GatewayKeyAuthenticator,
  KeyAuthConfigError,
  gatewayKeyAuthFromEnv,
  hashGatewayToken,
  parseGatewayKeys,
} from '../keyAuth.js';
import { TenantBudgetManager, UNKNOWN_COST, type BudgetPolicy } from '../observability/budget.js';
import { createRequire } from 'node:module';
import { BudgetStore, BudgetStoreError } from '../observability/budgetStore.js';

const dirs: string[] = [];
const stores: BudgetStore[] = [];
const T0 = 1_800_000_000_000; // aligned to a 60s window

function tempDbPath(name = 'budget.sqlite'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dirgha-budget-store-'));
  dirs.push(dir);
  return path.join(dir, name);
}

function openStore(dbPath: string, policy: BudgetPolicy, clock: { now: number }, ttl = 120_000): BudgetStore {
  const store = BudgetStore.open({ path: dbPath, policy, now: () => clock.now, reservationTtlMs: ttl });
  stores.push(store);
  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const POLICY: BudgetPolicy = {
  tenants: {
    alpha: { requests: 3, windowMs: 60_000, tokenBudget: 1000, usdBudget: 0.5 },
    beta: { requests: 10, windowMs: 60_000, tokenBudget: 100, usdBudget: 0.5 },
    abort: { requests: 10, windowMs: 60_000, usdBudget: 1 },
  },
  unknownTenant: 'deny',
};

describe('BudgetStore (durable tenant budgets)', () => {
  it('enforces the request cap with in-flight reservations across a restart', () => {
    const dbPath = tempDbPath();
    const clock = { now: T0 };
    let store = openStore(dbPath, POLICY, clock);
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const decision = store.reserve('alpha', { estimatedUsd: 0.01 });
      expect(decision.allowed).toBe(true);
      if (decision.allowed) ids.push(decision.reservationId);
    }
    expect(new Set(ids).size).toBe(3);
    const denied = store.reserve('alpha', { estimatedUsd: 0.01 });
    expect(denied).toMatchObject({ allowed: false, reason: 'rate_limited', retryAfterSec: 60 });
    store.close();
    store = openStore(dbPath, POLICY, clock);
    expect(store.reserve('alpha', { estimatedUsd: 0.01 })).toMatchObject({ allowed: false, reason: 'rate_limited' });
    for (const id of ids) expect(store.settle(id, { promptTokens: 10, completionTokens: 5, costUsd: 0.01 })).toBe(true);
    expect(store.reserve('alpha', { estimatedUsd: 0.01 })).toMatchObject({ allowed: false, reason: 'rate_limited' });
    expect(store.usage('alpha')).toMatchObject({ requests: 3, promptTokens: 30, completionTokens: 15 });
    clock.now += 60_000;
    expect(store.reserve('alpha', { estimatedUsd: 0.01 }).allowed).toBe(true);
  });
  it('counts in-flight estimates toward token and USD budgets and fails closed on unknown cost', () => {
    const store = openStore(tempDbPath(), POLICY, { now: T0 });
    const first = store.reserve('beta', { estimatedUsd: 0.3, estimatedTokens: 40 });
    expect(first.allowed).toBe(true);
    expect(store.reserve('beta', { estimatedUsd: 0.3, estimatedTokens: 40 })).toMatchObject({
      allowed: false,
      reason: 'cost_budget_exceeded',
    });
    if (!first.allowed) throw new Error('unreachable');
    expect(store.settle(first.reservationId, { promptTokens: 10, completionTokens: 5, costUsd: 0.2 })).toBe(true);
    expect(store.settle(first.reservationId, { promptTokens: 1, completionTokens: 1, costUsd: 1 })).toBe(false);
    expect(store.settle('missing-reservation', null)).toBe(false);
    expect(store.reserve('beta', { estimatedTokens: 60, estimatedUsd: 0.05 }).allowed).toBe(true);
    expect(store.reserve('beta', { estimatedTokens: 50, estimatedUsd: 0.05 })).toMatchObject({ allowed: false, reason: 'token_budget_exceeded' });
    store.record('beta', { promptTokens: 1, completionTokens: 1, costUsd: UNKNOWN_COST });
    expect(store.usage('beta')?.costUnknown).toBe(true);
    expect(store.reserve('beta', { estimatedUsd: 0.01 })).toMatchObject({ allowed: false, reason: 'cost_budget_exceeded' });
  });
  it('charges the reserved estimate on abort and on TTL expiry, never zero', () => {
    const dbPath = tempDbPath();
    const clock = { now: T0 };
    const store = openStore(dbPath, POLICY, clock, 10_000);
    const aborted = store.reserve('abort', { estimatedUsd: 0.25, estimatedTokens: 120 });
    if (!aborted.allowed) throw new Error('unreachable');
    expect(store.settle(aborted.reservationId, null)).toBe(true);
    expect(store.usage('abort')).toMatchObject({ requests: 1, promptTokens: 120, costUsd: 0.25, costUnknown: false });
    const orphan = store.reserve('abort', { estimatedUsd: 0.1, estimatedTokens: 50 });
    if (!orphan.allowed) throw new Error('unreachable');
    clock.now += 10_001;
    expect(store.expireOrphans()).toBe(1);
    expect(store.settle(orphan.reservationId, null)).toBe(false);
    expect(store.usage('abort')).toMatchObject({ requests: 2, promptTokens: 170, costUsd: 0.35 });
    store.close();
    const reopened = openStore(dbPath, POLICY, clock, 10_000);
    expect(reopened.usage('abort')).toMatchObject({ requests: 2, costUsd: 0.35 });
    const knownEst = reopened.reserve('abort', { estimatedUsd: 0.05 });
    if (!knownEst.allowed) throw new Error('unreachable');
    expect(reopened.settle(knownEst.reservationId, { promptTokens: UNKNOWN_COST, completionTokens: 0, costUsd: UNKNOWN_COST })).toBe(true);
    expect(reopened.usage('abort')?.costUnknown).toBe(true);
    expect(reopened.reserve('abort', { estimatedUsd: 0.01 })).toMatchObject({ allowed: false, reason: 'cost_budget_exceeded' });
  });
  it('two connections on the same file cannot overshoot the cap', () => {
    const dbPath = tempDbPath();
    const clock = { now: T0 };
    const policy: BudgetPolicy = { tenants: { solo: { requests: 1, windowMs: 60_000 } }, unknownTenant: 'deny' };
    const a = openStore(dbPath, policy, clock);
    const b = openStore(dbPath, policy, clock);
    const reserved = a.reserve('solo');
    expect(reserved.allowed).toBe(true);
    expect(b.reserve('solo')).toMatchObject({ allowed: false, reason: 'rate_limited' });
  });
  it('denies unknown tenants and refuses :memory: or unwritable paths', () => {
    const store = openStore(tempDbPath(), POLICY, { now: T0 });
    expect(store.reserve('nobody')).toMatchObject({ allowed: false, reason: 'unknown_tenant' });
    expect(store.usage('nobody')).toBeUndefined();
    expect(() => BudgetStore.open({ path: ':memory:', policy: POLICY })).toThrow(BudgetStoreError);
    const memory = BudgetStore.open({ path: ':memory:', policy: POLICY, testOnlyMemory: true });
    expect(memory.reserve('alpha', { estimatedUsd: 0.01 }).allowed).toBe(true);
    memory.close();
    const blocker = tempDbPath('not-a-dir');
    fs.writeFileSync(blocker, 'x');
    expect(() => BudgetStore.open({ path: path.join(blocker, 'db.sqlite'), policy: POLICY })).toThrow(BudgetStoreError);
    expect(() => BudgetStore.open({ path: '   ', policy: POLICY })).toThrow(BudgetStoreError);
  });
  it('fails closed on unknown/missing estimatedUsd, indexes (status, expires_at), denies on SQLITE_BUSY, and aligns in-memory costUnknown', () => {
    const dbPath = tempDbPath();
    const clock = { now: T0 };
    const store = BudgetStore.open({ path: dbPath, policy: POLICY, now: () => clock.now, busyTimeoutMs: 50 });
    stores.push(store);

    // Note (2): missing or unknown estimatedUsd fails closed when usdBudget is configured
    expect(store.reserve('beta')).toMatchObject({ allowed: false, reason: 'cost_budget_exceeded' });
    expect(store.reserve('beta', { estimatedUsd: UNKNOWN_COST })).toMatchObject({ allowed: false, reason: 'cost_budget_exceeded' });
    expect(store.reserve('beta', { estimatedUsd: 0 }).allowed).toBe(true);

    // Note (1): in-memory TenantBudgetManager denies USD consistently after costUnknown
    const mem = new TenantBudgetManager(POLICY, { now: () => clock.now });
    expect(mem.admit('beta').allowed).toBe(true);
    mem.record('beta', { promptTokens: 1, completionTokens: 1, costUsd: UNKNOWN_COST });
    expect(mem.admit('beta')).toMatchObject({ allowed: false, reason: 'cost_budget_exceeded' });

    // Note (4): verify (status, expires_at) index exists and is used by expiry query plan
    const sqlite = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: new (p: string) => { prepare: (s: string) => { all: (...a: unknown[]) => unknown[] }; exec: (s: string) => void; close: () => void } };
    const raw = new sqlite.DatabaseSync(dbPath);
    try {
      const indexes = raw.prepare("PRAGMA index_list('budget_reservations')").all() as Array<{ name: string }>;
      expect(indexes.some((idx) => idx.name === 'budget_reservations_expiry')).toBe(true);
      const plan = raw
        .prepare("EXPLAIN QUERY PLAN SELECT * FROM budget_reservations WHERE status = 'in_flight' AND expires_at <= ?")
        .all(T0 + 1000) as Array<{ detail: string }>;
      expect(plan.map((r) => r.detail).join(' ')).toContain('budget_reservations_expiry');

      // Note (3): BEGIN IMMEDIATE busy timeout fails closed as budget_store_busy
      raw.exec('BEGIN EXCLUSIVE');
      try {
        expect(store.reserve('alpha', { estimatedUsd: 0.01 })).toEqual({
          allowed: false,
          tenant: 'alpha',
          reason: 'budget_store_busy',
          retryAfterSec: 1,
        });
      } finally {
        raw.exec('ROLLBACK');
      }
    } finally {
      raw.close();
    }
  });
});

describe('keyAuth (multi-key gateway auth)', () => {
  const hashA = hashGatewayToken('token-alpha');
  const hashB = hashGatewayToken('token-beta');
  const keys = [
    { key_id: 'k-alpha', sha256_token_hash: hashA, tenant_id: 'tenant-a', limits: { requests: 5, windowMs: 60_000 } },
    { key_id: 'k-beta', sha256_token_hash: hashB, tenant_id: 'tenant-b' },
  ];

  it('hashes tokens and rejects malformed key lists', () => {
    expect(hashA).toMatch(/^[0-9a-f]{64}$/);
    expect(parseGatewayKeys(keys)?.map((key) => key.key_id)).toEqual(['k-alpha', 'k-beta']);
    expect(parseGatewayKeys({ keys })?.length).toBe(2);
    for (const bad of [
      [],
      [{ ...keys[0], sha256_token_hash: 'abc' }],
      [keys[0], { ...keys[1], key_id: 'k-alpha' }],
      [{ ...keys[0], tenant_id: '' }],
      [{ ...keys[0], limits: { requests: -1, windowMs: 1000 } }],
    ]) {
      expect(parseGatewayKeys(bad)).toBeUndefined();
    }
    expect(() => new GatewayKeyAuthenticator({ keys: [{ ...keys[0], sha256_token_hash: 'zz' }] })).toThrow(KeyAuthConfigError);
  });
  it('binds each token to its key tenant and rejects unknown or missing tokens', () => {
    const auth = new GatewayKeyAuthenticator({ keys });
    expect(auth.authenticate({ authorization: 'Bearer token-alpha' })).toEqual({
      ok: true, keyId: 'k-alpha', tenantId: 'tenant-a',
      limits: { requests: 5, windowMs: 60_000 }, legacy: false,
    });
    expect(auth.authenticate({ 'x-api-key': 'token-beta' })).toMatchObject({ ok: true, keyId: 'k-beta', tenantId: 'tenant-b' });
    expect(auth.authenticate({ authorization: 'Bearer wrong' })).toEqual({ ok: false, reason: 'unknown_key' });
    expect(auth.authenticate({})).toEqual({ ok: false, reason: 'missing_token' });
    expect(new GatewayKeyAuthenticator({ keys: [] }).authenticate({ authorization: 'Bearer x' }))
      .toEqual({ ok: false, reason: 'no_keys_configured' });
  });
  it('accepts the legacy token on loopback only and warns once', () => {
    const warnings: string[] = [];
    const auth = new GatewayKeyAuthenticator({ keys: [], legacyToken: 'legacy-token', warn: (m) => warnings.push(m) });
    expect(auth.authenticate({ authorization: 'Bearer legacy-token' }, { remoteAddress: '10.0.0.5' }))
      .toEqual({ ok: false, reason: 'legacy_not_loopback' });
    expect(warnings).toHaveLength(0);
    expect(auth.authenticate({ authorization: 'Bearer legacy-token' }, { remoteAddress: '127.0.0.1' }))
      .toMatchObject({ ok: true, keyId: 'legacy', tenantId: 'default', legacy: true });
    expect(auth.authenticate({ authorization: 'Bearer legacy-token' }, { remoteAddress: '::ffff:127.0.0.1' }))
      .toMatchObject({ ok: true, legacy: true });
    expect(warnings).toHaveLength(1);
  });
  it('builds from env and refuses malformed configuration', () => {
    expect(gatewayKeyAuthFromEnv({})).toBeUndefined();
    const fromEnv = gatewayKeyAuthFromEnv({ DIRGHA_GATEWAY_KEYS: JSON.stringify(keys), DIRGHA_GATEWAY_TOKEN: 'legacy' });
    expect(fromEnv?.authenticate({ authorization: 'Bearer token-beta' })).toMatchObject({ ok: true, tenantId: 'tenant-b' });
    expect(() => gatewayKeyAuthFromEnv({ DIRGHA_GATEWAY_KEYS: '{not json' })).toThrow(KeyAuthConfigError);
    expect(() => gatewayKeyAuthFromEnv({ DIRGHA_GATEWAY_KEYS: JSON.stringify([{ key_id: 'x' }]) })).toThrow(KeyAuthConfigError);
  });
});
