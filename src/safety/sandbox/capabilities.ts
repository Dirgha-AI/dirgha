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
  type SandboxCapabilities,
  type SandboxDescriptor,
  type SandboxTier,
} from './iface.js';
import { BwrapSandbox } from './bwrap.js';
import { ContainerSandbox } from './container.js';
import { LandlockSandbox } from './landlock.js';
import { NoopSandbox } from './noop.js';
import { SeatbeltSandbox } from './seatbelt.js';
import { WindowsSandbox } from './windows.js';
import {
  EGRESS_ENFORCEMENT_VALUES,
  SANDBOX_EGRESS_REASONS,
  assertEgressClaimHonest,
  egressEnforcementForTier,
  egressReportForTier,
  isEgressEnforcement,
  type EgressEnforcement,
  type EgressReport,
} from './egress.js';

/**
 * Describe one adapter: honest availability, reason, and capabilities. An
 * adapter whose platform/tier is unknown throws (callers must treat that as
 * fail-closed, not fall back to unsandboxed execution).
 */
export async function describeSandboxAdapter(
  adapter: SandboxAdapter,
): Promise<SandboxDescriptor> {
  const tier = adapterTier(adapter);
  let base: SandboxDescriptor;
  if (typeof adapter.describe === 'function') {
    const described = await adapter.describe();
    if (described.tier !== tier) {
      throw new Error(
        `Sandbox adapter tier mismatch: adapter reports ${tier} but describe() returned ${String(described.tier)}`,
      );
    }
    base = {
      tier,
      available: described.available,
      reason: described.reason,
      capabilities: { ...described.capabilities },
      egress: { ...(described.egress ?? egressReportForTier(tier)) },
    };
  } else {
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
    base = {
      tier,
      available,
      reason,
      capabilities: adapterCapabilities(adapter),
      egress: egressReportForTier(tier),
    };
  }

  // Honest egress reporting: a tier may claim "enforced" only with a probe
  // that actually proves it. Every other claim passes through unchanged.
  const claim: EgressEnforcement =
    typeof adapter.egressEnforcement === 'function'
      ? adapter.egressEnforcement()
      : base.egress.enforcement;
  if (!isEgressEnforcement(claim) || !EGRESS_ENFORCEMENT_VALUES.includes(claim)) {
    throw new Error(`Unknown egress enforcement claim from tier "${tier}": ${String(claim)}`);
  }
  let probeProved: boolean | undefined;
  if (claim === 'enforced') {
    if (typeof adapter.probeEgress !== 'function') {
      throw new Error(
        `Sandbox tier "${tier}" claims egress "enforced" but implements no probeEgress(); refusing the claim (fail closed).`,
      );
    }
    try {
      probeProved = (await adapter.probeEgress()) === true;
    } catch {
      probeProved = false;
    }
  }
  assertEgressClaimHonest(tier, claim, probeProved);
  const egress: EgressReport = {
    enforcement: claim,
    reason:
      claim === base.egress.enforcement
        ? base.egress.reason
        : SANDBOX_EGRESS_REASONS[tier],
  };
  return { ...base, egress };
}

/** Plain-JSON capability matrix for logs, CLI output and evidence bundles. */
export interface SandboxCapabilitySnapshot {
  schema: 'dirgha.sandbox.capabilities.v1';
  tiers: Record<
    SandboxTier,
    {
      tier: SandboxTier;
      available: boolean;
      reason: string;
      capabilities: SandboxCapabilities;
      egress: EgressReport;
    }
  >;
}

export async function serializeSandboxCapabilityMatrix(): Promise<SandboxCapabilitySnapshot> {
  const matrix = await getSandboxCapabilityMatrix();
  const tiers = {} as SandboxCapabilitySnapshot['tiers'];
  for (const tier of SANDBOX_TIERS) {
    const entry = matrix[tier];
    tiers[tier] = {
      tier: entry.tier,
      available: entry.available,
      reason: entry.reason,
      capabilities: { ...entry.capabilities },
      egress: {
        enforcement: entry.egress.enforcement,
        reason: entry.egress.reason,
      },
    };
  }
  return { schema: 'dirgha.sandbox.capabilities.v1', tiers };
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
