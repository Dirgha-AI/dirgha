/**
 * Windows adapter.
 *
 * v1 applies no OS containment: full JobObject + integrity-level restriction
 * needs a native helper that has not shipped. `exec` runs the command directly
 * and only sets three environment labels, none of which anything reads.
 *
 * `available()` therefore returns false. It used to return true on win32, which
 * made `shell.ts`'s strict gate (`platform !== "noop" && available()`) pass, so
 * `/sandbox strict` reported itself active while running commands with no
 * containment and full network. Returning false routes strict mode to its
 * "no real OS sandbox is available" refusal and lets auto mode fall back to a
 * direct spawn - the same path a Linux host without bubblewrap takes. The
 * platform label stays 'windows' so telemetry can still say what was detected.
 */

import type { SandboxAdapter, SandboxExecOptions, SandboxResult } from './iface.js';
import { runDirect } from './noop.js';

export class WindowsSandbox implements SandboxAdapter {
  readonly platform = 'windows' as const;

  async available(): Promise<boolean> {
    // See the module comment: there is no containment to claim yet.
    return false;
  }

  async exec(opts: SandboxExecOptions): Promise<SandboxResult> {
    const env = { ...opts.env };
    if (!opts.networkAllowed) {
      env['DIRGHA_NETWORK_DISABLED'] = '1';
    }
    env['DIRGHA_SANDBOX_ACTIVE'] = '1';
    env['DIRGHA_RESTRICTED_CWD'] = opts.cwd;
    return runDirect({ ...opts, env }, 'windows');
  }
}
