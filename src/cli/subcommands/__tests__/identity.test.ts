import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { identitySubcommand } from "../identity.js";

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  const so = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const se = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  return {
    text: () => out.join(""),
    errText: () => err.join(""),
    restore() {
      so.mockRestore();
      se.mockRestore();
    },
  };
}

async function runJson(argv: string[]): Promise<{ code: number; env: any; out: string; err: string }> {
  const cap = capture();
  let code: number;
  try {
    code = await identitySubcommand.run([...argv, "--json"], { cwd: "." });
  } finally {
    cap.restore();
  }
  const lines = cap.text().split("\n").filter((line) => line.trim() !== "");
  expect(lines, `expected one JSON line, got: ${cap.text()}`).toHaveLength(1);
  return { code, env: JSON.parse(lines[0]!), out: cap.text(), err: cap.errText() };
}

let identityDir = "";
let savedEnv: string | undefined;

beforeEach(() => {
  savedEnv = process.env.DIRGHA_IDENTITY_DIR;
  identityDir = mkdtempSync(join(tmpdir(), "dirgha-identity-cli-"));
  process.env.DIRGHA_IDENTITY_DIR = identityDir;
});

afterEach(() => {
  if (savedEnv === undefined) delete process.env.DIRGHA_IDENTITY_DIR;
  else process.env.DIRGHA_IDENTITY_DIR = savedEnv;
  rmSync(identityDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("dirgha identity CLI", () => {
  it("--help prints usage and exits 0 without touching state", async () => {
    const cap = capture();
    let code: number;
    try {
      code = await identitySubcommand.run(["--help"], { cwd: "." });
    } finally {
      cap.restore();
    }
    expect(code).toBe(0);
    expect(cap.text()).toContain("usage: dirgha identity");
    expect(existsSync(join(identityDir, "trust-store.json"))).toBe(false);
  });

  it("reports an honest absent state and unavailable attestation", async () => {
    const show = await runJson(["show"]);
    expect(show.code).toBe(0);
    expect(show.env.ok).toBe(true);
    expect(show.env.data).toMatchObject({ present: false, state: "absent" });
    expect(show.env.data.attestation).toMatchObject({
      available: false,
      provider: null,
      reason: "no_provider",
    });
    const list = await runJson(["list"]);
    expect(list.env.data).toMatchObject({ count: 0, active: 0, retired: 0, revoked: 0 });
  });

  it.skipIf(process.getuid?.() === 0)(
    "fails loudly instead of reporting an empty store when the identity directory is unreadable",
    async () => {
      const created = await runJson(["create"]);
      expect(created.code).toBe(0);
      chmodSync(identityDir, 0o000);
      try {
        const listed = await runJson(["list"]);
        expect(listed.code).toBe(1);
        expect(listed.env.ok).toBe(false);
        expect(listed.env.error.message).toContain("EACCES");
      } finally {
        chmodSync(identityDir, 0o700);
      }
    },
  );

  it("round-trips create, show, list, verify, rotate, revoke and attest", async () => {
    const created = await runJson(["create"]);
    expect(created.code).toBe(0);
    expect(created.env.ok).toBe(true);
    expect(created.env.data).toMatchObject({ created: true, status: "active" });
    expect(created.env.data.did).toMatch(/^did:key:z6Mk/);
    expect(created.env.data.key_id).toMatch(/^ed25519-/);
    expect(created.env.data.document.signature.value).toMatch(/^ed25519:/);
    expect(created.env.data.attestation).toMatchObject({ available: false, reason: "no_provider" });

    const keyId = created.env.data.key_id as string;
    const did = created.env.data.did as string;
    const privateFile = JSON.parse(
      readFileSync(join(identityDir, "private-keys.json"), "utf8"),
    ) as { keys: Record<string, { private_key: string }> };
    const seedBase64 = privateFile.keys[keyId]!.private_key;
    expect(seedBase64.length).toBeGreaterThan(20);
    // create --json must never print private seed material.
    expect(created.out).not.toContain(seedBase64);

    const shown = await runJson(["show"]);
    expect(shown.env.data).toMatchObject({
      present: true,
      state: "active",
      key_id: keyId,
      did,
      status: "active",
    });
    expect(shown.env.data.document.id).toBe(did);

    const listed = await runJson(["list"]);
    expect(listed.env.data).toMatchObject({ count: 1, active: 1, retired: 0, revoked: 0 });
    expect(listed.env.data.keys[0]).toMatchObject({ key_id: keyId, did, status: "active" });

    const verified = await runJson(["verify"]);
    expect(verified.code).toBe(0);
    expect(verified.env.ok).toBe(true);
    expect(verified.env.data).toMatchObject({ ok: true, trust: "trusted", keyId, did });

    const attested = await runJson(["attest"]);
    expect(attested.code).toBe(0);
    expect(attested.env.data).toMatchObject({
      key_id: keyId,
      available: false,
      provider: null,
      reason: "no_provider",
    });

    const rotated = await runJson(["rotate", "--reason", "scheduled"]);
    expect(rotated.code).toBe(0);
    expect(rotated.env.data).toMatchObject({ rotated: true });
    expect(rotated.env.data.from).toMatchObject({
      key_id: keyId,
      status: "retired",
      rotated_to: rotated.env.data.to.key_id,
    });
    expect(rotated.env.data.to).toMatchObject({
      status: "active",
      rotated_from: keyId,
    });
    expect(rotated.env.data.record).toMatchObject({
      from_key_id: keyId,
      to_key_id: rotated.env.data.to.key_id,
      reason: "scheduled",
    });

    // The old document no longer verifies against the trust store (retired).
    const oldVerify = await runJson(["verify", "--key-id", keyId]);
    expect(oldVerify.code).toBe(1);
    expect(oldVerify.env.ok).toBe(true);
    expect(oldVerify.env.data.ok).toBe(false);
    expect(oldVerify.env.data.errors).toContain("trust_store_key_retired");

    // The successor document verifies.
    const newVerify = await runJson(["verify"]);
    expect(newVerify.code).toBe(0);
    expect(newVerify.env.data).toMatchObject({ ok: true, trust: "trusted" });

    const newKeyId = rotated.env.data.to.key_id as string;
    const revoked = await runJson(["revoke", newKeyId, "--reason", "compromised"]);
    expect(revoked.code).toBe(0);
    expect(revoked.env.data.revoked).toBe(true);
    expect(revoked.env.data.key).toMatchObject({
      key_id: newKeyId,
      status: "revoked",
      revocation_reason: "compromised",
    });
    const revokedVerify = await runJson(["verify", "--key-id", newKeyId]);
    expect(revokedVerify.code).toBe(1);
    expect(revokedVerify.env.data.ok).toBe(false);
    expect(revokedVerify.env.data.errors).toContain("trust_store_key_revoked");
    const repeatRevoke = await runJson(["revoke", newKeyId]);
    expect(repeatRevoke.code).toBe(1);
    expect(repeatRevoke.env).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
  });

  it("rejects a tampered identity document offline", async () => {
    const created = await runJson(["create"]);
    const document = created.env.data.document;
    const tampered = {
      ...document,
      claims: { elevated: true },
    };
    const path = join(identityDir, "tampered.json");
    writeFileSync(path, JSON.stringify(tampered));
    const result = await runJson(["verify", "--file", path]);
    expect(result.code).toBe(1);
    expect(result.env.ok).toBe(true);
    expect(result.env.data.ok).toBe(false);
    expect(result.env.data.errors).toContain("signature_invalid");
  });

  it("exports public and private bundles and imports into a fresh store", async () => {
    const created = await runJson(["create"]);
    const keyId = created.env.data.key_id as string;

    const publicExport = await runJson(["export"]);
    expect(publicExport.code).toBe(0);
    expect(publicExport.env.data.key).toMatchObject({
      schema: "dirgha.identity.key/v1",
      key_id: keyId,
    });
    expect(publicExport.env.data.key.private_key).toBeUndefined();

    const privateExport = await runJson(["export", "--private"]);
    expect(privateExport.code).toBe(0);
    expect(privateExport.env.data.key.private_key).toBeTypeOf("string");
    expect(privateExport.err).toContain("warning");

    const bundlePath = join(identityDir, "bundle.json");
    writeFileSync(bundlePath, JSON.stringify(privateExport.env.data.key));
    const doc = created.env.data.document;
    const docPath = join(identityDir, "document.json");
    writeFileSync(docPath, JSON.stringify(doc));

    // Fresh store directory for import round-trip.
    const freshDir = mkdtempSync(join(tmpdir(), "dirgha-identity-import-"));
    try {
      process.env.DIRGHA_IDENTITY_DIR = freshDir;
      const imported = await runJson(["import", "--file", bundlePath]);
      expect(imported.code).toBe(0);
      expect(imported.env.data).toMatchObject({
        imported: true,
        key_id: keyId,
        has_private_key: true,
      });
      const verified = await runJson(["verify"]);
      expect(verified.code).toBe(0);
      expect(verified.env.data).toMatchObject({ ok: true, trust: "trusted", keyId });

      // Import an external signed document (public-only) into another store.
      const publicDir = mkdtempSync(join(tmpdir(), "dirgha-identity-public-"));
      try {
        process.env.DIRGHA_IDENTITY_DIR = publicDir;
        const importedPublic = await runJson(["import", "--file", docPath]);
        // A bare identity document is not a key bundle; wrap it explicitly.
        expect(importedPublic.code).not.toBe(0);
        const wrappedPath = join(publicDir, "wrapped.json");
        writeFileSync(wrappedPath, JSON.stringify({ identity_document: doc }));
        const wrapped = await runJson(["import", "--file", wrappedPath]);
        expect(wrapped.code).toBe(0);
        expect(wrapped.env.data).toMatchObject({
          imported: true,
          key_id: keyId,
          has_private_key: false,
        });
        const wrappedVerify = await runJson(["verify"]);
        expect(wrappedVerify.code).toBe(0);
        expect(wrappedVerify.env.data).toMatchObject({ ok: true, trust: "trusted" });
      } finally {
        rmSync(publicDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(freshDir, { recursive: true, force: true });
    }
  });

  it("revoke --all revokes every active key and unknown selectors fail cleanly", async () => {
    await runJson(["create"]);
    await runJson(["rotate"]);
    const all = await runJson(["revoke", "--all", "--reason", "decommissioned"]);
    expect(all.code).toBe(0);
    expect(all.env.data.count).toBe(1);
    const listed = await runJson(["list"]);
    expect(listed.env.data).toMatchObject({ count: 2, active: 0, retired: 1, revoked: 1 });
    const missing = await runJson(["revoke", "does-not-exist"]);
    expect(missing.code).toBe(1);
    expect(missing.env).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
  });
});
