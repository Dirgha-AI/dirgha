/* Licensed under the Apache License, Version 2.0. */
/**
 * Shared name-projection policy for the discovery program and tests of the
 * actual headless registry/allowlist boundary. This is never an execution grant.
 */
import { headlessAllowedTools } from "../safety/headless-policy.js";
import type { McpServerSpec } from "./loader.js";

export type TransportProfile = McpServerSpec & {
  name: string;
  enabled?: boolean;
  /** Projected names already admitted by the headless registry/allowlist. */
  allowedToolNames?: Iterable<string>;
};

export function serverAllows(spec: McpServerSpec | TransportProfile, toolName?: string): boolean {
  const profile = spec as TransportProfile;
  if (profile.enabled === false) return false;
  if (toolName === undefined) return true;
  // No externally-derived prefix or casing: precisely the bridge's own name.
  const projectedName = `${profile.name}_${toolName}`;
  return profile.allowedToolNames === undefined || headlessAllowedTools(profile.allowedToolNames).has(projectedName);
}
