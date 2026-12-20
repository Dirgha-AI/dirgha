/**
 * Trusted-device management: the list, rename and revoke calls on top of a
 * session. The session provider is a function so the manager always reads the
 * latest vault value instead of a stale copy.
 */

import type {
  DeviceListOutcome,
  DeviceOutcome,
  PairingClient,
  PairingSession,
  PairedDevice,
} from "./client.ts";

export class DeviceManager {
  private readonly client: PairingClient;
  private readonly session: () => PairingSession | null;

  constructor(client: PairingClient, session: () => PairingSession | null) {
    this.client = client;
    this.session = session;
  }

  private current(): PairingSession | null {
    return this.session();
  }

  async list(): Promise<DeviceListOutcome> {
    const session = this.current();
    if (!session) return { ok: false, reason: "unauthorized" };
    return this.client.listDevices(session);
  }

  async rename(deviceId: string, name: string): Promise<DeviceOutcome> {
    const session = this.current();
    if (!session) return { ok: false, reason: "unauthorized" };
    return this.client.renameDevice(session, deviceId, name);
  }

  async revoke(deviceId: string): Promise<DeviceOutcome> {
    const session = this.current();
    if (!session) return { ok: false, reason: "unauthorized" };
    return this.client.revokeDevice(session, deviceId);
  }

  /** The device this session belongs to, if the server marked one. */
  static currentDevice(devices: PairedDevice[]): PairedDevice | undefined {
    return devices.find((device) => device.current);
  }
}
