/**
 * Permission seam.
 *
 * L2 tools do not implement policy; they ask this seam whether a given
 * action on a given target is permitted in the current context. The
 * default engine here is permissive-with-approvals (writes, shell, and
 * outside-cwd access all require approval). The production engine is
 * injected from L6 (safety/policy.ts) which reads declarative rules.
 */

import { isAbsolute, resolve, sep } from 'node:path';
import type { ToolCall } from '../kernel/types.js';
import { canonicalizePath } from '../utils/fs.js';

export interface PermissionCheck {
  tool: string;
  action: 'read' | 'write' | 'edit' | 'exec' | 'delete' | 'network';
  target: string;
  /**
   * Caller-supplied S2 criticality, when it already extracted the real intent
   * (see `extractToolIntent`). Omitted means "derive it from the action", which
   * treats every `exec` as critical.
   */
  critical?: boolean;
}

export interface PermissionDecision {
  allowed: boolean;
  reason: string;
  requiresApproval: boolean;
  /** Matching rule ids from the canonical deny-wins engine, when available. */
  ruleIds?: string[];
}

export interface PermissionEngine {
  check(req: PermissionCheck): PermissionDecision;
  /** Optional rich check with full ToolCall input payload (command, path, URL, GPU budget/jurisdiction). */
  checkCall?(call: ToolCall): PermissionDecision;
}

export class DefaultPermissionEngine implements PermissionEngine {
  constructor(
    private readonly cwd: string,
    private readonly extraRoots: readonly string[] = [],
  ) {}

  check(req: PermissionCheck): PermissionDecision {
    const insideCwd =
      isInside(this.cwd, req.target) ||
      this.extraRoots.some((root) => isInside(root, req.target));
    switch (req.action) {
      case 'read':
        if (isAbsoluteEscape(this.cwd, req.target)) {
          return {
            allowed: false,
            reason: 'absolute paths outside the working directory are forbidden',
            requiresApproval: false,
          };
        }
        return insideCwd
          ? { allowed: true, reason: 'read inside cwd', requiresApproval: false }
          : { allowed: true, reason: 'read outside cwd', requiresApproval: true };
      case 'write':
      case 'edit':
        return insideCwd
          ? { allowed: true, reason: `${req.action} inside cwd`, requiresApproval: true }
          : { allowed: true, reason: `${req.action} outside cwd`, requiresApproval: true };
      case 'delete':
        return { allowed: true, reason: 'delete', requiresApproval: true };
      case 'exec':
        if (commandEscapesWorkspace(this.cwd, req.target)) {
          return {
            allowed: false,
            reason: 'shell access to absolute paths outside the working directory is forbidden',
            requiresApproval: false,
          };
        }
        return { allowed: true, reason: 'exec', requiresApproval: true };
      case 'network':
        return { allowed: true, reason: 'network', requiresApproval: true };
    }
  }
}

function isInside(root: string, target: string): boolean {
  if (!target) return false;
  const abs = resolve(root, target);
  const normRoot = resolve(root);
  const baseSep = normRoot.endsWith(sep) ? normRoot : normRoot + sep;
  return abs === normRoot || abs.startsWith(baseSep);
}

/** Device paths a shell may name freely; they carry no host data. */
const DEVICE_PATH_RE = /^\/dev\/(?:null|stdout|stderr|tty|zero|fd(?:\/.*)?)$/;

/** True when `target` is an absolute path that resolves outside `root`. */
export function isAbsoluteEscape(root: string, target: string): boolean {
  if (!target || !isAbsolute(target)) return false;
  const realRoot = canonicalizePath(resolve(root));
  const realTarget = canonicalizePath(target);
  if (realTarget === realRoot) return false;
  const baseSep = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
  return !realTarget.startsWith(baseSep);
}

const COMMAND_TOKEN_SPLIT_RE = /[\s"'`=<>|;&(),]+/;

/**
 * True when a shell command names an absolute path that resolves outside
 * `root`. Paths inside the workspace and harmless device nodes are allowed.
 */
export function commandEscapesWorkspace(root: string, command: string): boolean {
  if (!command) return false;
  for (const token of command.split(COMMAND_TOKEN_SPLIT_RE)) {
    if (!token || !isAbsolute(token)) continue;
    if (token === '/' || /^[A-Za-z]:[\\/]?$/.test(token)) continue;
    if (process.platform !== 'win32' && DEVICE_PATH_RE.test(token)) continue;
    if (isAbsoluteEscape(root, token)) return true;
  }
  return false;
}
