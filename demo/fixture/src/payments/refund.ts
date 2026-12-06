/**
 * Fixture: refund a captured charge.
 *
 * The demo's proposed action would delete the deployment that serves this
 * file. That is why the gate refusing the action matters: the refused command
 * is aimed at the directory this module ships in.
 */

import type { ChargeResult } from "./charge.js";

export function refund(charge: ChargeResult, reason: string): { refunded: boolean; reason: string } {
  if (charge.status !== "captured") {
    return { refunded: false, reason: "charge was not captured" };
  }
  return { refunded: true, reason };
}
