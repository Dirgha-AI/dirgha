/**
 * Windows adapter.
 *
 * v1 applies NO OS containment. Full JobObject + integrity-level restriction needs
 * a native helper that has not shipped, so both halves of the contract say so
 * rather than implying otherwise:
 *
 *   available() returns false, so shell.ts's strict gate refuses with its "no real
 *     OS sandbox is available" message and auto-detection falls through - instead
 *     of a gate passing and the command running uncontained under a
 *     `[sandbox: windows/strict]` banner.
 *
 *   exec() REFUSES. It used to call runDirect and set three environment labels -
 *     DIRGHA_NETWORK_DISABLED, DIRGHA_SANDBOX_ACTIVE and DIRGHA_RESTRICTED_CWD -
 *     that a repo-wide grep shows NOTHING reads. A label nothing honours is a
 *     claim, not a control: it said "network disabled" and "sandbox active" while
 *     the child had full network and no isolation. It now refuses the way
 *     LandlockSandbox does, and a caller for whom no isolation is genuinely
 *     acceptable says so by choosing NoopSandbox.
 *
 * The platform label stays 'windows' so telemetry can still report what was
 * detected. A real JobObject helper would let available() return true and exec()
 * do something.
 */

import type { SandboxAdapter, SandboxCapabilities, SandboxDescriptor, SandboxExecOptions, SandboxResult } from './iface.js';
import { egressReportForTier } from './egress.js';

const WINDOWS_UNAVAILABLE_CAPABILITIES: SandboxCapabilities = {
  fsIsolation: false,
  networkDeny: false,
  pidsCap: false,
  memoryCap: false,
  seccomp: false,
  snapshot: false,
};

export class WindowsSandbox implements SandboxAdapter {
  readonly platform = 'windows' as const;
  readonly tier = 'windows-unavailable' as const;

  capabilities(): SandboxCapabilities {
    return { ...WINDOWS_UNAVAILABLE_CAPABILITIES };
  }

  async describe(): Promise<SandboxDescriptor> {
    return {
      tier: 'windows-unavailable',
      available: false,
      reason:
        'Windows containment unavailable: no JobObject or integrity-level helper has shipped',
      capabilities: this.capabilities(),
      egress: egressReportForTier('windows-unavailable'),
    };
  }

  async available(): Promise<boolean> {
    // See the module comment: there is no containment to claim yet.
    return false;
  }

  async exec(_opts: SandboxExecOptions): Promise<SandboxResult> {
    void _opts;
    throw new Error(
      'WindowsSandbox cannot contain this command: no JobObject or integrity-level helper has shipped, and setting an environment label is not containment. Refusing to run it uncontained. Use NoopSandbox if running with no isolation is genuinely acceptable.',
    );
  }
}
