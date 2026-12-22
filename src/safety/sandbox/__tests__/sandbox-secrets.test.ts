import { describe, expect, it } from 'vitest';
import {
  SecretBroker,
  SecretBrokerError,
  buildSandboxEnv,
} from '../secrets.js';

const SENTINEL = 'TEST_SENTINEL_SECRET_VALUE_do-not-log';
const SESSION = 'sess-test-1';
const INV = 'call-1';

function brokerWithSecret(now?: () => number): SecretBroker {
  const broker = new SecretBroker(now ? { now } : {});
  broker.register(SESSION, 'TEST_API_TOKEN', SENTINEL);
  return broker;
}

describe('SecretBroker', () => {
  it('injects a granted secret for the invocation', () => {
    const broker = brokerWithSecret();
    broker.grant(SESSION, INV, 'TEST_API_TOKEN');
    const env = buildSandboxEnv({
      baseEnv: { PATH: '/usr/bin' },
      broker,
      sessionId: SESSION,
      invocationId: INV,
    });
    expect(env).toEqual({ PATH: '/usr/bin', TEST_API_TOKEN: SENTINEL });
  });

  it('omits the secret when there is no grant', () => {
    const broker = brokerWithSecret();
    const env = buildSandboxEnv({
      baseEnv: { PATH: '/usr/bin' },
      broker,
      sessionId: SESSION,
      invocationId: 'other-call',
    });
    expect(env).toEqual({ PATH: '/usr/bin' });
    expect(Object.keys(env)).not.toContain('TEST_API_TOKEN');
  });

  it('omits expired grants and reports the reason', () => {
    let t = 1_000;
    const broker = brokerWithSecret(() => t);
    broker.grant(SESSION, INV, 'TEST_API_TOKEN', { ttlMs: 50 });
    expect(broker.resolveForInvocation(SESSION, INV)).toEqual({ TEST_API_TOKEN: SENTINEL });
    t += 51;
    expect(broker.resolveForInvocation(SESSION, INV)).toEqual({});
    const report = broker.resolveReport(SESSION, INV);
    expect(report.granted).toEqual([]);
    expect(report.omitted).toEqual([{ name: 'TEST_API_TOKEN', reason: 'expired' }]);
  });

  it('omits revoked grants', () => {
    const broker = brokerWithSecret();
    const id = broker.grant(SESSION, INV, 'TEST_API_TOKEN');
    expect(broker.revokeGrant(id)).toBe(true);
    expect(broker.resolveForInvocation(SESSION, INV)).toEqual({});
    expect(broker.resolveReport(SESSION, INV).omitted).toEqual([
      { name: 'TEST_API_TOKEN', reason: 'revoked' },
    ]);
  });

  it('fails closed on a grant for an unregistered secret', () => {
    const broker = brokerWithSecret();
    expect(() => broker.grant(SESSION, INV, 'NOT_REGISTERED')).toThrow(SecretBrokerError);
    expect(broker.resolveForInvocation(SESSION, INV)).toEqual({});
  });

  it('isolates sessions and invocations', () => {
    const broker = brokerWithSecret();
    broker.grant(SESSION, INV, 'TEST_API_TOKEN');
    expect(broker.resolveForInvocation('sess-other', INV)).toEqual({});
    expect(broker.resolveForInvocation(SESSION, 'call-other')).toEqual({});
  });

  it('refuses to shadow a base env key', () => {
    const broker = brokerWithSecret();
    broker.grant(SESSION, INV, 'TEST_API_TOKEN');
    expect(() =>
      buildSandboxEnv({
        baseEnv: { TEST_API_TOKEN: 'something-else' },
        broker,
        sessionId: SESSION,
        invocationId: INV,
      }),
    ).toThrow(SecretBrokerError);
  });

  it('returns the base env unchanged with no broker', () => {
    const base = { PATH: '/usr/bin', HOME: '/tmp' };
    expect(buildSandboxEnv({ baseEnv: base })).toEqual(base);
    expect(buildSandboxEnv({ baseEnv: base, broker: null, sessionId: SESSION, invocationId: INV })).toEqual(base);
  });

  it('never puts the value in errors or audit output', () => {
    const broker = brokerWithSecret();
    broker.grant(SESSION, INV, 'TEST_API_TOKEN');
    let message = '';
    try {
      broker.grant(SESSION, INV, 'NOT_REGISTERED', { grantId: 'x' });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).not.toContain(SENTINEL);
    expect(message).toContain('NOT_REGISTERED');
    // The report's `env` is the value carrier by contract; the audit
    // fields (granted/omitted) and any error text must stay value-free.
    const report = broker.resolveReport(SESSION, INV);
    expect(JSON.stringify({ granted: report.granted, omitted: report.omitted })).not.toContain(SENTINEL);
    expect(String(broker)).not.toContain(SENTINEL);
    expect(broker.redact(`oops ${SENTINEL}`)).toBe('oops [redacted]');
  });

  it('clears a session', () => {
    const broker = brokerWithSecret();
    broker.grant(SESSION, INV, 'TEST_API_TOKEN');
    expect(broker.clearSession(SESSION)).toBe(1);
    expect(broker.resolveForInvocation(SESSION, INV)).toEqual({});
  });
});
