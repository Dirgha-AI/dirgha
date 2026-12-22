/**
 * Linux Landlock adapter.
 *
 * Landlock is a kernel-level LSM (Linux 5.13+) that lets an unprivileged
 * process restrict its own filesystem view. Native use requires a small
 * C helper to call landlock_create_ruleset / landlock_add_rule /
 * landlock_restrict_self before exec. The v1 implementation here is a
 * safe fallback that delegates to bwrap when that adapter is available;
 * the native Landlock path ships as a prebuilt helper binary in a later
 * sprint.
 */

import type { SandboxAdapter, SandboxCapabilities, SandboxDescriptor, SandboxExecOptions, SandboxResult } from './iface.js';
import { BwrapSandbox } from './bwrap.js';
import { egressReportForTier } from './egress.js';

const LANDLOCK_STUB_CAPABILITIES: SandboxCapabilities = {
  fsIsolation: false,
  networkDeny: false,
  pidsCap: false,
  memoryCap: false,
  seccomp: false,
  snapshot: false,
};

export class LandlockSandbox implements SandboxAdapter {
  readonly platform = 'linux' as const;
  readonly tier = 'landlock-stub' as const;

  capabilities(): SandboxCapabilities {
    return { ...LANDLOCK_STUB_CAPABILITIES };
  }

  async describe(): Promise<SandboxDescriptor> {
    return {
      tier: 'landlock-stub',
      available: false,
      reason:
        'native Landlock helper not shipped; stub only delegates exec to bwrap and refuses when bwrap is absent',
      capabilities: this.capabilities(),
      egress: egressReportForTier('landlock-stub'),
    };
  }

  async available(): Promise<boolean> {
    return false;
  }

  async exec(opts: SandboxExecOptions): Promise<SandboxResult> {
    const bwrap = new BwrapSandbox();
    if (await bwrap.available()) return bwrap.exec(opts);
    // This used to hand the command to NoopSandbox, which runs it as the current
    // user with no isolation and merely relabels the result 'noop'. `shell.ts`
    // survives that because it re-checks available(), but any embedder calling
    // exec() directly got an unsandboxed command it had asked to contain.
    // Refuse instead: a sandbox that silently becomes a no-op is worse than one
    // that fails, because the caller cannot tell.
    throw new Error(
      'LandlockSandbox cannot contain this command: no native Landlock helper and no bubblewrap on this host. Refusing to run it uncontained.',
    );
  }
}
