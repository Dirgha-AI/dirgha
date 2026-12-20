import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TELEMETRY_ENDPOINT,
  createTelemetryClient,
  telemetryGateOpen,
} from '../telemetry.js';

const payload = { event: 'cli_command', properties: { command: 'doctor' } };

describe('telemetry gate', () => {
  it('is closed by default and when hard-disabled', () => {
    expect(telemetryGateOpen({ enabled: false })).toBe(false);
    expect(telemetryGateOpen({ enabled: true, hardDisabled: true })).toBe(false);
    expect(telemetryGateOpen({ enabled: true })).toBe(true);
  });

  it('never calls the injected sender while off', async () => {
    const sender = vi.fn(async () => undefined);
    const client = createTelemetryClient({ enabled: false }, sender);
    expect(client.enabled).toBe(false);
    await expect(client.emit(payload)).resolves.toBe(false);
    await expect(client.emit(payload)).resolves.toBe(false);
    expect(sender).not.toHaveBeenCalled();
  });

  it('never calls the sender when the environment kill switch is set', async () => {
    const sender = vi.fn(async () => undefined);
    const client = createTelemetryClient(
      { enabled: true, hardDisabled: true, sessionId: 'anon-1' },
      sender,
    );
    await expect(client.emit(payload)).resolves.toBe(false);
    expect(sender).not.toHaveBeenCalled();
  });

  it('calls the injected sender once when opted in', async () => {
    const sender = vi.fn(async () => undefined);
    const client = createTelemetryClient(
      { enabled: true, sessionId: 'anon-1' },
      sender,
    );
    await expect(client.emit(payload)).resolves.toBe(true);
    expect(sender).toHaveBeenCalledTimes(1);
    expect(sender).toHaveBeenCalledWith(payload, DEFAULT_TELEMETRY_ENDPOINT);
  });

  it('honours an endpoint override', async () => {
    const sender = vi.fn(async () => undefined);
    const client = createTelemetryClient(
      { enabled: true, endpoint: 'https://collector.example.test/events' },
      sender,
    );
    await client.emit(payload);
    expect(sender).toHaveBeenCalledWith(
      payload,
      'https://collector.example.test/events',
    );
  });

  it('contains sender failures', async () => {
    const sender = vi.fn(async () => {
      throw new Error('network down');
    });
    const client = createTelemetryClient({ enabled: true }, sender);
    await expect(client.emit(payload)).resolves.toBe(false);
  });
});
