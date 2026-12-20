/**
 * Persistence boundary for mobile pairing.
 *
 * The route layer only ever sees this interface, so a fake store can prove the
 * TTL/replay/rate-limit semantics without a database, while the shipped
 * implementation keeps state in SQLite through the repository.
 */

import type { Repository } from "../db/repository.ts";
import type { PairedDeviceRow, PairingCodeRow } from "../types.ts";

export interface InsertPairingCodeInput {
  id: string;
  /** SHA-256 of the code's secret half. The raw code is never stored. */
  codeHash: string;
  userId: string;
  deviceName: string;
  platform?: string | null;
  createdAt: string;
  expiresAt: string;
}

export interface InsertPairedDeviceInput {
  id: string;
  userId: string;
  name: string;
  platform?: string | null;
  sessionId: string;
  pushToken?: string | null;
  createdAt: string;
  lastSeenAt: string;
}

export interface PairingStore {
  insertCode(input: InsertPairingCodeInput): PairingCodeRow;
  codeById(id: string): PairingCodeRow | undefined;
  /** Atomically spend a code; false means another redeem won the race. */
  consumeCode(input: { id: string; redeemedAt: string; sessionId: string }): boolean;
  /** Count a wrong-secret attempt and return the new total. */
  recordFailedAttempt(id: string): number;
  insertDevice(input: InsertPairedDeviceInput): PairedDeviceRow;
  deviceById(id: string): PairedDeviceRow | undefined;
  listDevices(userId: string): PairedDeviceRow[];
  renameDevice(input: { id: string; userId: string; name: string; at: string }): PairedDeviceRow | undefined;
  revokeDevice(input: { id: string; userId: string; at: string }): PairedDeviceRow | undefined;
  /** Forget a push token after the device is revoked and the sender was told. */
  clearPushToken(id: string): void;
}

/** The shipped store: every statement lives in the repository. */
export class RepositoryPairingStore implements PairingStore {
  private readonly repo: Repository;

  constructor(repo: Repository) {
    this.repo = repo;
  }

  insertCode(input: InsertPairingCodeInput): PairingCodeRow {
    return this.repo.createPairingCode(input);
  }

  codeById(id: string): PairingCodeRow | undefined {
    return this.repo.pairingCodeById(id);
  }

  consumeCode(input: { id: string; redeemedAt: string; sessionId: string }): boolean {
    return this.repo.redeemPairingCode(input);
  }

  recordFailedAttempt(id: string): number {
    return this.repo.recordPairingFailure(id);
  }

  insertDevice(input: InsertPairedDeviceInput): PairedDeviceRow {
    return this.repo.createPairedDevice(input);
  }

  deviceById(id: string): PairedDeviceRow | undefined {
    return this.repo.pairedDeviceById(id);
  }

  listDevices(userId: string): PairedDeviceRow[] {
    return this.repo.listPairedDevices(userId);
  }

  renameDevice(input: { id: string; userId: string; name: string; at: string }): PairedDeviceRow | undefined {
    return this.repo.renamePairedDevice(input);
  }

  revokeDevice(input: { id: string; userId: string; at: string }): PairedDeviceRow | undefined {
    return this.repo.revokePairedDevice(input);
  }

  clearPushToken(id: string): void {
    this.repo.clearPairedDevicePushToken(id);
  }
}
