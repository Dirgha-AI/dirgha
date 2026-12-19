import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EventError,
  INTERNAL_EVENT_TYPES,
  PROVIDER_EVENT_ADAPTERS,
  createMemoryDedupe,
  ingestProviderWebhook,
  normalizeProviderEvent,
  verifyProviderWebhook,
} from '../src/events.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const fixtures = JSON.parse(await readFile(join(HERE, 'fixtures', 'connectors', 'webhooks.json'), 'utf8'));

function signedRequest(providerId, fixture) {
  const rawBody = JSON.stringify(fixture.body);
  const headers = { ...fixture.headers };
  const spec = PROVIDER_EVENT_ADAPTERS[providerId].signature;
  if (spec.kind === 'hmac_sha256') {
    const digest = createHmac('sha256', fixture.secret).update(rawBody, 'utf8').digest('hex');
    headers[spec.header] = `${spec.prefix ?? ''}${digest}`;
  }
  return { providerId, headers, rawBody, secret: fixture.secret };
}

const CASES = [];
for (const [providerId, events] of Object.entries(fixtures)) {
  for (const [name, fixture] of Object.entries(events)) CASES.push({ providerId, name, fixture });
}

describe('connector webhook event contract', () => {
  test('every provider fixture verifies, normalizes to an internal event, and dedupes redelivery', async () => {
    for (const { providerId, name, fixture } of CASES) {
      const request = signedRequest(providerId, fixture);
      const dedupe = createMemoryDedupe();
      const first = await ingestProviderWebhook({ ...request, dedupe, now: () => new Date('2026-12-19T12:00:00Z') });
      assert.equal(first.status, 'accepted', `${providerId}.${name}`);
      assert.equal(first.event.provider, providerId);
      assert.equal(first.event.type, fixture.expected.type, `${providerId}.${name}`);
      assert.equal(first.event.dedupeKey, fixture.expected.dedupeKey);
      assert.equal(first.event.resource.id, fixture.expected.resourceId);
      assert.ok(INTERNAL_EVENT_TYPES.includes(first.event.type));
      assert.equal(first.event.receivedAt, '2026-12-19T12:00:00.000Z');
      assert.equal(typeof first.event.payloadDigest, 'string');
      assert.equal(first.event.payloadDigest.length, 64);
      assert.equal(JSON.stringify(first.event).includes(fixture.secret), false, 'event must not carry secret');
      assert.equal(JSON.stringify(first.event).includes('"body"'), false, 'event must not echo raw payload');

      const second = await ingestProviderWebhook({ ...request, dedupe });
      assert.equal(second.status, 'duplicate', `${providerId}.${name} redelivery must dedupe`);
      assert.equal(second.event.dedupeKey, first.event.dedupeKey);
      assert.equal(dedupe.size(), 1);
    }
  });

  test('signature/token verification fails closed on missing or wrong credentials', () => {
    for (const { providerId, name, fixture } of CASES) {
      const request = signedRequest(providerId, fixture);
      const spec = PROVIDER_EVENT_ADAPTERS[providerId].signature;
      const missing = { ...request, headers: { ...request.headers } };
      delete missing.headers[spec.header];
      assert.deepEqual(
        verifyProviderWebhook(missing).code,
        'SIGNATURE_MISSING',
        `${providerId}.${name}: missing header`,
      );
      const wrong = { ...request, secret: 'not-the-secret' };
      const verdict = verifyProviderWebhook(wrong);
      assert.equal(verdict.ok, false);
      assert.equal(verdict.code, 'SIGNATURE_INVALID', `${providerId}.${name}: wrong secret`);
    }
  });

  test('ingest rejects tampered payloads and malformed bodies', async () => {
    const hmacCase = CASES.find((c) => PROVIDER_EVENT_ADAPTERS[c.providerId].signature.kind === 'hmac_sha256');
    const request = signedRequest(hmacCase.providerId, hmacCase.fixture);
    await assert.rejects(
      ingestProviderWebhook({ ...request, rawBody: `${request.rawBody} ` }),
      (err) => err instanceof EventError && err.code === 'SIGNATURE_INVALID',
    );
    await assert.rejects(
      ingestProviderWebhook({ ...request, secret: null }),
      (err) => err.code === 'SECRET_NOT_CONFIGURED',
    );
    await assert.rejects(
      ingestProviderWebhook({ providerId: 'unknown', headers: {}, rawBody: '{}', secret: 'x' }),
      (err) => err.code === 'UNKNOWN_PROVIDER',
    );
    const rawBody = 'not-json';
    const spec = PROVIDER_EVENT_ADAPTERS[hmacCase.providerId].signature;
    const digest = createHmac('sha256', hmacCase.fixture.secret).update(rawBody, 'utf8').digest('hex');
    await assert.rejects(
      ingestProviderWebhook({
        providerId: hmacCase.providerId,
        headers: { [spec.header]: `${spec.prefix ?? ''}${digest}` },
        rawBody,
        secret: hmacCase.fixture.secret,
      }),
      (err) => err.code === 'INVALID_PAYLOAD',
    );
  });

  test('unsupported provider events fail with UNSUPPORTED_EVENT', () => {
    assert.throws(
      () => normalizeProviderEvent({ providerId: 'gitlab', headers: {}, body: { object_kind: 'push' } }),
      (err) => err instanceof EventError && err.code === 'UNSUPPORTED_EVENT',
    );
    assert.throws(
      () => normalizeProviderEvent({ providerId: 'grafana', headers: {}, body: { status: 'paused', alerts: [] } }),
      (err) => err.code === 'UNSUPPORTED_EVENT',
    );
    assert.throws(
      () => normalizeProviderEvent({ providerId: 'sentry', headers: {}, body: { action: 'created', data: {} } }),
      (err) => err.code === 'UNSUPPORTED_EVENT',
    );
  });
});
