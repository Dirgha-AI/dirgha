/**
 * Signed offline policy bundles (G9): sign/verify with Ed25519, expiry,
 * revocation (embedded + external), and partition fail-closed semantics.
 * Also pins the `dirgha policy offline-sign/offline-verify` CLI wiring.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createOfflinePolicyBundle,
  evaluateOfflineAct,
  verifyOfflinePolicyBundle,
} from "../offline-policy.js";
import { generateEd25519Keypair } from "../lokahi-crypto.js";
import { policySubcommand } from "../../cli/subcommands/policy.js";

const T0 = new Date("2026-12-10T12:00:00Z");
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-offline-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function setup(ttlSeconds = 86_400) {
  const issuer = generateEd25519Keypair();
  const bundle = createOfflinePolicyBundle({
    issuer: "acme-policy-authority",
    bundleId: "bundle-2026-12-10-a",
    policyVersion: "policy-v7",
    policy: { default: "deny", allowTools: ["fs_read"] },
    issuerPrivateKeyPem: issuer.privateKeyPem,
    ttlSeconds,
    issuedAt: T0,
  });
  return { issuer, bundle };
}

describe("signed offline policy bundles (G9)", () => {
  it("valid bundle passes at act time, online and partitioned", () => {
    const { issuer, bundle } = setup();
    expect(bundle.signature_algorithm).toBe("RFC8785-Ed25519");
    expect(bundle.alg).toBe("ed25519");
    expect(bundle.signature?.startsWith("ed25519:")).toBe(true);
    expect(bundle.signer_key_fingerprint).toBe(issuer.keyFingerprintSha256);

    const res = verifyOfflinePolicyBundle(bundle, {
      trustedIssuerPublicKeysPem: [issuer.publicKeyPem],
      expectedIssuer: "acme-policy-authority",
      now: new Date("2026-12-10T18:00:00Z"),
    });
    expect(res.usable).toBe(true);
    expect(res.reason).toBe("offline_policy_valid");

    const actPartitioned = evaluateOfflineAct({
      bundle,
      partitioned: true,
      verify: {
        trustedIssuerPublicKeysPem: [issuer.publicKeyPem],
        now: new Date("2026-12-10T18:00:00Z"),
      },
    });
    expect(actPartitioned.allowed).toBe(true);
  });

  it("expired bundle refuses (verify and partitioned act)", () => {
    const { issuer, bundle } = setup(3600); // expires T0+1h
    const res = verifyOfflinePolicyBundle(bundle, {
      trustedIssuerPublicKeysPem: [issuer.publicKeyPem],
      now: new Date("2026-12-10T13:00:01Z"),
    });
    expect(res.usable).toBe(false);
    expect(res.reason).toBe("offline_policy_expired");

    const act = evaluateOfflineAct({
      bundle,
      partitioned: true,
      verify: {
        trustedIssuerPublicKeysPem: [issuer.publicKeyPem],
        now: new Date("2026-12-10T13:00:01Z"),
      },
    });
    expect(act.allowed).toBe(false);
    expect(act.reason).toBe("offline_partition_refused:offline_policy_expired");
  });

  it("revoked bundle refuses: external list and self-revoking bundle", () => {
    const { issuer, bundle } = setup();
    const byBundleId = verifyOfflinePolicyBundle(bundle, {
      trustedIssuerPublicKeysPem: [issuer.publicKeyPem],
      revocationList: ["bundle-2026-12-10-a"],
      now: new Date("2026-12-10T12:30:00Z"),
    });
    expect(byBundleId.usable).toBe(false);
    expect(byBundleId.reason).toBe("offline_policy_revoked");

    const byVersion = verifyOfflinePolicyBundle(bundle, {
      trustedIssuerPublicKeysPem: [issuer.publicKeyPem],
      revocationList: ["policy-v7"],
      now: new Date("2026-12-10T12:30:00Z"),
    });
    expect(byVersion.reason).toBe("offline_policy_revoked");

    // A bundle that names itself revoked refuses even with no external list.
    const selfRevoked = createOfflinePolicyBundle({
      issuer: "acme-policy-authority",
      bundleId: "bundle-dead",
      policyVersion: "policy-v6",
      policy: { default: "deny" },
      issuerPrivateKeyPem: issuer.privateKeyPem,
      ttlSeconds: 86_400,
      issuedAt: T0,
      revocations: ["bundle-dead"],
    });
    const res = verifyOfflinePolicyBundle(selfRevoked, {
      trustedIssuerPublicKeysPem: [issuer.publicKeyPem],
      now: new Date("2026-12-10T12:30:00Z"),
    });
    expect(res.usable).toBe(false);
    expect(res.reason).toBe("offline_policy_revoked");
  });

  it("partition refuses when the bundle is missing/invalid — never silently allows", () => {
    const { issuer } = setup();
    const missing = evaluateOfflineAct({
      bundle: null,
      partitioned: true,
      verify: {
        trustedIssuerPublicKeysPem: [issuer.publicKeyPem],
        now: new Date("2026-12-10T12:30:00Z"),
      },
    });
    expect(missing.allowed).toBe(false);
    expect(missing.reason).toBe("offline_partition_refused:offline_policy_missing");

    // Untrusted issuer key in a partition is still a refusal.
    const { bundle } = setup();
    const stranger = generateEd25519Keypair();
    const untrusted = evaluateOfflineAct({
      bundle,
      partitioned: true,
      verify: {
        trustedIssuerPublicKeysPem: [stranger.publicKeyPem],
        now: new Date("2026-12-10T12:30:00Z"),
      },
    });
    expect(untrusted.allowed).toBe(false);
    expect(untrusted.reason).toContain("offline_partition_refused:offline_policy_signature_invalid");
  });

  it("tampered payload, wrong issuer, and missing revocation list refuse", () => {
    const { issuer, bundle } = setup();
    const tampered = {
      ...bundle,
      policy: { default: "allow", allowTools: ["shell"] },
    };
    const res = verifyOfflinePolicyBundle(tampered, {
      trustedIssuerPublicKeysPem: [issuer.publicKeyPem],
      now: new Date("2026-12-10T12:30:00Z"),
    });
    expect(res.usable).toBe(false);
    expect(res.reason).toContain("offline_policy_signature_invalid");

    const wrongIssuer = verifyOfflinePolicyBundle(bundle, {
      trustedIssuerPublicKeysPem: [issuer.publicKeyPem],
      expectedIssuer: "other-authority",
      now: new Date("2026-12-10T12:30:00Z"),
    });
    expect(wrongIssuer.reason).toBe("offline_policy_issuer_mismatch");

    const noList = verifyOfflinePolicyBundle(bundle, {
      trustedIssuerPublicKeysPem: [issuer.publicKeyPem],
      requireRevocationList: true,
      now: new Date("2026-12-10T12:30:00Z"),
    });
    expect(noList.usable).toBe(false);
    expect(noList.reason).toBe("revocation_list_unavailable");

    const noTrust = verifyOfflinePolicyBundle(bundle, {
      trustedIssuerPublicKeysPem: [],
      now: new Date("2026-12-10T12:30:00Z"),
    });
    expect(noTrust.reason).toBe("no_trusted_issuer_configured");
  });

  it("not-yet-valid and malformed bundles refuse", () => {
    const { issuer, bundle } = setup();
    const early = verifyOfflinePolicyBundle(bundle, {
      trustedIssuerPublicKeysPem: [issuer.publicKeyPem],
      now: new Date("2026-12-10T11:00:00Z"),
    });
    expect(early.reason).toBe("offline_policy_not_yet_valid");

    const malformed = verifyOfflinePolicyBundle(
      { ...bundle, expiresAt: "not-a-date" },
      {
        trustedIssuerPublicKeysPem: [issuer.publicKeyPem],
        now: new Date("2026-12-10T12:30:00Z"),
      },
    );
    expect(malformed.usable).toBe(false);
    expect(malformed.reason).toBe("offline_policy_malformed_validity_window");

    const wrongVersion = verifyOfflinePolicyBundle(
      { ...bundle, bundleVersion: "dirgha.offline-policy.v999" as never },
      {
        trustedIssuerPublicKeysPem: [issuer.publicKeyPem],
        now: new Date("2026-12-10T12:30:00Z"),
      },
    );
    expect(wrongVersion.reason).toBe("offline_policy_unsupported_version");
  });

  it("refuses issuance of a bundle that could never verify", () => {
    const issuer = generateEd25519Keypair();
    expect(() =>
      createOfflinePolicyBundle({
        issuer: "",
        bundleId: "b",
        policyVersion: "v1",
        policy: {},
        issuerPrivateKeyPem: issuer.privateKeyPem,
      }),
    ).toThrow(/issuer/);
    expect(() =>
      createOfflinePolicyBundle({
        issuer: "i",
        bundleId: "b",
        policyVersion: "v1",
        policy: {},
        issuerPrivateKeyPem: issuer.privateKeyPem,
        ttlSeconds: 0,
      }),
    ).toThrow(/ttlSeconds/);
  });

  it("CLI: offline-sign then offline-verify round-trips; revoked verify exits 1", async () => {
    const dir = makeTempDir();
    const issuer = generateEd25519Keypair();
    const privPath = join(dir, "issuer.private.pem");
    const pubPath = join(dir, "issuer.public.pem");
    const policyPath = join(dir, "policy.json");
    const bundlePath = join(dir, "bundle.json");
    writeFileSync(privPath, issuer.privateKeyPem, "utf8");
    writeFileSync(pubPath, issuer.publicKeyPem, "utf8");
    writeFileSync(policyPath, JSON.stringify({ default: "deny", allowTools: ["fs_read"] }), "utf8");

    const signCode = await policySubcommand.run(
      [
        "offline-sign",
        `--key=${privPath}`,
        "--issuer=acme-policy-authority",
        "--bundle-id=bundle-cli-1",
        "--policy-version=policy-v1",
        `--policy=${policyPath}`,
        "--ttl=86400",
        "--revoke=bundle-old-0",
        `--out=${bundlePath}`,
        "--json",
      ],
      { cwd: dir },
    );
    expect(signCode).toBe(0);
    const bundle = JSON.parse(readFileSync(bundlePath, "utf8")) as {
      bundleId: string;
      revocations: string[];
    };
    expect(bundle.bundleId).toBe("bundle-cli-1");
    expect(bundle.revocations).toEqual(["bundle-old-0"]);

    const okCode = await policySubcommand.run(
      ["offline-verify", bundlePath, `--pubkey=${pubPath}`, "--json"],
      { cwd: dir },
    );
    expect(okCode).toBe(0);

    const revokedCode = await policySubcommand.run(
      [
        "offline-verify",
        bundlePath,
        `--pubkey=${pubPath}`,
        "--revoke=bundle-cli-1",
        "--json",
      ],
      { cwd: dir },
    );
    expect(revokedCode).toBe(1);

    const noListCode = await policySubcommand.run(
      [
        "offline-verify",
        bundlePath,
        `--pubkey=${pubPath}`,
        "--require-revocation-list",
        "--json",
      ],
      { cwd: dir },
    );
    expect(noListCode).toBe(1);
  });
});
