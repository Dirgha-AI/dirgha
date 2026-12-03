/**
 * Linux bubblewrap adapter. Mounts the cwd (read-only unless `writablePaths`
 * names it), binds selected paths read-only, unshares network when not
 * allowed. Bubblewrap must be installed; falls back via availability check.
 */

import { accessSync, constants } from 'node:fs';
import { join } from 'node:path';
import type { SandboxAdapter, SandboxExecOptions, SandboxResult } from './iface.js';
import { runDirect } from './noop.js';

const BWRAP = '/usr/bin/bwrap';

export class BwrapSandbox implements SandboxAdapter {
  readonly platform = 'linux-bwrap' as const;

  async available(): Promise<boolean> {
    try { accessSync(BWRAP, constants.X_OK); return true; } catch { return false; }
  }

  async exec(opts: SandboxExecOptions): Promise<SandboxResult> {
    const readOnly = opts.readOnlyPaths ?? [];
    const writable = opts.writablePaths ?? [];
    // The cwd must exist inside the jail for `--chdir`, but it is only writable
    // when the policy asks for it. It used to be bound read-write
    // unconditionally, so a caller that intended a read-only cwd with only
    // specific subpaths writable silently received write access to the whole
    // cwd. It is now mounted read-only unless `writablePaths` names it, which is
    // the shape shell.ts already sends (`writablePaths: [cwd]`).
    const cwdWritable = writable.includes(opts.cwd);
    const args = [
      '--die-with-parent',
      '--new-session',
      '--proc', '/proc',
      '--dev', '/dev',
      '--tmpfs', '/tmp',
      '--ro-bind', '/usr', '/usr',
      '--ro-bind', '/etc', '/etc',
      '--ro-bind', '/lib', '/lib',
      '--ro-bind', '/lib64', '/lib64',
      cwdWritable ? '--bind' : '--ro-bind', opts.cwd, opts.cwd,
      '--chdir', opts.cwd,
    ];
    for (const path of readOnly) {
      if (path === opts.cwd) continue; // already mounted above; never double-mount
      args.push('--ro-bind', path, path);
    }
    for (const path of writable) {
      if (path === opts.cwd) continue; // already mounted writable above
      args.push('--bind', path, path);
    }
    if (!opts.networkAllowed) args.push('--unshare-net');
    args.push('--unshare-ipc', '--unshare-pid', '--unshare-uts', '--unshare-cgroup-try');
    const result = await runDirect({
      ...opts,
      // `--` ends bubblewrap's own option parsing. Without it a command element
      // beginning with `--` (see the argv contract in iface.ts - command is
      // string[]) is parsed as a bwrap flag, and `--dev-bind / /` or
      // `--bind / /` would remount host paths into the jail. Safe today only
      // because shell.ts always passes ['/bin/sh','-c',script]; this stops it
      // depending on every caller behaving.
      command: [BWRAP, ...args, '--', ...opts.command],
    }, 'linux-bwrap');
    return result;
  }
}

void join;
