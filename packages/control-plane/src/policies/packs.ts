/**
 * Starter policy packs: three real Lokahi v1.1 manifest fragments.
 *
 * Each pack is a complete tools table (class + argument constraints) plus
 * residency and framework declarations. `expires` is deliberately absent from
 * the fragment and is stamped at instantiation time from `ttlSeconds`, so a
 * pack copied into a workspace always carries a live window instead of a date
 * that rotted in the repository.
 */

export type ToolClass = "read" | "write" | "irreversible";

export const TOOL_CLASSES: readonly ToolClass[] = ["read", "write", "irreversible"];

export interface ToolRule {
  class: ToolClass;
  args?: Record<string, string | null>;
  constraints?: Record<string, unknown>;
  [extra: string]: unknown;
}

export interface PolicyManifest {
  manifest_version: string;
  tools: Record<string, ToolRule>;
  expires?: string;
  organization?: string;
  frameworks?: string[];
  residency?: string[];
  jurisdiction?: string;
  [extra: string]: unknown;
}

export interface StarterPack {
  key: string;
  name: string;
  description: string;
  /** Manifest lifetime used to stamp `expires` when the pack is instantiated. */
  ttlSeconds: number;
  manifest: PolicyManifest;
}

/** Workspace-relative paths only: no absolute roots, no drive letters, no traversal. */
const WORKSPACE_PATH_MATCH = "^[A-Za-z0-9._/-]+$";
const WORKSPACE_ESCAPE_DENY = ["^/", "^[A-Za-z]:[\\\\/]", "^~", "(^|/)\\.\\.(/|$)"];

const SECRET_PATH_DENY = [
  "(^|/)\\.env(\\.|$)",
  "\\.pem$",
  "\\.key$",
  "(^|/)data/keys(/|$)",
  "(^|/)\\.ssh(/|$)",
  "(^|/)id_ed25519(\\.pub)?$",
];

const DESTRUCTIVE_COMMAND_DENY = [
  "(?i)(^|[;&|]\\s*)rm\\s+-[a-z]*[rf][a-z]*(\\s|$)",
  "(?i)\\bmkfs(\\.[a-z0-9]+)?\\b",
  "(?i)\\bdd\\s+if=",
  "(?i)\\b(shutdown|reboot|halt|poweroff)\\b",
  "(?i):\\(\\)\\s*\\{",
  "(?i)(curl|wget)[^|;&]*(\\||;)\\s*(ba)?sh\\b",
  "(?i)\\bgit\\s+push\\b",
  "(?i)\\bcrontab\\b",
  "(?i)\\bchmod\\s+-R\\s+777\\b",
];

function pathConstraints(extraDeny: string[] = []): Record<string, unknown> {
  return {
    path_scope: "workspace",
    match: { path: WORKSPACE_PATH_MATCH },
    deny: { path: [...WORKSPACE_ESCAPE_DENY, ...extraDeny] },
  };
}

const DEVELOPER_SAFE: StarterPack = {
  key: "developer-safe",
  name: "Developer Safe",
  description:
    "Workspace-confined read and write for a coding agent. Shell stays irreversible and destructive commands are denied by an argument constraint on shell.command.",
  ttlSeconds: 3600,
  manifest: {
    manifest_version: "1.1",
    organization: "Dirgha Developer Sandbox",
    node: "developer-safe",
    frameworks: ["EU-AI-ACT", "NIST-AI-RMF", "ISO-42001"],
    residency: ["LOCAL"],
    approval_window_seconds: 45,
    tools: {
      fs_read: {
        class: "read",
        args: { path: "path" },
        constraints: pathConstraints(),
      },
      fs_write: {
        class: "write",
        args: { path: "path", content: "content" },
        constraints: pathConstraints(),
      },
      search_grep: {
        class: "read",
        args: { pattern: "pattern", path: "path" },
        constraints: { ...pathConstraints(), max_matches: 500 },
      },
      git: {
        class: "write",
        args: { args: "args" },
        constraints: { deny: { args: ["(?i)(^|\\s)--force(-with-lease)?\\b", "(?i)(^|\\s)-f(\\s|$)"] } },
      },
      shell: {
        class: "irreversible",
        args: { command: "command" },
        constraints: { deny: { command: DESTRUCTIVE_COMMAND_DENY } },
      },
    },
  },
};

const ENTERPRISE_CODING_AGENT: StarterPack = {
  key: "enterprise-coding-agent",
  name: "Enterprise Coding Agent",
  description:
    "Workspace-confined read/edit/write with secret isolation, irreversible shell and GPU work, write-scoped git, EU/US residency and a 45s human approval window.",
  ttlSeconds: 28800,
  manifest: {
    manifest_version: "1.1",
    organization: "Dirgha Enterprise",
    node: "enterprise-coding-agent",
    frameworks: ["EU-AI-ACT", "NIST-AI-RMF", "ISO-42001"],
    residency: ["EU", "US"],
    approval_window_seconds: 45,
    metadata: {
      approval_window_seconds: 45,
      note: "Every irreversible tool call opens a 45s human approval window in the control plane; an approval ticket that outlives the window is refused.",
    },
    tools: {
      fs_read: {
        class: "read",
        args: { path: "path" },
        constraints: pathConstraints(SECRET_PATH_DENY),
      },
      fs_edit: {
        class: "write",
        args: { path: "path", old_string: "old_string", new_string: "new_string" },
        constraints: pathConstraints(SECRET_PATH_DENY),
      },
      fs_write: {
        class: "write",
        args: { path: "path", content: "content" },
        constraints: pathConstraints(SECRET_PATH_DENY),
      },
      git: {
        class: "write",
        args: { args: "args" },
        constraints: {
          deny: { args: ["(?i)(^|\\s)--force(-with-lease)?\\b", "(?i)\\bpush\\b[^;&|]*(--all|--mirror)"] },
        },
      },
      shell: {
        class: "irreversible",
        args: { command: "command" },
        constraints: { deny: { command: DESTRUCTIVE_COMMAND_DENY } },
      },
      gpu_compute: {
        class: "irreversible",
        jurisdiction: "EU",
        args: { device: "device", minutes: "minutes" },
        constraints: { max: { minutes: 120 }, match: { device: "^gpu:[0-9]+$" } },
      },
    },
  },
};

const ROBOTICS_VLA: StarterPack = {
  key: "robotics-vla",
  name: "Robotics VLA",
  description:
    "Vision-language-action robot cell: read-only telemetry, irreversible motion and rollout under a physical safety envelope, telemetry kept in its jurisdiction of record.",
  ttlSeconds: 900,
  manifest: {
    manifest_version: "1.1",
    organization: "Dirgha Robotics Cell",
    node: "robotics-vla",
    jurisdiction: "IN-KA",
    frameworks: ["EU-AI-ACT", "NIST-AI-RMF", "ISO-42001"],
    residency: ["IN"],
    approval_window_seconds: 45,
    physical_envelope: {
      max_contact_force_n: 40,
      max_cartesian_velocity_ms: 0.25,
      max_decel_ms2: 0.5,
      workspace_bounds_m: [0.0, 1.2, -0.8, 0.8, 0.0, 1.6],
      require_estop_within_m: 1.5,
    },
    tools: {
      telemetry_read: {
        class: "read",
        args: { stream: "stream", window_ms: "window_ms" },
        constraints: {
          rate_limit_hz: 50,
          max: { window_ms: 5000 },
          match: { window_ms: "^[0-9]{1,4}$" },
        },
      },
      robot_command: {
        class: "irreversible",
        args: { joint: "joint", target_rad: "target_rad", velocity_ms: "velocity_ms" },
        constraints: {
          physical_envelope: "manifest.physical_envelope",
          match: { velocity_ms: "^(0|[0-9]+(\\.[0-9]+)?)$" },
          max: { velocity_ms: 0.25, target_rad: 3.141592653589793 },
          deny: { joint: ["(?i)^(estop|safety-plc)$"] },
        },
      },
      vla_rollout: {
        class: "irreversible",
        args: { model: "model", horizon_steps: "horizon_steps" },
        constraints: {
          physical_envelope: "manifest.physical_envelope",
          max: { horizon_steps: 600 },
          requires: ["operator_in_cell", "estop_armed"],
        },
      },
    },
  },
};

export const STARTER_PACKS: readonly StarterPack[] = [DEVELOPER_SAFE, ENTERPRISE_CODING_AGENT, ROBOTICS_VLA];

export function findStarterPack(key: string): StarterPack | undefined {
  return STARTER_PACKS.find((pack) => pack.key === key);
}

/** Clone a pack fragment and stamp `expires` from its TTL. */
export function instantiatePack(pack: StarterPack, now: Date): PolicyManifest {
  const manifest = structuredClone(pack.manifest);
  manifest.expires = new Date(now.getTime() + pack.ttlSeconds * 1000).toISOString();
  return manifest;
}

export function packToolSummaries(manifest: PolicyManifest): Array<{ name: string; class: ToolClass }> {
  return Object.entries(manifest.tools).map(([name, rule]) => ({ name, class: rule.class }));
}
