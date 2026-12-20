/**
 * Sandbox execution profiles.
 *
 * A *profile* is the write policy a caller asks for; it is different from a
 * *mode* (src/safety/sandbox/policy.ts), which says whether containment runs at
 * all. Two profiles ship:
 *
 *   read-only       — the workspace is readable but nothing on the host is
 *                     writable except a private scratch directory. Use for
 *                     analysis turns, review, and any command the agent has not
 *                     been asked to mutate anything with.
 *   workspace-write — the workspace root is writable, everything else stays
 *                     read-only. This is the default for coding turns.
 *
 * `writablePaths` is the single list adapters bind read-write (bwrap
 * `--bind`, Seatbelt `file-write*`, container `-v`). Keeping the resolution in
 * one function means a new adapter cannot invent a third interpretation of
 * "read-only": it either honours these paths or it does not ship.
 *
 * Fail closed: an unknown profile name throws; it never degrades to
 * workspace-write.
 */

export type SandboxProfile = "read-only" | "workspace-write";

export const SANDBOX_PROFILES: readonly SandboxProfile[] = [
  "read-only",
  "workspace-write",
];

export const DEFAULT_SANDBOX_PROFILE: SandboxProfile = "workspace-write";

export function isSandboxProfile(value: unknown): value is SandboxProfile {
  return value === "read-only" || value === "workspace-write";
}

/**
 * Resolve a profile name to the exact path sets an adapter must enforce.
 * `scratchDir` is where build caches and temp files go; it is always the only
 * writable location in read-only mode, and is expected to be a private
 * per-run directory the caller created.
 */
export interface SandboxProfilePlan {
  profile: SandboxProfile;
  readOnlyPaths: string[];
  writablePaths: string[];
}

export interface ResolveProfileInput {
  profile?: string | SandboxProfile;
  cwd: string;
  scratchDir: string;
}

export function resolveSandboxProfile(input: ResolveProfileInput): SandboxProfilePlan {
  const name = input.profile ?? DEFAULT_SANDBOX_PROFILE;
  if (!isSandboxProfile(name)) {
    throw new Error(
      `Unknown sandbox profile "${String(name)}". Valid values: ${SANDBOX_PROFILES.join(", ")}.`,
    );
  }
  if (!input.cwd) {
    throw new Error("resolveSandboxProfile requires a cwd.");
  }
  if (name === "read-only") {
    return {
      profile: name,
      readOnlyPaths: [input.cwd],
      // Scratch is the only write target; the workspace stays read-only.
      writablePaths: [input.scratchDir],
    };
  }
  return {
    profile: name,
    readOnlyPaths: ["/"],
    writablePaths: [input.cwd, input.scratchDir],
  };
}
