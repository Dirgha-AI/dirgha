/**
 * Barcode-scanner boundary.
 *
 * The scanner is a port (a Capacitor barcode-scanner plugin implements it in
 * the shell). `scanPairingCode` owns the flow and emits instrumentation events
 * that describe what happened without ever carrying the scanned code.
 */

import type { PairingClient, RedeemOutcome } from "./client.ts";
import { parsePairingDeepLink, type PairingLink } from "./protocol.ts";

export interface BarcodeScanner {
  /** Resolves the scanned text, or null when the user cancelled. */
  scan(): Promise<string | null>;
}

export type PairingScanEvent =
  | { type: "scan_started" }
  | { type: "scan_cancelled" }
  | { type: "scan_rejected"; reason: "not_a_pairing_link" }
  | { type: "scan_completed"; codeLength: number };

export type ScanInstrumentation = (event: PairingScanEvent) => void;

/**
 * Scan once and parse. Returns null on cancel or a payload that is not a
 * pairing link; a `scan_rejected` event marks the difference from a cancel.
 */
export async function scanPairingCode(
  scanner: BarcodeScanner,
  instrument?: ScanInstrumentation,
): Promise<PairingLink | null> {
  instrument?.({ type: "scan_started" });
  const raw = await scanner.scan();
  if (raw === null) {
    instrument?.({ type: "scan_cancelled" });
    return null;
  }
  const parsed = parsePairingDeepLink(raw);
  if (!parsed) {
    instrument?.({ type: "scan_rejected", reason: "not_a_pairing_link" });
    return null;
  }
  instrument?.({ type: "scan_completed", codeLength: parsed.code.length });
  return parsed;
}

/** Scan, then redeem in one step. Null means the user cancelled or scanned something else. */
export async function scanAndRedeem(input: {
  scanner: BarcodeScanner;
  client: Pick<PairingClient, "redeem">;
  deviceName: string;
  platform?: string;
  pushToken?: string;
  instrument?: ScanInstrumentation;
}): Promise<RedeemOutcome | null> {
  const scanned = await scanPairingCode(input.scanner, input.instrument);
  if (!scanned) return null;
  return input.client.redeem({
    code: scanned.code,
    deviceName: input.deviceName,
    ...(input.platform ? { platform: input.platform } : {}),
    ...(input.pushToken ? { pushToken: input.pushToken } : {}),
  });
}
