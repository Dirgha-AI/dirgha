/**
 * Sandbox capability matrix (DI6). Exposes declared per-tier capabilities plus
 * honest runtime availability/reason for each adapter so callers and operators
 * can see what a tier really enforces on this host. Unknown tiers/adapters fail
 * closed by throwing.
 */

import {
  SANDBOX_TIERS,
  adapterCapabilities,
  adapterTier,
  type SandboxAdapter,
  type SandboxDescriptor,
  type SandboxTier,
} from './iface.js';
import { BwrapSandbox } from './bwrap.js';
import { ContainerSandbox } from './container.js';
import { LandlockSandbox } from './landlock.js';
import { NoopSandbox } from './noop.js';
import { SeatbeltSandbox } from './seatbelt.js';
import { WindowsSandbox } from './windows.js';

/**
 * Describe one adapter: honest availability, reason, and capabilities. An
 * adapter whose platform/tier is unknown throws (callers must treat that as
 * fail-closed, not fall back to unsandboxed execution).
 */
export async function describeSandboxAdapter(
  adapter: SandboxAdapter,
): Promise<SandboxDescriptor> {
  const tier = adapterTier(adapter);
  if (typeof adapter.describe === 'function') {
    const described = await adapter.describe();
    if (described.tier !== tier) {
      throw new Error(
        `Sandbox adapter tier mismatch: adapter reports ${tier} but describe() returned ${String(described.tier)}`,
      );
    }
    return {
      ...described,
      capabilities: { ...described.capabilities },
    };
  }
  let available = false;
  let reason = 'adapter does not implement describe()';
  try {
    available = (await adapter.available()) === true;
    reason = available
      ? 'adapter reports available (no reason supplied)'
      : 'adapter reports unavailable (no reason supplied)';
  } catch (err) {
    available = false;
    reason = `availability probe threw: ${err instanceof Error ? err.message : String(err)}`;
  }
  return {
    tier,
    available,
    reason,
    capabilities: adapterCapabilities(adapter),
  };
}

export function sandboxAdapterForTier(tier: SandboxTier): SandboxAdapter {
  switch (tier) {
    case 'off':
      return new NoopSandbox();
    case 'bwrap':
      return new BwrapSandbox();
    case 'seatbelt':
      return new SeatbeltSandbox();
    case 'landlock-stub':
      return new LandlockSandbox();
    case 'windows-unavailable':
      return new WindowsSandbox();
    case 'container':
      return new ContainerSandbox();
    default:
      throw new Error(`Unknown sandbox tier: ${String(tier)}`);
  }
}

/** Runtime capability matrix for every tier on this host. */
export async function getSandboxCapabilityMatrix(): Promise<
  Record<SandboxTier, SandboxDescriptor>
> {
  const entries = await Promise.all(
    SANDBOX_TIERS.map(async (tier) => {
      const descriptor = await describeSandboxAdapter(sandboxAdapterForTier(tier));
      return [tier, descriptor] as const;
    }),
  );
  return Object.fromEntries(entries) as Record<SandboxTier, SandboxDescriptor>;
}
