import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createSpendKeyFile,
  loadOrCreateSpendKey,
  readPublicKeyPem,
  readSpendKeyFile,
  signerFromKeyFile,
  spendKeyPathForDb,
  type SpendKeyFile,
} from "../keyfile.js";
import { SpendValidationError } from "../types.js";

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dirgha-spend-keyfile-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (dirs.length > 0) {
    await rm(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("spend key file", () => {
  it("creates a versioned Ed25519 key pair with a custom kid", () => {
    const key = createSpendKeyFile("spend-key-7");
    expect(key.version).toBe(1);
    expect(key.kid).toBe("spend-key-7");
    expect(key.publicKeyPem).toContain("BEGIN PUBLIC KEY");
    expect(key.privateKeyPem).toContain("BEGIN PRIVATE KEY");
    expect(key.publicKeyPem).not.toBe(key.privateKeyPem);
  });

  it("defaults the kid and refuses an empty kid", () => {
    expect(createSpendKeyFile().kid).toBe("spend-key-1");
    expect(() => createSpendKeyFile("")).toThrow(SpendValidationError);
    try {
      createSpendKeyFile("   ");
      throw new Error("expected validation failure");
    } catch (error) {
      expect(error).toBeInstanceOf(SpendValidationError);
      expect((error as SpendValidationError).code).toBe("INVALID_KID");
    }
  });

  it("places the key file beside the ledger database", () => {
    expect(spendKeyPathForDb("data/spend/ledger.db")).toBe(
      join(process.cwd(), "data/spend/ledger.db.key.json"),
    );
  });

  it("maps a key file onto the signer shape without adding fields", () => {
    const key = createSpendKeyFile("signer-1");
    expect(signerFromKeyFile(key)).toEqual({
      privateKeyPem: key.privateKeyPem,
      kid: key.kid,
      publicKeyPem: key.publicKeyPem,
    });
  });

  it("creates a 0600 key file once and reloads the same key afterwards", async () => {
    const dir = await tempDir();
    const path = join(dir, "nested", "ledger.db.key.json");
    const created = await loadOrCreateSpendKey(path, "ledger-key");
    expect(created.created).toBe(true);
    expect(created.path).toBe(path);
    expect(created.key.kid).toBe("ledger-key");

    const fileStat = await stat(path);
    expect(fileStat.mode & 0o777).toBe(0o600);
    const onDisk = JSON.parse(await readFile(path, "utf8")) as SpendKeyFile;
    expect(onDisk.version).toBe(1);
    expect(onDisk.privateKeyPem).toBe(created.key.privateKeyPem);

    const loaded = await loadOrCreateSpendKey(path, "ignored-kid");
    expect(loaded.created).toBe(false);
    expect(loaded.key).toEqual(created.key);
  });

  it("derives the public key when a key file only carries the private half", async () => {
    const dir = await tempDir();
    const path = join(dir, "key.json");
    const full = createSpendKeyFile("derived-1");
    await writeFile(
      path,
      JSON.stringify({ version: 1, kid: full.kid, privateKeyPem: full.privateKeyPem }),
      "utf8",
    );
    const loaded = await readSpendKeyFile(path);
    expect(loaded.publicKeyPem).toBe(full.publicKeyPem);
    expect(loaded.version).toBe(1);
  });

  it("reports a missing key file with KEY_FILE_MISSING", async () => {
    const dir = await tempDir();
    await expect(readSpendKeyFile(join(dir, "absent.json"))).rejects.toMatchObject({
      code: "KEY_FILE_MISSING",
    });
  });

  it("rejects malformed key files with INVALID_KEY_FILE", async () => {
    const dir = await tempDir();
    const cases: Array<[string, string]> = [
      ["not-json.json", "{not json"],
      ["array.json", "[]"],
      ["no-private.json", JSON.stringify({ version: 1, kid: "k" })],
      [
        "bad-private.json",
        JSON.stringify({
          version: 1,
          kid: "k",
          privateKeyPem: ["-----BEGIN", "PRIVATE", "KEY-----", "AAAA", "-----END", "PRIVATE", "KEY-----"].join("\n"),
        }),
      ],
    ];
    for (const [name, body] of cases) {
      const path = join(dir, name);
      await writeFile(path, body, "utf8");
      await expect(readSpendKeyFile(path)).rejects.toMatchObject({ code: "INVALID_KEY_FILE" });
    }
  });

  it("reads an offline public key from JSON or PEM and rejects other files", async () => {
    const dir = await tempDir();
    const key = createSpendKeyFile("public-1");
    const jsonPath = join(dir, "key.json");
    await writeFile(jsonPath, JSON.stringify(key, null, 2), "utf8");
    expect(await readPublicKeyPem(jsonPath)).toBe(key.publicKeyPem);

    const pemPath = join(dir, "public.pem");
    await writeFile(pemPath, `${key.publicKeyPem}\n`, "utf8");
    expect(await readPublicKeyPem(pemPath)).toBe(`${key.publicKeyPem}\n`);

    const missing = join(dir, "missing.pem");
    await expect(readPublicKeyPem(missing)).rejects.toMatchObject({ code: "PUBLIC_KEY_MISSING" });

    const junkPath = join(dir, "junk.pem");
    await writeFile(junkPath, "not a key\n", "utf8");
    await expect(readPublicKeyPem(junkPath)).rejects.toMatchObject({ code: "INVALID_PUBLIC_KEY" });

    const badJsonPath = join(dir, "bad.json");
    await writeFile(badJsonPath, "{oops", "utf8");
    await expect(readPublicKeyPem(badJsonPath)).rejects.toMatchObject({ code: "INVALID_PUBLIC_KEY" });

    const noPublicPath = join(dir, "no-public.json");
    await writeFile(noPublicPath, JSON.stringify({ kid: "x" }), "utf8");
    await expect(readPublicKeyPem(noPublicPath)).rejects.toMatchObject({ code: "INVALID_PUBLIC_KEY" });
  });
});
