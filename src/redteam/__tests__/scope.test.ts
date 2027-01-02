/**
 * Offline tests for the signed red-team scope gate and scope ledger.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  toPrivateKeyObject,
  toPublicKeyObject,
  type CryptoKeyInput,
} from "../../receipts/index.js";
import {
  SIGNED_REDTEAM_SCOPE_SCHEMA,
  appendScopeLedgerEntry,
  createRedTeamScope,
  parseLoopbackOrigin,
  signRedTeamScope,
  targetInScope,
  validateScopeTarget,
  verifyRedTeamScope,
  verifyScopeLedger,
  type RedTeamScope,
  type ScopeTarget,
  type SignedRedTeamScope,
} from "../scope.js";

const SEED = Buffer.alloc(32, 0x22);
const OTHER_SEED = Buffer.alloc(32, 0x33);
const privateKey = toPrivateKeyObject(SEED);
const publicKey = toPublicKeyObject(privateKey);
const otherPublicKey = toPublicKeyObject(toPrivateKeyObject(OTHER_SEED));
const KEY_ID = "redteam-scope-test";
const NONCE = "0123456789abcdef0123456789abcdef";

const NOW = new Date("2026-12-22T10:00:00Z");
const ISSUED_AT = "2026-12-22T09:00:00Z";
const EXPIRES_AT = "2026-12-22T11:00:00Z";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-redteam-scope-"));
  tempDirs.push(dir);
  return dir;
}

function makeScope(
  overrides: Partial<{
    issuedAt: string;
    expiresAt: string;
    caps: RedTeamScope["caps"];
    targets: ScopeTarget[];
  }> = {},
): RedTeamScope {
  return createRedTeamScope({
    issuedAt: overrides.issuedAt ?? ISSUED_AT,
    expiresAt: overrides.expiresAt ?? EXPIRES_AT,
    caps: overrides.caps ?? { iterations: 64, spend_usd: 5 },
    targets: overrides.targets ?? [
      { kind: "loopback_url", origin: "http://127.0.0.1:43123" },
      { kind: "owned_path", path: "/tmp/opencode/redteam-owned" },
      { kind: "sandbox_fixture", id: "appsec-fixture-api" },
    ],
  });
}

let nonceSeq = 0;

// Every signed scope gets its own nonce: a ledger rejects a duplicate nonce
// (replay_detected), and each fixture scope is a distinct receipt.
function sign(
  scope: RedTeamScope = makeScope(),
  key: CryptoKeyInput = privateKey,
): SignedRedTeamScope {
  nonceSeq += 1;
  const suffix = String(nonceSeq).padStart(4, "0");
  const nonce = `${NONCE.slice(0, NONCE.length - suffix.length)}${suffix}`;
  return signRedTeamScope(scope, key, { keyId: KEY_ID, nonce, issuedAt: ISSUED_AT });
}

describe("scope targets", () => {
  it("normalizes loopback origins and refuses everything non-loopback", () => {
    expect(parseLoopbackOrigin("http://127.0.0.1:8080")).toEqual({
      ok: true,
      origin: "http://127.0.0.1:8080",
    });
    expect(parseLoopbackOrigin("http://localhost:3000/")).toEqual({
      ok: true,
      origin: "http://localhost:3000",
    });
    expect(parseLoopbackOrigin("http://[::1]:9000")).toEqual({
      ok: true,
      origin: "http://[::1]:9000",
    });
    for (const refused of [
      "http://8.8.8.8",
      "http://192.168.1.10:8080",
      "https://example.com",
      "https://staging.example.test",
      "http://localhost.evil.test",
      "http://user:pass@127.0.0.1:8080",
      "http://127.0.0.1:8080/admin",
      "ftp://127.0.0.1",
    ]) {
      expect(parseLoopbackOrigin(refused).ok, refused).toBe(false);
    }
  });

  it("validates each target kind and refuses malformed entries", () => {
    expect(validateScopeTarget({ kind: "owned_path", path: "/tmp/owned" }).ok).toBe(true);
    expect(validateScopeTarget({ kind: "owned_path", path: "relative/path" }).ok).toBe(false);
    expect(validateScopeTarget({ kind: "sandbox_fixture", id: "appsec-fixture-api" }).ok).toBe(
      true,
    );
    expect(validateScopeTarget({ kind: "sandbox_fixture", id: "../escape" }).ok).toBe(false);
    expect(validateScopeTarget({ kind: "public_url", origin: "https://example.com" }).ok).toBe(
      false,
    );
  });

  it("matches targets by origin, path containment and fixture id", () => {
    const scope = makeScope();
    expect(
      targetInScope(scope, { kind: "loopback_url", origin: "http://127.0.0.1:43123/" }).ok,
    ).toBe(true);
    expect(
      targetInScope(scope, { kind: "owned_path", path: "/tmp/opencode/redteam-owned/sub/file" })
        .ok,
    ).toBe(true);
    expect(targetInScope(scope, { kind: "sandbox_fixture", id: "appsec-fixture-api" }).ok).toBe(
      true,
    );
    expect(
      targetInScope(scope, { kind: "loopback_url", origin: "http://127.0.0.1:43124" }).ok,
    ).toBe(false);
    expect(
      targetInScope(scope, { kind: "owned_path", path: "/tmp/opencode/other" }).ok,
    ).toBe(false);
    expect(targetInScope(scope, { kind: "sandbox_entry", id: "x" } as unknown as ScopeTarget).ok).toBe(
      false,
    );
  });
});

describe("signed scope verification", () => {
  it("verifies a signed scope offline and returns its receipt digest", () => {
    const signed = sign();
    const result = verifyRedTeamScope(signed, { publicKey, now: NOW });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.scope.scope_id).toBe(signed.scope.scope_id);
    expect(result.receiptSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("matches a requested target inside the scope and refuses one outside", () => {
    const signed = sign();
    expect(
      verifyRedTeamScope(signed, {
        publicKey,
        now: NOW,
        target: { kind: "loopback_url", origin: "http://127.0.0.1:43123" },
      }).ok,
    ).toBe(true);
    const outside = verifyRedTeamScope(signed, {
      publicKey,
      now: NOW,
      target: { kind: "loopback_url", origin: "http://127.0.0.1:55555" },
    });
    expect(outside).toEqual({ ok: false, reason: "target_out_of_scope" });
  });

  it("fails closed when unsigned", () => {
    const scope = makeScope();
    expect(
      verifyRedTeamScope(
        { schema: SIGNED_REDTEAM_SCOPE_SCHEMA, scope, receipt: null },
        { publicKey, now: NOW },
      ),
    ).toEqual({ ok: false, reason: "scope_unsigned" });
    expect(verifyRedTeamScope(scope, { publicKey, now: NOW }).ok).toBe(false);
    expect(verifyRedTeamScope(null, { publicKey, now: NOW }).ok).toBe(false);
  });

  it("fails closed when tampered after signing", () => {
    const signed = sign();
    const tampered: SignedRedTeamScope = {
      ...signed,
      scope: {
        ...signed.scope,
        caps: { ...signed.scope.caps, iterations: 10_000 },
      },
    };
    expect(verifyRedTeamScope(tampered, { publicKey, now: NOW }).ok).toBe(false);

    const receiptTampered: SignedRedTeamScope = {
      ...signed,
      receipt: {
        ...signed.receipt,
        payload: { ...signed.receipt.payload, expires_at: "2030-01-01T00:00:00Z" },
      },
    };
    const result = verifyRedTeamScope(receiptTampered, { publicKey, now: NOW });
    expect(result.ok).toBe(false);
  });

  it("fails closed with the wrong key or no key material", () => {
    const signed = sign();
    expect(verifyRedTeamScope(signed, { publicKey: otherPublicKey, now: NOW }).ok).toBe(false);
    expect(verifyRedTeamScope(signed, { now: NOW }).ok).toBe(false);
  });

  it("fails closed when expired or not yet valid", () => {
    const signed = sign();
    expect(
      verifyRedTeamScope(signed, {
        publicKey,
        now: new Date("2026-12-22T11:00:01Z"),
      }),
    ).toEqual({ ok: false, reason: "scope_expired" });
    expect(
      verifyRedTeamScope(signed, {
        publicKey,
        now: new Date("2026-12-22T08:00:00Z"),
      }),
    ).toEqual({ ok: false, reason: "scope_not_yet_valid" });
  });

  it("fails closed when usage exceeds the signed caps", () => {
    const signed = sign();
    expect(
      verifyRedTeamScope(signed, {
        publicKey,
        now: NOW,
        usage: { iterations: 65 },
      }),
    ).toEqual({ ok: false, reason: "scope_iteration_cap_exceeded" });
    expect(
      verifyRedTeamScope(signed, {
        publicKey,
        now: NOW,
        usage: { spendUsd: 5.01 },
      }),
    ).toEqual({ ok: false, reason: "scope_spend_cap_exceeded" });
    expect(
      verifyRedTeamScope(signed, {
        publicKey,
        now: NOW,
        usage: { iterations: 64, spendUsd: 5 },
      }).ok,
    ).toBe(true);
  });

  it("never accepts a signed document that names a public IP or third-party domain", () => {
    const base = makeScope();
    for (const bad of [
      { kind: "loopback_url", origin: "http://8.8.8.8" } as ScopeTarget,
      { kind: "loopback_url", origin: "https://example.com" } as ScopeTarget,
    ]) {
      const mutated: RedTeamScope = { ...base, targets: [bad] };
      const signed = sign(mutated);
      const result = verifyRedTeamScope(signed, { publicKey, now: NOW });
      expect(result.ok, bad.kind).toBe(false);
      if (!result.ok) expect(result.reason).toBe("target_not_loopback");
    }
  });

  it("refuses to construct a scope with a non-loopback URL target", () => {
    expect(() =>
      makeScope({ targets: [{ kind: "loopback_url", origin: "https://example.com" }] }),
    ).toThrow(/invalid scope target/);
    expect(() =>
      makeScope({ targets: [{ kind: "loopback_url", origin: "http://10.0.0.5:80" }] }),
    ).toThrow(/invalid scope target/);
  });

  it("refuses a scope id that does not match its content", () => {
    const signed = sign();
    const forged = {
      ...signed,
      scope: { ...signed.scope, scope_id: "redteam-scope:000000000000000000000000" },
    };
    expect(verifyRedTeamScope(forged, { publicKey, now: NOW })).toEqual({
      ok: false,
      reason: "scope_id_mismatch",
    });
  });
});

describe("scope ledger", () => {
  it("appends signed scopes to a hash-chained ledger and verifies offline", async () => {
    const ledgerPath = join(tempDir(), "scope-ledger.jsonl");
    const first = await appendScopeLedgerEntry({ ledgerPath, signedScope: sign(), publicKey });
    const secondScope = makeScope({
      targets: [{ kind: "sandbox_fixture", id: "appsec-fixture-api" }],
    });
    const second = await appendScopeLedgerEntry({
      ledgerPath,
      signedScope: sign(secondScope),
      publicKey,
    });
    expect(first.seq).toBe(0);
    expect(second.seq).toBe(1);
    expect(first.entryHash).toMatch(/^[0-9a-f]{64}$/);

    const verified = await verifyScopeLedger(ledgerPath, { publicKey, now: NOW });
    expect(verified.ok).toBe(true);
    expect(verified.entries).toBe(2);
    expect(verified.headHash).toBe(second.entryHash);
  });

  it("detects a tampered ledger line", async () => {
    const ledgerPath = join(tempDir(), "scope-ledger.jsonl");
    await appendScopeLedgerEntry({ ledgerPath, signedScope: sign(), publicKey });
    await appendScopeLedgerEntry({
      ledgerPath,
      signedScope: sign(makeScope({ targets: [{ kind: "sandbox_fixture", id: "other" }] })),
      publicKey,
    });
    const lines = readFileSync(ledgerPath, "utf8").trim().split("\n");
    const entry = JSON.parse(lines[0]!);
    entry.receipt.payload.expires_at = "2030-01-01T00:00:00Z";
    writeFileSync(ledgerPath, `${JSON.stringify(entry)}\n${lines[1]}\n`, "utf8");
    const verified = await verifyScopeLedger(ledgerPath, { publicKey, now: NOW });
    expect(verified.ok).toBe(false);
    expect(verified.errors.length).toBeGreaterThan(0);
  });

  it("fails closed on a missing ledger and refuses to extend a corrupt one", async () => {
    const ledgerPath = join(tempDir(), "scope-ledger.jsonl");
    expect((await verifyScopeLedger(ledgerPath)).ok).toBe(false);
    expect((await verifyScopeLedger(ledgerPath, { allowMissing: true })).ok).toBe(true);

    writeFileSync(ledgerPath, "not json\n", "utf8");
    await expect(
      appendScopeLedgerEntry({ ledgerPath, signedScope: sign() }),
    ).rejects.toThrow(/unreadable/);
  });
});
