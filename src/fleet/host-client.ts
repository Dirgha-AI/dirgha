/**
 * fleet/host-client.ts — the fleet's host dimension.
 *
 * A subtask may name a target host. The runner resolves that host against the fleet host policy,
 * takes a grant, and dispatches through `host_exec` — it never spawns locally for a task that
 * names a host.
 *
 * Loopback is the default transport and the only one that works without saying so: a manifest whose
 * listen address is loopback is dispatched over HTTP as before. A remote host needs two explicit
 * acts, and neither is on by default — `allowRemote` turns the transport on at all, and a pinned
 * channel fingerprint says *which* key is allowed to answer. Without both, a non-loopback host is
 * refused with a named verdict rather than quietly attempted.
 *
 * Only `src/fleet/**` may import this module.
 */

import { hostExecTool, readHostManifest, signHostAction } from "../tools/host-exec.js";
import type { ToolResult } from "../kernel/types.js";
import {
  HostPinError,
  PIN_REQUIRED_CODE,
  REMOTE_NOT_ENABLED_CODE,
  UNREACHABLE_CODE,
  type HostFrame,
  type HostSession,
} from "./host-session.js";

/** Policy rule that may authorise work on a host. */
export interface HostPolicyRule {
  ruleId: string;
  /** Host identities the rule names, or "any" for every canonical host. */
  hosts: string[] | "any";
}

export interface HostPolicy {
  rules: HostPolicyRule[];
}

/** The gate's answer: this host may be acted on, under this rule. */
export interface HostGrant {
  hostId: string;
  ruleId: string;
  manifestPath: string;
  /** Set when the grant was resolved for a remote host, so dispatch knows which path to take. */
  remote?: { channelFingerprint: string };
}

export const HOST_DENIED_CODE = "HOST-SCOPE-NO-RULE";
export const HOST_NOT_LOOPBACK_CODE = "HOST-NOT-LOOPBACK";
export const HOST_UNREACHABLE_CODE = UNREACHABLE_CODE;
/** A non-loopback host when remote transport was never enabled. */
export const HOST_REMOTE_NOT_ENABLED_CODE = REMOTE_NOT_ENABLED_CODE;
/** A remote host whose channel key nobody pinned. */
export const HOST_KEY_UNPINNED_CODE = PIN_REQUIRED_CODE;

/** The host is not named by any policy rule: no grant, so nothing dispatches. */
export class HostDeniedError extends Error {
  readonly code = HOST_DENIED_CODE;
  constructor(readonly hostId: string, readonly ruleId: string = HOST_DENIED_CODE) {
    super(`${HOST_DENIED_CODE}: no fleet host policy rule names '${hostId}'; host-scoped work is refused by default`);
    this.name = "HostDeniedError";
  }
}

/** The host could not be reached. The task is lost, never relocated. */
export class HostUnreachableError extends Error {
  readonly code = HOST_UNREACHABLE_CODE;
  constructor(readonly hostId: string, detail: string) {
    super(`${HOST_UNREACHABLE_CODE}: host '${hostId}' could not be reached: ${detail}`);
    this.name = "HostUnreachableError";
  }
}

/** A remote host that was not enabled or not pinned. Both are refusals, never fallbacks. */
export class HostRemoteRefusedError extends Error {
  constructor(readonly hostId: string, readonly code: string, detail: string) {
    super(`${code}: host '${hostId}' ${detail}`);
    this.name = "HostRemoteRefusedError";
  }
}

export interface HostDispatchResult {
  hostId: string;
  ruleId: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  receipt: Record<string, unknown> | undefined;
}

type ExecFn = (args: { command: string; manifest_path: string; timeout_ms?: number }) => Promise<ToolResult>;

const CANONICAL_HOST = /^[a-z0-9._-]{1,128}$/;

export function validHostIdentity(hostId: string): boolean {
  return CANONICAL_HOST.test(hostId);
}

/** First rule that names this host, or undefined — which is a refusal, never a fall-through. */
export function ruleForHost(policy: HostPolicy, hostId: string): HostPolicyRule | undefined {
  if (!validHostIdentity(hostId)) return undefined;
  return policy.rules.find((rule) => (rule.hosts === "any" ? true : rule.hosts.includes(hostId)));
}

export interface HostClientOptions {
  policy: HostPolicy;
  /** host id → manifest path. */
  manifests: Record<string, string>;
  /** Turn the remote transport on. Off by default: loopback stays the default path. */
  allowRemote?: boolean;
  /** host id → the channel fingerprint its handshake must prove. Required for a remote host. */
  remoteFingerprints?: Record<string, string>;
  /** The authenticated session used for remote hosts. Required for a remote dispatch. */
  session?: HostSession;
  /** Injected for tests; defaults to the `host_exec` tool. */
  exec?: ExecFn;
}

export class HostClient {
  private readonly exec: ExecFn;

  constructor(private readonly options: HostClientOptions) {
    this.exec =
      options.exec ??
      ((args) =>
        hostExecTool.execute(args, {
          cwd: process.cwd(),
          env: {},
          sessionId: "fleet-host-dispatch",
          signal: new AbortController().signal,
          sandbox: null,
          sandboxMode: "off",
        }));
  }

  /**
   * Resolve a grant for this host. Refuses a host no rule names, a non-loopback host when remote was
   * not enabled, and a remote host whose key is not pinned — in that order, so the operator learns
   * which act is missing.
   */
  async grant(hostId: string): Promise<HostGrant> {
    const rule = ruleForHost(this.options.policy, hostId);
    if (!rule) throw new HostDeniedError(hostId);
    const manifestPath = this.options.manifests[hostId];
    if (!manifestPath) {
      throw new HostDeniedError(hostId, HOST_DENIED_CODE);
    }
    const manifest = await readHostManifest(manifestPath);
    if (isLoopback(manifest.listen)) {
      return { hostId, ruleId: rule.ruleId, manifestPath };
    }
    if (this.options.allowRemote !== true) {
      throw new HostRemoteRefusedError(
        hostId,
        HOST_REMOTE_NOT_ENABLED_CODE,
        `listens on '${manifest.listen}'; a remote transport stays off until it is enabled explicitly`,
      );
    }
    const channelFingerprint = this.options.remoteFingerprints?.[hostId];
    if (!channelFingerprint) {
      throw new HostRemoteRefusedError(
        hostId,
        HOST_KEY_UNPINNED_CODE,
        `listens on '${manifest.listen}' but no channel fingerprint is pinned for it; an unpinned remote key is refused`,
      );
    }
    return { hostId, ruleId: rule.ruleId, manifestPath, remote: { channelFingerprint } };
  }

  /** Dispatch one command through `host_exec`. No fallback, no local execution. */
  async dispatch(grant: HostGrant, command: string, timeoutMs?: number): Promise<HostDispatchResult> {
    if (grant.remote) return this.dispatchRemote(grant, command, timeoutMs);

    const result = await this.exec({
      command,
      manifest_path: grant.manifestPath,
      ...(timeoutMs === undefined ? {} : { timeout_ms: timeoutMs }),
    });
    if (result.isError) {
      if (String(result.content).startsWith(HOST_UNREACHABLE_CODE) || String(result.content).includes(`${HOST_UNREACHABLE_CODE} (`)) {
        throw new HostUnreachableError(grant.hostId, String(result.content));
      }
      throw new Error(String(result.content));
    }
    const observation = result.value as
      | { stdout?: string; stderr?: string; exit_code?: number | null; receipt?: Record<string, unknown> }
      | undefined;
    return {
      hostId: grant.hostId,
      ruleId: grant.ruleId,
      stdout: observation?.stdout ?? "",
      stderr: observation?.stderr ?? "",
      exitCode: observation?.exit_code ?? null,
      receipt: observation?.receipt,
    };
  }

  /**
   * The remote path: one signed envelope over the authenticated session. The envelope is built by
   * `host_exec`, which is where the operator credential is read, so the transport never touches a key.
   */
  private async dispatchRemote(grant: HostGrant, command: string, timeoutMs?: number): Promise<HostDispatchResult> {
    const session = this.options.session;
    if (!session) {
      throw new HostRemoteRefusedError(grant.hostId, HOST_REMOTE_NOT_ENABLED_CODE, "has no authenticated session configured");
    }
    const envelope = await this.buildEnvelope(grant, command, timeoutMs);
    let frame: HostFrame;
    try {
      frame = await session.dispatch(envelope);
    } catch (error) {
      if (error instanceof HostPinError) throw error;
      if ((error as { code?: string }).code === UNREACHABLE_CODE) {
        throw new HostUnreachableError(grant.hostId, (error as Error).message);
      }
      throw error;
    }
    if (frame.kind === "error") {
      throw new Error(`HOST_ACTION_REFUSED: ${frame.body}`);
    }
    const observation = JSON.parse(frame.body) as {
      host_id?: string;
      stdout?: string;
      stderr?: string;
      exit_code?: number | null;
      receipt?: Record<string, unknown>;
    };
    if (observation.host_id !== grant.hostId) {
      throw new Error(`OBSERVATION_UNTRUSTED: observation names host '${String(observation.host_id)}'`);
    }
    return {
      hostId: grant.hostId,
      ruleId: grant.ruleId,
      stdout: observation.stdout ?? "",
      stderr: observation.stderr ?? "",
      exitCode: observation.exit_code ?? null,
      receipt: observation.receipt,
    };
  }

  /** Build the signed envelope through the one shared implementation, without sending it anywhere. */
  private async buildEnvelope(grant: HostGrant, command: string, timeoutMs?: number) {
    const manifest = await readHostManifest(grant.manifestPath);
    return signHostAction(manifest, command, timeoutMs ?? 30_000);
  }
}

export function isLoopback(listen: string): boolean {
  const host = listen.trim().toLowerCase();
  return host.startsWith("127.0.0.1:") || host.startsWith("localhost:") || host.startsWith("[::1]:");
}

/** Build a client from `DIRGHA_FLEET_HOST_POLICY` (JSON) and `DIRGHA_FLEET_HOST_MANIFESTS` (JSON host→path). */
export function hostClientFromEnvironment(): HostClient {
  const parse = (name: string): Record<string, never> | HostPolicy | Record<string, string> => {
    const raw = process.env[name];
    if (!raw) return {} as HostPolicy;
    try {
      return JSON.parse(raw) as HostPolicy;
    } catch {
      return {} as HostPolicy;
    }
  };
  const policyRaw = parse("DIRGHA_FLEET_HOST_POLICY") as HostPolicy;
  const manifestsRaw = parse("DIRGHA_FLEET_HOST_MANIFESTS") as Record<string, string>;
  return new HostClient({
    policy: { rules: Array.isArray(policyRaw.rules) ? policyRaw.rules : [] },
    manifests: manifestsRaw && typeof manifestsRaw === "object" ? manifestsRaw : {},
  });
}
