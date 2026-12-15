import type { StackManifest, StackModuleManifest } from "../types.js";

export const DIGEST = "sha256:0123456789abcdef0123456789abcdef";
export const OTHER_DIGEST = "sha256:fedcba9876543210fedcba9876543210";

export function stackManifest(): StackManifest {
  return {
    stack: "dirgha/1",
    profile: "team",
    modules: {
      lokahi: { version: "1.4.0", api: 1, mode: "enforce" },
      arniko: { version: "0.3.0", api: 1 },
    },
    policy: { pack: "team-default/1", mode: "enforce" },
    evidence: { receipt: "dirgha.decision-receipt/1", export: "scitt+jsonl" },
    controlPlane: { enabled: true, requiredForEnforcement: false },
  };
}

export function moduleManifest(overrides: Partial<StackModuleManifest> = {}): StackModuleManifest {
  return {
    name: "lokahi",
    version: "1.4.0",
    apiVersion: 1,
    capabilities: ["policy.evaluate", "evidence.decision"],
    platforms: ["windows-x64", "linux-x64"],
    artifact: { digest: DIGEST, signatureRef: "release-signing-key" },
    source: { repository: "lokahi", commit: "abc123" },
    ...overrides,
  };
}

export function availableModules(): StackModuleManifest[] {
  return [
    moduleManifest(),
    moduleManifest({
      name: "arniko",
      version: "0.3.0",
      artifact: { digest: OTHER_DIGEST, signatureRef: "release-signing-key" },
      source: { repository: "arniko", commit: "def456" },
    }),
  ];
}
