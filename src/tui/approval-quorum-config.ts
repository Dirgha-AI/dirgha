/**
 * Builds the optional quorum-backed approvals configuration for the
 * interactive TUI from `DirghaConfig`.
 *
 * Opt-in: with no `approvalQuorum` the TUI keeps the historic
 * single-approver keypress prompt. Once a quorum spec is configured, the
 * prompt is backed by canonical approval records and every misconfiguration
 * fails closed (a `configError` denies requests) instead of silently falling
 * back to the weaker keypress path.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { DirghaConfig } from '../cli/config.js';
import { createLocalApprovalStore } from '../approvals/store.js';
import { createS2QuorumVerifier, parseQuorumSpec } from '../approvals/quorum.js';
import type { ApproverKeyRegistration } from '../safety/approval-contract.js';
import type { TuiQuorumApprovalsOptions } from './approval-quorum.js';

/** Parse a registrations file/array: `[{ approverId, publicKeyPem }]`. */
export function parseApproverRegistrations(
  value: unknown,
): ApproverKeyRegistration[] | { error: string } {
  const raw = Array.isArray(value)
    ? value
    : value && typeof value === 'object' && Array.isArray((value as { approvers?: unknown }).approvers)
      ? (value as { approvers: unknown[] }).approvers
      : null;
  if (!raw) {
    return { error: 'expected a JSON array of { approverId, publicKeyPem }' };
  }
  const out: ApproverKeyRegistration[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') {
      return { error: 'entries must be objects' };
    }
    const row = entry as Record<string, unknown>;
    if (typeof row.approverId !== 'string' || typeof row.publicKeyPem !== 'string') {
      return { error: 'entries need string approverId and publicKeyPem' };
    }
    out.push({ approverId: row.approverId, publicKeyPem: row.publicKeyPem });
  }
  if (out.length === 0) return { error: 'the approver ring is empty' };
  return out;
}

/**
 * Returns `undefined` when no quorum is configured (behaviour unchanged),
 * otherwise the options for `createInkApprovalBus({ approvals })`.
 */
export function tuiApprovalsFromConfig(
  config: DirghaConfig,
  cwd: string,
): TuiQuorumApprovalsOptions | undefined {
  const spec = config.approvalQuorum?.trim();
  if (!spec) return undefined;

  const parsed = parseQuorumSpec(spec);
  if (!parsed.ok) {
    return {
      store: createLocalApprovalStore(),
      configError: `approvalQuorum: ${parsed.error}`,
    };
  }

  const approversPath = config.approvalApprovers?.trim();
  if (!approversPath) {
    return {
      store: createLocalApprovalStore(),
      quorum: parsed.quorum,
      configError:
        'approvalQuorum requires approvalApprovers (a JSON file of { approverId, publicKeyPem })',
    };
  }

  let registrations: ApproverKeyRegistration[];
  try {
    const path = isAbsolute(approversPath) ? approversPath : resolve(cwd, approversPath);
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
    const parsedApprovers = parseApproverRegistrations(raw);
    if ('error' in parsedApprovers) {
      return {
        store: createLocalApprovalStore(),
        quorum: parsed.quorum,
        configError: `approvalApprovers: ${parsedApprovers.error}`,
      };
    }
    registrations = parsedApprovers;
  } catch (error) {
    return {
      store: createLocalApprovalStore(),
      quorum: parsed.quorum,
      configError: `approvalApprovers: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const ttlSeconds = config.approvalTtlSeconds;
  if (
    ttlSeconds !== undefined &&
    (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 3600)
  ) {
    return {
      store: createLocalApprovalStore(),
      quorum: parsed.quorum,
      configError: 'approvalTtlSeconds must be an integer between 1 and 3600',
    };
  }

  const verifyQuorum = createS2QuorumVerifier({ trustedApprovers: registrations });
  return {
    store: createLocalApprovalStore({ quorumVerifier: verifyQuorum }),
    quorum: parsed.quorum,
    verifyQuorum,
    ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
  };
}
