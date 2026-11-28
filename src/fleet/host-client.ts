/**
 * fleet/host-client.ts — the fleet's host dimension.
 *
 * A subtask may name a target host. The runner resolves that host against the fleet host policy,
 * takes a grant, and dispatches through `host_exec` — it never spawns locally for a task that
 * names a host. Loopback is the only transport this increment supports: a manifest whose listen
 * address is not loopback fails closed with a named verdict, because a remote host needs the
 * transport increment and its own trust design.
 *
 * Only `src/fleet/**` may import this module.
 */

import { hostExecTool, readHostManifest } from "../tools/host-exec.js";
import type { ToolResult } from "../kernel/types.js";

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
}

export const HOST_DENIED_CODE = "HOST-SCOPE-NO-RULE";
export const HOST_NOT_LOOPBACK_CODE = "HOST-NOT-LOOPBACK";
export const HOST_UNREACHABLE_CODE = "HOST-UNREACHABLE";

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
  /** Injected for tests; defaults to the `host_exec` tool. */
  exec?: ExecFn;
}

export class HostClient {
  private readonly exec: ExecFn;

  constructor(private readonly options: HostClientOptions) {
    this.exec = options.exec ?? ((args) => hostExecTool.execute(args, {
      cwd: process.cwd(),
      env: {},
      sessionId: "fleet-host-dispatch",
      signal: new AbortController().signal,
      sandbox: null,
      sandboxMode: "off",
    }));
  }

  /** Resolve a grant for this host. Refuses a host no rule names, and a host that is not loopback. */
  async grant(hostId: string): Promise<HostGrant> {
    const rule = ruleForHost(this.options.policy, hostId);
    if (!rule) throw new HostDeniedError(hostId);
    const manifestPath = this.options.manifests[hostId];
    if (!manifestPath) {
      throw new HostDeniedError(hostId, HOST_DENIED_CODE);
    }
    const manifest = await readHostManifest(manifestPath);
    if (!isLoopback(manifest.listen)) {
      throw new Error(
        `${HOST_NOT_LOOPBACK_CODE}: host '${hostId}' listens on '${manifest.listen}'; only loopback hosts are supported until the transport increment lands`,
      );
    }
    return { hostId, ruleId: rule.ruleId, manifestPath };
  }

  /** Dispatch one command through `host_exec`. No fallback, no local execution. */
  async dispatch(grant: HostGrant, command: string, timeoutMs?: number): Promise<HostDispatchResult> {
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
