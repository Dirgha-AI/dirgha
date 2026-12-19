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
import { MicroVmSandbox } from './microvm.js';
import { WindowsSandbox } from './windows.js';

export const SANDBOX_NAMES = [
  'noop',
  'seatbelt',
  'landlock',
  'bwrap',
  'microvm',
  'windows',
] as const;

export async function selectSandbox(override?: string): Promise<SandboxAdapter> {
  const choice = (override ?? process.env.DIRGHA_SANDBOX ?? '').trim();
  if (choice) {
    switch (choice) {
      case 'noop': return new NoopSandbox();
      case 'seatbelt': return new SeatbeltSandbox();
      case 'landlock': {
        // The override used to return this adapter WITHOUT an availability
        // check, and the adapter then delegated to bwrap - so an operator who
        // asked for Landlock on a host with neither a native Landlock helper
        // nor bubblewrap got a sandbox that quietly became a no-op. Verify
        // availability and fail closed instead. (bwrap and seatbelt are not
        // checked here: with the binary missing they fail at spawn with ENOENT
        // and never run the command, so they are already fail-closed; Landlock's
        // v1 delegation was the one that could degrade silently.)
        const landlock = new LandlockSandbox();
        if (!(await landlock.available())) {
          throw new Error(
            'LandlockSandbox is not available on this host (no native Landlock helper). ' +
              'Install bubblewrap and set DIRGHA_SANDBOX=bwrap, or leave DIRGHA_SANDBOX unset for auto-detection.',
          );
        }
        return landlock;
      }
      case 'bwrap': return new BwrapSandbox();
      case 'microvm': {
        // Explicit microVM request is strict: verify KVM + provider binary up
        // front and fail with a named unavailable error. Never fall back to
        // the process-level bwrap tier behind the caller's back.
        const microvm = new MicroVmSandbox();
        const desc = await microvm.describe();
        if (!desc.available) {
          throw new Error(
            `MicroVmSandbox is not available on this host: ${desc.reason}. ` +
              'Refusing to fall back to a process-level sandbox such as bwrap. ' +
              'Install a microVM provider and enable KVM, or explicitly choose another tier.',
          );
        }
        return microvm;
      }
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
    // Prefer VM-grade isolation when a microVM host is actually usable;
    // auto-detection may fall through to process-level tiers when it is not.
    const microvm = new MicroVmSandbox();
    if (await microvm.available()) return microvm;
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
