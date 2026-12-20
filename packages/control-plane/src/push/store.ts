/**
 * Server-side device push-token registry.
 *
 * The store is an interface so a deployment can back it with its own durable
 * table or KMS-backed vault. The in-memory implementation here is the
 * process-local default: honest for a single-process dev/test deployment and
 * explicitly not durable across restarts. Raw tokens are stored server-side
 * only and are never returned by the HTTP API or written to logs.
 */

export type PushPlatform = "android" | "ios";

export interface PushDeviceRecord {
  id: string;
  workspaceId: string;
  userId: string;
  deviceId: string;
  platform: PushPlatform;
  token: string;
  appVersion: string | null;
  createdAt: string;
  updatedAt: string;
  lastSeenAt: string;
  revokedAt: string | null;
}

export interface RegisterPushDeviceInput {
  id: string;
  workspaceId: string;
  userId: string;
  deviceId: string;
  platform: PushPlatform;
  token: string;
  appVersion: string | null;
  now: string;
}

export interface RefreshPushTokenInput {
  workspaceId: string;
  userId: string;
  deviceId: string;
  token: string;
  now: string;
}

export interface PushTokenStore {
  /** Create or reactivate a device registration for this user + device. */
  register(input: RegisterPushDeviceInput): { device: PushDeviceRecord; created: boolean };
  /** Rotate the token of an existing active registration; undefined when unknown. */
  refresh(input: RefreshPushTokenInput): PushDeviceRecord | undefined;
  /** Revoke an active registration; false when nothing active matched. */
  revoke(workspaceId: string, userId: string, deviceId: string, now: string): boolean;
  listForUser(workspaceId: string, userId: string): PushDeviceRecord[];
  findActive(workspaceId: string, userId: string, deviceId: string): PushDeviceRecord | undefined;
  /** Active tokens for a workspace, for a future sender adapter. */
  listActiveForWorkspace(workspaceId: string): PushDeviceRecord[];
}

function keyOf(workspaceId: string, userId: string, deviceId: string): string {
  return `${workspaceId}\u0000${userId}\u0000${deviceId}`;
}

export class InMemoryPushTokenStore implements PushTokenStore {
  private readonly records = new Map<string, PushDeviceRecord>();

  register(input: RegisterPushDeviceInput): { device: PushDeviceRecord; created: boolean } {
    const key = keyOf(input.workspaceId, input.userId, input.deviceId);
    const existing = this.records.get(key);
    if (existing) {
      const reactivated = existing.revokedAt !== null;
      const device: PushDeviceRecord = {
        ...existing,
        platform: input.platform,
        token: input.token,
        appVersion: input.appVersion,
        updatedAt: input.now,
        lastSeenAt: input.now,
        revokedAt: null,
      };
      this.records.set(key, device);
      return { device, created: reactivated };
    }
    const device: PushDeviceRecord = {
      id: input.id,
      workspaceId: input.workspaceId,
      userId: input.userId,
      deviceId: input.deviceId,
      platform: input.platform,
      token: input.token,
      appVersion: input.appVersion,
      createdAt: input.now,
      updatedAt: input.now,
      lastSeenAt: input.now,
      revokedAt: null,
    };
    this.records.set(key, device);
    return { device, created: true };
  }

  refresh(input: RefreshPushTokenInput): PushDeviceRecord | undefined {
    const key = keyOf(input.workspaceId, input.userId, input.deviceId);
    const existing = this.records.get(key);
    if (!existing || existing.revokedAt !== null) return undefined;
    const device: PushDeviceRecord = {
      ...existing,
      token: input.token,
      updatedAt: input.now,
      lastSeenAt: input.now,
    };
    this.records.set(key, device);
    return device;
  }

  revoke(workspaceId: string, userId: string, deviceId: string, now: string): boolean {
    const key = keyOf(workspaceId, userId, deviceId);
    const existing = this.records.get(key);
    if (!existing || existing.revokedAt !== null) return false;
    this.records.set(key, { ...existing, revokedAt: now, updatedAt: now });
    return true;
  }

  listForUser(workspaceId: string, userId: string): PushDeviceRecord[] {
    return [...this.records.values()]
      .filter(
        (record) =>
          record.workspaceId === workspaceId && record.userId === userId && record.revokedAt === null,
      )
      .sort((a, b) => a.deviceId.localeCompare(b.deviceId));
  }

  findActive(workspaceId: string, userId: string, deviceId: string): PushDeviceRecord | undefined {
    const existing = this.records.get(keyOf(workspaceId, userId, deviceId));
    return existing && existing.revokedAt === null ? existing : undefined;
  }

  listActiveForWorkspace(workspaceId: string): PushDeviceRecord[] {
    return [...this.records.values()]
      .filter((record) => record.workspaceId === workspaceId && record.revokedAt === null)
      .sort((a, b) => a.deviceId.localeCompare(b.deviceId));
  }
}

export interface PublicPushDevice {
  id: string;
  workspaceId: string;
  deviceId: string;
  platform: PushPlatform;
  appVersion: string | null;
  createdAt: string;
  updatedAt: string;
  lastSeenAt: string;
}

/** Public projection: deliberately omits the token and the owning user id. */
export function toPublicPushDevice(record: PushDeviceRecord): PublicPushDevice {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    deviceId: record.deviceId,
    platform: record.platform,
    appVersion: record.appVersion,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    lastSeenAt: record.lastSeenAt,
  };
}
