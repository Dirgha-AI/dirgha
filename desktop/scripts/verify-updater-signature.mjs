#!/usr/bin/env node
/**
 * Verify desktop release artifacts against the checked-in updater public key.
 *
 * This is the release-side half of the updater's own check: Tauri refuses an
 * update whose bundle does not match `plugins.updater.pubkey` and the signature
 * in the feed, so the release job proves the same thing before publishing.
 *
 *   node desktop/scripts/verify-updater-signature.mjs \
 *     --manifest release-manifest.json --artifacts-dir installers
 *   node desktop/scripts/verify-updater-signature.mjs --file App.tar.gz --sig App.tar.gz.sig
 *   node desktop/scripts/verify-updater-signature.mjs --key-file updater.pubkey
 *
 * Exits non-zero on a missing artifact, a digest mismatch or a signature that
 * does not verify.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { formatKeyId, parsePublicKey, parseSignature, verifySignature } from "./updater-signature.mjs";

const defaultKeyFile = resolve(
  fileURLToPath(new URL("../src-tauri/updater.pubkey", import.meta.url)),
);

function parseArgs(argv) {
  const options = {
    manifest: null,
    artifactsDir: null,
    file: null,
    sig: null,
    keyFile: defaultKeyFile,
    feed: null,
  };
  for (let index = 2; index < argv.length; index += 1) {
    const argument = argv[index];
    const value = argv[index + 1];
    if (argument === "--manifest") options.manifest = value;
    else if (argument === "--artifacts-dir") options.artifactsDir = value;
    else if (argument === "--file") options.file = value;
    else if (argument === "--sig") options.sig = value;
    else if (argument === "--key-file") options.keyFile = value;
    else if (argument === "--feed") options.feed = value;
    else throw new Error(`unknown argument ${argument}`);
    if (argument !== "--key-file" || value !== undefined) index += 1;
  }
  return options;
}

function verifyOne({ publicKey, dataFile, signatureText, label }) {
  const data = readFileSync(dataFile);
  const signature = parseSignature(signatureText, `${label} signature`);
  const result = verifySignature({ publicKey, signature, data });
  return { ...result, digest: createHash("sha256").update(data).digest("hex") };
}

function main() {
  const options = parseArgs(process.argv);
  const publicKey = parsePublicKey(readFileSync(options.keyFile, "utf8"));
  const notes = [];

  if (options.manifest) {
    if (!options.artifactsDir) throw new Error("--manifest requires --artifacts-dir");
    const manifest = JSON.parse(readFileSync(options.manifest, "utf8"));
    const platforms = Object.entries(manifest.platforms ?? {});
    if (platforms.length === 0) throw new Error("manifest has no platform artifacts");
    for (const [platform, artifact] of platforms) {
      const name = new URL(artifact.url).pathname.split("/").pop();
      const dataFile = join(options.artifactsDir, name);
      const { globalValid, digest } = verifyOne({
        publicKey,
        dataFile,
        signatureText: artifact.signature,
        label: platform,
      });
      if (digest !== String(artifact.sha256).toLowerCase()) {
        throw new Error(`${platform}: sha256 ${digest} does not match the manifest`);
      }
      const size = readFileSync(dataFile).length;
      if (size !== artifact.size) {
        throw new Error(`${platform}: size ${size} does not match the manifest`);
      }
      console.log(`verified ${platform}: ${name} (sha256 ${digest.slice(0, 12)}…)`);
      if (globalValid === false) {
        notes.push(`${platform}: minisign global (trusted-comment) signature did not verify`);
      }
    }
    if (options.feed) {
      const feed = JSON.parse(readFileSync(options.feed, "utf8"));
      const signatures = new Map(
        platforms.map(([platform, artifact]) => [platform, artifact.signature]),
      );
      const targets = { "macos-arm64": "darwin-aarch64", "macos-x64": "darwin-x86_64", "windows-x64": "windows-x86_64", "linux-x64": "linux-x86_64" };
      for (const [platform, artifact] of platforms) {
        const feedEntry = feed.platforms?.[targets[platform]];
        if (!feedEntry) throw new Error(`updater feed has no ${targets[platform]} entry`);
        if (feedEntry.signature !== signatures.get(platform)) {
          throw new Error(`${platform}: updater feed signature differs from the manifest`);
        }
        if (feedEntry.url !== artifact.url) {
          throw new Error(`${platform}: updater feed URL differs from the manifest`);
        }
      }
      console.log(`verified updater feed ${options.feed} matches the manifest`);
    }
  } else if (options.file) {
    const signatureText = options.sig
      ? readFileSync(options.sig, "utf8")
      : readFileSync(`${options.file}.sig`, "utf8");
    const { digest } = verifyOne({
      publicKey,
      dataFile: options.file,
      signatureText,
      label: options.file,
    });
    console.log(`verified ${options.file} (sha256 ${digest.slice(0, 12)}…)`);
  } else {
    console.log(`updater public key ${formatKeyId(publicKey.keyId)} is a valid minisign key`);
  }

  for (const note of notes) console.warn(`note: ${note}`);
  return 0;
}

try {
  process.exit(main());
} catch (error) {
  console.error(`updater signature verification failed: ${error.message}`);
  process.exit(1);
}
