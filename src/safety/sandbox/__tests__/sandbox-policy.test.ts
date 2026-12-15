/**
 * Unit tests for the sandbox policy resolver (src/safety/sandbox/policy.ts).
 *
 * The security properties pinned here:
 *   - default is off (unchanged behaviour) with network denied;
 *   - auto denies network by default and only an explicit allow (option
 *     or DIRGHA_SANDBOX_NETWORK) opens it;
 *   - strict denies network even when an allow is requested above it;
 *   - explicit options beat the environment, which beats the default;
 *   - unrecognised values narrow (unknown mode -> off, the historical
 *     default for legacy callers; unknown network -> denied), never widen;
 *   - a legacy ToolContext carrying only sandboxMode derives the same
 *     network-denied-by-default policy as a modern sandboxPolicy one.
 *
 * Pure resolution logic: nothing is spawned and no adapter binary is
 * probed for real (readiness is exercised with hand-written fakes).
 */

import { describe, expect, it } from "vitest";
import {
  DEFAULT_SANDBOX_POLICY,
  isSandboxEnabled,
  isSandboxMode,
  parseSandboxNetwork,
  policyFromContext,
  resolveSandboxPolicy,
  sandboxReady,
  sandboxRefusal,
} from "../policy.js";
import type { SandboxAdapter } from "../iface.js";

function fakeAdapter(
  platform: SandboxAdapter["platform"],
  available: boolean,
): SandboxAdapter {
  return {
    platform,
    available: async () => available,
    exec: async () => {
      throw new Error("must not be called in policy tests");
    },
  };
}

describe("resolveSandboxPolicy — defaults", () => {
  it("no input and empty env resolves to off with network denied", () => {
    expect(resolveSandboxPolicy({ env: {} })).toEqual({
      mode: "off",
      networkAllowed: false,
    });
    expect(DEFAULT_SANDBOX_POLICY).toEqual({
      mode: "off",
      networkAllowed: false,
    });
  });

  it("auto denies network by default", () => {
    expect(resolveSandboxPolicy({ mode: "auto", env: {} })).toEqual({
      mode: "auto",
      networkAllowed: false,
    });
  });
});

describe("resolveSandboxPolicy — network opt-in", () => {
  it("auto + explicit networkAllowed opens network", () => {
    expect(
      resolveSandboxPolicy({ mode: "auto", networkAllowed: true, env: {} }),
    ).toEqual({ mode: "auto", networkAllowed: true });
  });

  it("auto + explicit networkAllowed=false stays denied", () => {
    expect(
      resolveSandboxPolicy({ mode: "auto", networkAllowed: false, env: {} }),
    ).toEqual({ mode: "auto", networkAllowed: false });
  });

  it("strict overrides an explicit allow — network always denied", () => {
    expect(
      resolveSandboxPolicy({ mode: "strict", networkAllowed: true, env: {} }),
    ).toEqual({ mode: "strict", networkAllowed: false });
  });

  it("off never carries networkAllowed, even if asked", () => {
    expect(
      resolveSandboxPolicy({ mode: "off", networkAllowed: true, env: {} }),
    ).toEqual({ mode: "off", networkAllowed: false });
  });
});

describe("resolveSandboxPolicy — environment layer", () => {
  it("DIRGHA_SANDBOX_MODE selects the mode when no explicit mode is given", () => {
    expect(
      resolveSandboxPolicy({ env: { DIRGHA_SANDBOX_MODE: "strict" } }),
    ).toEqual({ mode: "strict", networkAllowed: false });
    expect(
      resolveSandboxPolicy({ env: { DIRGHA_SANDBOX_MODE: "auto" } }),
    ).toEqual({ mode: "auto", networkAllowed: false });
  });

  it("DIRGHA_SANDBOX_NETWORK=allow opens network in auto mode only", () => {
    expect(
      resolveSandboxPolicy({
        env: { DIRGHA_SANDBOX_MODE: "auto", DIRGHA_SANDBOX_NETWORK: "allow" },
      }),
    ).toEqual({ mode: "auto", networkAllowed: true });
    expect(
      resolveSandboxPolicy({
        env: { DIRGHA_SANDBOX_MODE: "strict", DIRGHA_SANDBOX_NETWORK: "allow" },
      }),
    ).toEqual({ mode: "strict", networkAllowed: false });
  });

  it("explicit options beat the environment in both fields", () => {
    expect(
      resolveSandboxPolicy({
        mode: "off",
        networkAllowed: false,
        env: { DIRGHA_SANDBOX_MODE: "auto", DIRGHA_SANDBOX_NETWORK: "allow" },
      }),
    ).toEqual({ mode: "off", networkAllowed: false });
    expect(
      resolveSandboxPolicy({
        mode: "auto",
        networkAllowed: false,
        env: { DIRGHA_SANDBOX_NETWORK: "allow" },
      }),
    ).toEqual({ mode: "auto", networkAllowed: false });
  });

  it("an unrecognised env mode resolves to off (legacy default)", () => {
    expect(
      resolveSandboxPolicy({ env: { DIRGHA_SANDBOX_MODE: "banana" } }),
    ).toEqual({ mode: "off", networkAllowed: false });
  });

  it("an unrecognised env network value narrows to denied", () => {
    expect(
      resolveSandboxPolicy({
        env: { DIRGHA_SANDBOX_MODE: "auto", DIRGHA_SANDBOX_NETWORK: "maybe" },
      }),
    ).toEqual({ mode: "auto", networkAllowed: false });
  });
});

describe("parseSandboxNetwork", () => {
  it.each(["allow", "ALLOW", "true", "1", "yes"])("%j -> true", (v) => {
    expect(parseSandboxNetwork(v)).toBe(true);
  });
  it.each(["deny", "DENY", "false", "0", "no"])("%j -> false", (v) => {
    expect(parseSandboxNetwork(v)).toBe(false);
  });
  it.each(["", "maybe", "all"])("%j -> undefined (deny default)", (v) => {
    expect(parseSandboxNetwork(v)).toBeUndefined();
  });
  it("undefined and booleans pass through", () => {
    expect(parseSandboxNetwork(undefined)).toBeUndefined();
    expect(parseSandboxNetwork(true)).toBe(true);
    expect(parseSandboxNetwork(false)).toBe(false);
  });
});

describe("isSandboxMode / isSandboxEnabled", () => {
  it("accepts exactly the three modes", () => {
    expect(isSandboxMode("off")).toBe(true);
    expect(isSandboxMode("auto")).toBe(true);
    expect(isSandboxMode("strict")).toBe(true);
    expect(isSandboxMode("AUTO")).toBe(false);
    expect(isSandboxMode(undefined)).toBe(false);
    expect(isSandboxMode("")).toBe(false);
  });

  it("enabled means auto or strict", () => {
    expect(isSandboxEnabled({ mode: "off", networkAllowed: false })).toBe(false);
    expect(isSandboxEnabled({ mode: "auto", networkAllowed: false })).toBe(true);
    expect(isSandboxEnabled({ mode: "strict", networkAllowed: false })).toBe(true);
  });
});

describe("policyFromContext — legacy contexts", () => {
  it("sandboxMode auto without a policy: enabled, network denied", () => {
    expect(policyFromContext({ sandboxMode: "auto" })).toEqual({
      mode: "auto",
      networkAllowed: false,
    });
  });

  it("sandboxMode strict: enabled, network denied", () => {
    expect(policyFromContext({ sandboxMode: "strict" })).toEqual({
      mode: "strict",
      networkAllowed: false,
    });
  });

  it("missing sandboxMode (pre-policy caller): off", () => {
    expect(policyFromContext({})).toEqual({
      mode: "off",
      networkAllowed: false,
    });
    expect(policyFromContext({ sandboxMode: undefined })).toEqual({
      mode: "off",
      networkAllowed: false,
    });
  });

  it("an explicit sandboxPolicy wins over sandboxMode and is normalised", () => {
    expect(
      policyFromContext({
        sandboxMode: "off",
        sandboxPolicy: { mode: "auto", networkAllowed: true },
      }),
    ).toEqual({ mode: "auto", networkAllowed: true });
    // strict normalisation: a carried allow is stripped.
    expect(
      policyFromContext({
        sandboxPolicy: { mode: "strict", networkAllowed: true },
      }),
    ).toEqual({ mode: "strict", networkAllowed: false });
  });
});

describe("sandboxReady", () => {
  it("null/undefined adapter is not ready", async () => {
    await expect(sandboxReady(null)).resolves.toBe(false);
    await expect(sandboxReady(undefined)).resolves.toBe(false);
  });

  it("noop is never ready containment, even though it reports available", async () => {
    await expect(sandboxReady(fakeAdapter("noop", true))).resolves.toBe(false);
  });

  it("a real adapter is ready only when available() says so", async () => {
    await expect(sandboxReady(fakeAdapter("linux-bwrap", true))).resolves.toBe(true);
    await expect(sandboxReady(fakeAdapter("linux-bwrap", false))).resolves.toBe(false);
    await expect(sandboxReady(fakeAdapter("windows", false))).resolves.toBe(false);
  });

  it("a throwing available() is not ready (fail closed)", async () => {
    const broken: SandboxAdapter = {
      platform: "macos",
      available: async () => {
        throw new Error("probe exploded");
      },
      exec: async () => {
        throw new Error("must not be called");
      },
    };
    await expect(sandboxReady(broken)).resolves.toBe(false);
  });
});

describe("sandboxRefusal", () => {
  it("strict keeps its historical prefix and names the detected platform", () => {
    const msg = sandboxRefusal(
      { mode: "strict", networkAllowed: false },
      fakeAdapter("windows", false),
    );
    expect(msg).toContain("Strict sandbox mode refused execution");
    expect(msg).toContain("windows");
    expect(msg).toContain("NOT run");
  });

  it("auto refuses in the same words, with the mode named", () => {
    const msg = sandboxRefusal({ mode: "auto", networkAllowed: false }, null);
    expect(msg).toContain("Sandbox mode refused execution");
    expect(msg).toContain('"auto"');
    expect(msg).toContain("none");
  });
});
