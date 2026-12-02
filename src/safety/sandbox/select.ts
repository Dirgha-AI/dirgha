/**
 * Sandbox selector. Picks the best available adapter for the current
 * platform. DIRGHA_SANDBOX env overrides the choice.
 */

import { platform as osPlatform } from 'node:os';
import type { SandboxAdapter } from './iface.js';
import { NoopSandbox } from './noop.js';
import { SeatbeltSandbox } from './seatbelt.js';
import { BwrapSandbox } from './bwrap.js';
import { LandlockSandbox } from './landlock.js';
import { WindowsSandbox } from './windows.js';

export const SANDBOX_NAMES = ['noop', 'seatbelt', 'landlock', 'bwrap', 'windows'] as const;

export async function selectSandbox(override?: string): Promise<SandboxAdapter> {
  const choice = (override ?? process.env.DIRGHA_SANDBOX ?? '').trim();
  if (choice) {
    switch (choice) {
      case 'noop': return new NoopSandbox();
      case 'seatbelt': return new SeatbeltSandbox();
      case 'landlock': return new LandlockSandbox();
      case 'bwrap': return new BwrapSandbox();
      case 'windows': return new WindowsSandbox();
      default:
        // An unrecognised name used to fall through to auto-detection and, on a
        // host where nothing is usable, quietly to noop - so an operator who
        // asked for containment got silence. A bad name is a configuration
        // error: refuse it rather than silently choosing something else.
        throw new Error(
          `Unknown sandbox "${choice}". Valid values: ${SANDBOX_NAMES.join(', ')} (or leave unset for auto-detection).`,
        );
    }
  }

  const current = osPlatform();
  if (current === 'darwin') {
    const seatbelt = new SeatbeltSandbox();
    if (await seatbelt.available()) return seatbelt;
  }
  if (current === 'linux') {
    const landlock = new LandlockSandbox();
    if (await landlock.available()) return landlock;
    const bwrap = new BwrapSandbox();
    if (await bwrap.available()) return bwrap;
  }
  if (current === 'win32') {
    return new WindowsSandbox();
  }
  return new NoopSandbox();
}
