#!/usr/bin/env node
/**
 * Generate the Ed25519 minisign keypair the desktop updater verifies with.
 *
 * Free by design: no certificate authority, no paid service. The private key
 * never enters the repository — it is written outside it (default: a directory
 * under the user's home) and installed as the repository secrets
 * `TAURI_SIGNING_PRIVATE_KEY` (the env file this script writes) and
 * `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` (empty for an unencrypted key). Only the
 * public key is committed, at `desktop/src-tauri/updater.pubkey`.
 *
 *   node desktop/scripts/generate-updater-key.mjs --private-key-dir ~/.tauri
 *
 * Rotating the key means re-running this and committing the new public key; a
 * release signed with the previous key then fails verification and is refused,
 * which is the intended fail-closed behaviour.
 */

import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { formatKeyId, generateKeyPair } from "./updater-signature.mjs";

const desktopRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const repoRoot = resolve(desktopRoot, "..");

function parseArgs(argv) {
  const options = {
    privateKeyDir: join(homedir(), ".tauri"),
    publicKeyOut: join(desktopRoot, "src-tauri", "updater.pubkey"),
    name: "dirgha-desktop",
    force: false,
  };
  for (let index = 2; index < argv.length; index += 1) {
    const argument = argv[index];
    const value = argv[index + 1];
    if (argument === "--private-key-dir") {
      options.privateKeyDir = value;
      index += 1;
    } else if (argument === "--public-key-out") {
      options.publicKeyOut = value;
      index += 1;
    } else if (argument === "--name") {
      options.name = value;
      index += 1;
    } else if (argument === "--force") {
      options.force = true;
    } else {
      throw new Error(`unknown argument ${argument}`);
    }
  }
  return options;
}

function inside(parent, candidate) {
  const path = relative(parent, candidate);
  return path !== "" && !path.startsWith("..") && !path.includes(":");
}

function writeExclusive(path, contents, force) {
  if (existsSync(path) && !force) {
    throw new Error(`${path} already exists; pass --force to replace it`);
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents, { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // Filesystems without POSIX modes (Windows) rely on the user profile ACL.
  }
}

function main() {
  const options = parseArgs(process.argv);
  const privateKeyPath = resolve(options.privateKeyDir, `${options.name}.key`);
  const envPath = resolve(options.privateKeyDir, `${options.name}.key.env`);
  if (inside(repoRoot, privateKeyPath) || inside(repoRoot, envPath)) {
    throw new Error(
      "refusing to write the updater private key inside the repository; use --private-key-dir",
    );
  }
  const key = generateKeyPair();
  writeExclusive(privateKeyPath, key.privateKeyText, options.force);
  writeExclusive(envPath, `${key.privateKeyEnvValue}\n`, options.force);
  writeExclusive(options.publicKeyOut, key.publicKeyText, options.force);

  console.log(`updater key generated: key id ${formatKeyId(key.keyId)}`);
  console.log(`  public key (commit this): ${options.publicKeyOut}`);
  console.log(`  private key (never commit): ${privateKeyPath}`);
  console.log(`  secret value for TAURI_SIGNING_PRIVATE_KEY: ${envPath}`);
  console.log(
    "  store it as a repository secret named TAURI_SIGNING_PRIVATE_KEY, set " +
      "TAURI_SIGNING_PRIVATE_KEY_PASSWORD to an empty value, then delete the local copies.",
  );
  return 0;
}

try {
  process.exit(main());
} catch (error) {
  console.error(`updater key generation failed: ${error.message}`);
  process.exit(1);
}
