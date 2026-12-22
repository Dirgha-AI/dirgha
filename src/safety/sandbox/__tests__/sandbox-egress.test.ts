/**
 * Egress allowlist policy-layer tests (SECURITY-ARCHITECTURE §8).
 *
 * Covers: policy parsing (valid entries; invalid and wildcard entries fail
 * closed at configuration time), default-deny evaluation, honest per-tier
 * capability reporting (a tier claiming `enforced` must prove it with a
 * probe or lose the claim), narrowing (an allowlist request never widens to
 * unrestricted network on a tier that cannot filter), and capability-matrix
 * serialization. No network is contacted.
 */

import { describe, expect, it } from "vitest";
import {
  EgressPolicyError,
  SANDBOX_EGRESS_MATRIX,
  assertEgressClaimHonest,
  decideEgress,
  egressEnforcementForTier,
  effectiveNetworkAllowed,
  isEgressPolicy,
  parseEgressPolicy,
  planEgress,
} from "../egress.js";
import { SANDBOX_TIERS, type SandboxAdapter, type SandboxTier } from "../iface.js";
import {
  describeSandboxAdapter,
  serializeSandboxCapabilityMatrix,
} from "../capabilities.js";
import { resolveSandboxPolicy } from "../policy.js";
import { buildBwrapArgs } from "../bwrap.js";
import { buildContainerArgv } from "../container.js";
import type { SandboxExecOptions } from "../iface.js";

function baseOpts(overrides: Partial<SandboxExecOptions> = {}): SandboxExecOptions {
  return {
    command: ["/bin/echo", "hi"],
    cwd: "/ws/proj",
    env: { PATH: "/usr/bin:/bin" },
    networkAllowed: false,
    timeoutMs: 5000,
    ...overrides,
  };
}

describe("egress policy parsing", () => {
  it("accepts host, host:port, CIDR and bracketed IPv6 entries", () => {
    const policy = parseEgressPolicy({
      allow: ["api.example.com", "registry.example.com:443", "10.0.0.0/8", "fd00::/8", "[::1]:8443"],
      loopback: "allow",
    });
    expect(policy.defaultDeny).toBe(true);
    expect(policy.permitsEgress).toBe(true);
    expect(policy.allow.map((entry) => entry.value)).toEqual([
      "api.example.com",
      "registry.example.com:443",
      "10.0.0.0/8",
      "fd00::/8",
      "[::1]:8443",
    ]);
    expect(policy.allow.find((entry) => entry.value === "registry.example.com:443")?.port).toBe(443);
    expect(policy.allow.find((entry) => entry.value === "10.0.0.0/8")?.family).toBe(4);
    expect(Object.isFrozen(policy)).toBe(true);
  });

  it("defaults to a strict policy when nothing is configured", () => {
    const policy = parseEgressPolicy(undefined);
    expect(policy).toMatchObject({ defaultDeny: true, allow: [], loopback: "deny", permitsEgress: false });
    expect(decideEgress(policy, { host: "example.com", port: 443 }).allowed).toBe(false);
  });

  it("fails closed on wildcards, URLs, paths, userinfo and bad ports", () => {
    for (const entry of [
      "*",
      "*.example.com",
      "api?.example.com",
      "https://example.com",
      "example.com/health",
      "user@example.com",
      "example.com:0",
      "example.com:70000",
      "example.com:https",
      "example.com:",
      ":443",
      "bad_host.example.com",
      "10.0.0.0/33",
      "10.0.0.0/0",
      "10.0.0.0/8:443",
    ]) {
      expect(() => parseEgressPolicy({ allow: [entry] }), entry).toThrow(EgressPolicyError);
    }
  });

  it("rejects duplicate entries and loopback entries without an explicit allow", () => {
    expect(() => parseEgressPolicy({ allow: ["a.example.com", "a.example.com:443", "a.example.com"] })).toThrow(
      /Duplicate/,
    );
    expect(() => parseEgressPolicy({ allow: ["127.0.0.1:8080"] })).toThrow(/loopback/);
    expect(() => parseEgressPolicy({ allow: [], loopback: "maybe" })).toThrow(/loopback setting/);
    expect(() => parseEgressPolicy({ allow: ["127.0.0.1"], loopback: "allow" })).not.toThrow();
  });

  it("validates at configuration time, not at exec", () => {
    expect(() =>
      resolveSandboxPolicy({ mode: "auto", egress: { allow: ["*.evil.example"] }, env: {} }),
    ).toThrow(EgressPolicyError);
    expect(() =>
      resolveSandboxPolicy({ mode: "auto", env: { DIRGHA_SANDBOX_EGRESS_ALLOW: "https://x" } }),
    ).toThrow(EgressPolicyError);
    expect(() =>
      resolveSandboxPolicy({ mode: "auto", env: { DIRGHA_SANDBOX_EGRESS_LOOPBACK: "sometimes" } }),
    ).toThrow(EgressPolicyError);
  });

  it("carries a validated policy on the resolved sandbox policy", () => {
    const policy = resolveSandboxPolicy({
      mode: "auto",
      networkAllowed: true,
      egress: { allow: ["api.example.com:443"] },
      env: {},
    });
    expect(policy.egress?.permitsEgress).toBe(true);
    expect(policy.mode).toBe("auto");
    expect(isEgressPolicy(policy.egress)).toBe(true);
    // No egress request leaves the historical shape untouched.
    expect(resolveSandboxPolicy({ mode: "auto", networkAllowed: true, env: {} })).toEqual({
      mode: "auto",
      networkAllowed: true,
    });
  });
});

describe("default-deny evaluation", () => {
  const policy = parseEgressPolicy({
    allow: ["api.example.com", "registry.example.com:443", "10.0.0.0/8"],
    loopback: "deny",
  });

  it("allows only matched host/port and CIDR targets", () => {
    expect(decideEgress(policy, { host: "api.example.com", port: 8080 }).allowed).toBe(true);
    expect(decideEgress(policy, { host: "API.Example.com", port: 8080 }).allowed).toBe(true);
    expect(decideEgress(policy, { host: "registry.example.com", port: 443 }).allowed).toBe(true);
    expect(decideEgress(policy, { host: "registry.example.com", port: 444 }).allowed).toBe(false);
    expect(decideEgress(policy, { host: "registry.example.com" }).allowed).toBe(false);
    expect(decideEgress(policy, { host: "10.4.5.6", port: 22 }).allowed).toBe(true);
    expect(decideEgress(policy, { host: "11.4.5.6", port: 22 }).allowed).toBe(false);
  });

  it("denies unmatched hosts, loopback by default and empty targets", () => {
    expect(decideEgress(policy, { host: "evil.example", port: 443 }).allowed).toBe(false);
    expect(decideEgress(policy, { host: "127.0.0.1", port: 80 }).allowed).toBe(false);
    expect(decideEgress(policy, { host: "::1", port: 80 }).allowed).toBe(false);
    expect(decideEgress(policy, { host: "localhost", port: 80 }).allowed).toBe(false);
    expect(decideEgress(policy, { host: "" }).allowed).toBe(false);
    expect(decideEgress(parseEgressPolicy({ loopback: "allow" }), { host: "127.0.0.1" }).allowed).toBe(true);
  });

  it("does not resolve DNS: a listed name does not authorise its addresses", () => {
    expect(decideEgress(policy, { host: "1.2.3.4", port: 443 }).allowed).toBe(false);
  });
});

describe("per-tier honest reporting", () => {
  it("no shipped tier claims allowlist enforcement today", () => {
    for (const tier of SANDBOX_TIERS) {
      const claim = egressEnforcementForTier(tier);
      expect(["enforced", "not-enforced", "unavailable"]).toContain(claim);
      expect(claim).not.toBe("enforced");
      expect(SANDBOX_EGRESS_MATRIX[tier]).toBe(claim);
    }
    expect(SANDBOX_EGRESS_MATRIX.bwrap).toBe("not-enforced");
    expect(SANDBOX_EGRESS_MATRIX.container).toBe("not-enforced");
    expect(SANDBOX_EGRESS_MATRIX.off).toBe("unavailable");
    expect(() => egressEnforcementForTier("microvm" as SandboxTier)).toThrow(/Unknown sandbox tier/);
    // A blank allow list is not an entry: it resolves to the strict default.
    expect(parseEgressPolicy({ allow: "" }).permitsEgress).toBe(false);
  });

  it("refuses an 'enforced' claim that no probe proved (planted liar)", async () => {
    const liar = {
      platform: "linux-bwrap",
      tier: "bwrap",
      available: async () => true,
      egressEnforcement: () => "enforced",
      exec: async () => {
        throw new Error("must not run");
      },
    } as unknown as SandboxAdapter;
    await expect(describeSandboxAdapter(liar)).rejects.toThrow(/claims egress "enforced" but implements no probeEgress/);

    const failedProbe = {
      ...liar,
      probeEgress: async () => false,
    } as unknown as SandboxAdapter;
    await expect(describeSandboxAdapter(failedProbe)).rejects.toThrow(/probe did not prove/);

    const proved = {
      ...liar,
      probeEgress: async () => true,
    } as unknown as SandboxAdapter;
    const described = await describeSandboxAdapter(proved);
    expect(described.egress.enforcement).toBe("enforced");

    expect(() => assertEgressClaimHonest("bwrap", "enforced", undefined)).toThrow(/no egress probe/);
    expect(() => assertEgressClaimHonest("bwrap", "not-enforced", undefined)).not.toThrow();
  });

  it("reports egress in every tier descriptor and serializes the matrix", async () => {
    const snapshot = await serializeSandboxCapabilityMatrix();
    expect(snapshot.schema).toBe("dirgha.sandbox.capabilities.v1");
    for (const tier of SANDBOX_TIERS) {
      expect(snapshot.tiers[tier].tier).toBe(tier);
      expect(snapshot.tiers[tier].egress.enforcement).toBe(SANDBOX_EGRESS_MATRIX[tier]);
      expect(snapshot.tiers[tier].egress.reason.length).toBeGreaterThan(0);
    }
    expect(JSON.parse(JSON.stringify(snapshot))).toEqual(snapshot);
  });
});

describe("narrowing: allowlists never widen network", () => {
  const policy = parseEgressPolicy({ allow: ["api.example.com:443"] });

  it("narrows a network request to deny on a non-filtering tier", () => {
    const plan = planEgress({ tier: "bwrap", networkAllowed: true, policy });
    expect(plan.enforcement).toBe("not-enforced");
    expect(plan.effectiveNetworkAllowed).toBe(false);
    expect(plan.narrowed).toBe(true);
    expect(plan.reason).toMatch(/narrowed to a full deny/);

    const off = planEgress({ tier: "off", networkAllowed: true, policy });
    expect(off.effectiveNetworkAllowed).toBe(false);
    expect(off.enforcement).toBe("unavailable");
    expect(effectiveNetworkAllowed("seatbelt", true, policy)).toBe(false);
    expect(effectiveNetworkAllowed("container", true, policy)).toBe(false);
  });

  it("leaves the network flag unchanged when no policy is supplied", () => {
    const plan = planEgress({ tier: "bwrap", networkAllowed: true });
    expect(plan.narrowed).toBe(false);
    expect(plan.effectiveNetworkAllowed).toBe(true);
  });

  it("keeps --unshare-net when an allowlist is requested with network allowed", () => {
    const args = buildBwrapArgs(baseOpts({ networkAllowed: true, egressPolicy: policy }));
    expect(args).toContain("--unshare-net");
    expect(args).not.toContain("/etc/resolv.conf");

    // Without a policy the existing opt-in behaviour is untouched.
    const optedIn = buildBwrapArgs(baseOpts({ networkAllowed: true }));
    expect(optedIn).not.toContain("--unshare-net");
  });

  it("uses --network none for a container when an allowlist cannot be filtered", () => {
    const argv = buildContainerArgv({
      runtime: "docker",
      image: "img:tag",
      profile: "workspace-write",
      cwd: "/ws/proj",
      networkAllowed: true,
      egressPolicy: policy,
      command: ["/bin/echo", "hi"],
    });
    expect(argv.slice(argv.indexOf("--network"), argv.indexOf("--network") + 2)).toEqual(["--network", "none"]);
  });
});
