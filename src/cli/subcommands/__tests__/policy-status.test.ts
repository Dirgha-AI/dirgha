/**
 * `dirgha policy status` — effective profile, preset-implied module modes and
 * the Enterprise Org-Lock profile floor (SANC-335 P1-9).
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { policySubcommand } from "../policy.js";
import {
  loadOrgPolicyLock,
  resolveModulesConfig,
} from "../../../safety/modules-config.js";

function capture() {
  const out: string[] = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  return {
    text: () => out.join(""),
    restore: () => spy.mockRestore(),
  };
}

const dirs: string[] = [];
function lockFile(contents: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-org-lock-"));
  dirs.push(dir);
  const path = join(dir, "policy.json");
  writeFileSync(path, JSON.stringify(contents));
  return path;
}

const savedOrgLock = process.env.DIRGHA_ORG_POLICY;
const savedProfile = process.env.DIRGHA_PROFILE;

afterEach(() => {
  if (savedOrgLock === undefined) delete process.env.DIRGHA_ORG_POLICY;
  else process.env.DIRGHA_ORG_POLICY = savedOrgLock;
  if (savedProfile === undefined) delete process.env.DIRGHA_PROFILE;
  else process.env.DIRGHA_PROFILE = savedProfile;
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("org-lock profile resolution", () => {
  it("applies the lock profile and its implied gate/scan modes", () => {
    const lock = lockFile({
      locked: true,
      profile: "enterprise",
      arniko: { enabled: true },
    });
    const orgLock = loadOrgPolicyLock({ DIRGHA_ORG_POLICY: lock });
    expect(orgLock?.profile).toBe("enterprise");
    const resolved = resolveModulesConfig({
      env: { DIRGHA_ORG_POLICY: lock },
      orgLock,
    });
    expect(resolved.profile).toBe("enterprise");
    expect(resolved.orgLocked).toBe(true);
    expect(resolved.modules.lokahi.mode).toBe("enforce");
    expect(resolved.modules.arniko.enabled).toBe(true);
    expect(resolved.errors).toEqual([]);
  });

  it("rejects an explicit weaker profile under the lock", () => {
    const lock = lockFile({ locked: true, profile: "enterprise" });
    const orgLock = loadOrgPolicyLock({ DIRGHA_ORG_POLICY: lock });
    const resolved = resolveModulesConfig({
      flags: { profile: "developer" },
      env: { DIRGHA_ORG_POLICY: lock },
      orgLock,
    });
    expect(resolved.profile).toBe("enterprise");
    expect(resolved.errors.join(" ")).toMatch(/requires profile >= "enterprise"/);
  });

  it("applies preset modes for a CLI --profile flag without a lock", () => {
    const resolved = resolveModulesConfig({
      flags: { profile: "team" },
      env: {},
      orgLock: null,
    });
    expect(resolved.profile).toBe("team");
    expect(resolved.modules.lokahi.mode).toBe("enforce");
    expect(resolved.modules.arniko.enabled).toBe(true);
  });
});

describe("dirgha policy status", () => {
  it("shows the locked profile and profile-implied modes", async () => {
    process.env.DIRGHA_ORG_POLICY = lockFile({
      locked: true,
      profile: "enterprise",
      arniko: { enabled: true },
    });
    const cap = capture();
    let code: number;
    try {
      code = await policySubcommand.run(["status", "--json"], { cwd: process.cwd() });
    } finally {
      cap.restore();
    }
    expect(code).toBe(0);
    const parsed = JSON.parse(cap.text());
    expect(parsed.profile).toBe("enterprise");
    expect(parsed.orgLocked).toBe(true);
    expect(parsed.modules.lokahi.mode).toBe("enforce");
    expect(parsed.modules.arniko.enabled).toBe(true);
  });

  it("exits 1 when a flag tries to downgrade the locked profile", async () => {
    process.env.DIRGHA_ORG_POLICY = lockFile({ locked: true, profile: "enterprise" });
    const cap = capture();
    let code: number;
    try {
      code = await policySubcommand.run(["status", "--profile", "developer"], {
        cwd: process.cwd(),
      });
    } finally {
      cap.restore();
    }
    expect(code).toBe(1);
    expect(cap.text()).toContain('requires profile >= "enterprise"');
  });

  it("honours DIRGHA_PROFILE=enterprise through loadConfig", async () => {
    process.env.DIRGHA_PROFILE = "enterprise";
    const cap = capture();
    let code: number;
    try {
      code = await policySubcommand.run(["status", "--json"], { cwd: process.cwd() });
    } finally {
      cap.restore();
    }
    expect(code).toBe(0);
    const parsed = JSON.parse(cap.text());
    expect(parsed.profile).toBe("enterprise");
    expect(parsed.modules.lokahi.mode).toBe("enforce");
    expect(parsed.modules.arniko.enabled).toBe(true);
  });

  it("honours --profile team through the CLI", async () => {
    const cap = capture();
    let code: number;
    try {
      code = await policySubcommand.run(["status", "--profile", "team"], {
        cwd: process.cwd(),
      });
    } finally {
      cap.restore();
    }
    expect(code).toBe(0);
    expect(cap.text()).toContain("Profile:     team");
    expect(cap.text()).toContain("Lokahi Gate: enforce");
    expect(cap.text()).toContain("Arniko Scan: enabled");
  });
});
