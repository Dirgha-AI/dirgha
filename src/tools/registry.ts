/**
 * Tool registry.
 *
 * Two concerns:
 *   (a) Hold the set of registered Tools and expose them to the agent
 *       loop as bare ToolDefinitions (the provider-visible subset).
 *   (b) Sanitise the outbound tool set per model — some hosted models
 *       reject very long descriptions or lack tool-use capability
 *       entirely.
 */

import type {
  JsonSchema,
  ToolDefinition,
  ToolResult,
} from "../kernel/types.js";
import type { SandboxAdapter } from "../safety/sandbox/iface.js";
import type { SecretBroker } from "../safety/sandbox/secrets.js";
import type { SandboxPolicy } from "../safety/sandbox/policy.js";
import type { Runner } from "../runner/iface.js";

export type { SandboxMode, SandboxPolicy } from "../safety/sandbox/policy.js";
import type { SandboxMode } from "../safety/sandbox/policy.js";

export interface ToolContext {
  cwd: string;
  env: Record<string, string>;
  sessionId: string;
  signal: AbortSignal;
  /** Platform sandbox adapter, or null when sandbox is unavailable. */
  sandbox: SandboxAdapter | null;
  /** Selected sandbox mode. Tools that spawn external commands honour
   *  this — fs-* tools currently do not (path allowlist work TBD). */
  sandboxMode: SandboxMode;
  /** Resolved sandbox policy (mode + network). The executor stamps this
   *  on every context it builds; legacy hand-built contexts may omit it,
   *  in which case tools derive it from `sandboxMode` via
   *  `policyFromContext` (network denied unless the policy opted in). */
  sandboxPolicy?: SandboxPolicy;
  /** Optional durable runner (UN7). Present only when the caller injected
   *  one or DIRGHA_DURABLE_RUNNER=1; tools fall back to their normal path
   *  when absent. */
  runner?: Runner;
  /** Optional per-session secret broker (P3-12). When present, sandboxed
   *  children receive a brokered secret only if it is granted to this
   *  invocation; with no grant the child env is the scrubbed base env. */
  secretBroker?: SecretBroker;
  /** Tool/call id for the invocation currently executing. Stamped by the
   *  executor; the broker resolves grants against it. */
  invocationId?: string;
  /** True when the user has enabled YOLO mode (autoApprove all tools).
   *  fs-* tools relax the workspace-path check when this is true AND
   *  sandboxMode is 'off'. */
  autoApprove?: boolean;
  /** Effective writable roots for filesystem tools (canonical paths). */
  writableRoots?: string[];
  log?: (
    level: "debug" | "info" | "warn" | "error",
    msg: string,
    meta?: Record<string, unknown>,
  ) => void;
  onProgress?: (message: string) => void;
}

export interface Tool {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  /** Maximum milliseconds before the executor aborts this tool. 0 = no limit. */
  timeoutMs?: number;
  /**
   * Optional per-call deadline resolver. When present the executor uses its
   * return value instead of `timeoutMs`, so a tool with an explicit per-call
   * timeout (e.g. shell `timeoutMs`) is not cut short by the static default.
   */
  resolveTimeoutMs?: (input: unknown) => number | undefined;
  requiresApproval?: (input: unknown) => boolean;
  execute(input: unknown, ctx: ToolContext): Promise<ToolResult>;
}

export interface SanitizedToolSet {
  definitions: ToolDefinition[];
  nameSet: Set<string>;
}

export interface SanitizeOptions {
  descriptionLimit?: number;
  allowlist?: Set<string>;
  denylist?: Set<string>;
}

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();

  register(tool: Tool): void {
    if (!tool.name || !/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(tool.name)) {
      throw new Error(`Invalid tool name: ${tool.name}`);
    }
    if (this.tools.has(tool.name)) {
      throw new Error(`Tool "${tool.name}" is already registered`);
    }
    this.tools.set(tool.name, tool);
  }

  unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  list(): Tool[] {
    return [...this.tools.values()];
  }

  sanitize(opts: SanitizeOptions = {}): SanitizedToolSet {
    const limit = opts.descriptionLimit ?? Number.POSITIVE_INFINITY;
    const definitions: ToolDefinition[] = [];
    const nameSet = new Set<string>();

    for (const tool of this.tools.values()) {
      if (opts.allowlist && !opts.allowlist.has(tool.name)) continue;
      if (opts.denylist && opts.denylist.has(tool.name)) continue;
      const description =
        tool.description.length > limit
          ? `${tool.description.slice(0, limit - 3)}...`
          : tool.description;
      definitions.push({
        name: tool.name,
        description,
        inputSchema: tool.inputSchema,
      });
      nameSet.add(tool.name);
    }

    return { definitions, nameSet };
  }
}

export function createToolRegistry(tools: Tool[] = []): ToolRegistry {
  const registry = new ToolRegistry();
  for (const t of tools) registry.register(t);
  return registry;
}
