#!/usr/bin/env node
/** Offline unit tests for the standalone CLI build helpers (docs/standalone-cli.md). Apache-2.0. */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { gzipSync } from "node:zlib";
import {
  assetName,
  collectFiles,
  packTarGz,
  platformLabel,
  sha256File,
} from "../build-standalone.mjs";
import { unpackTarGz } from "../build-airgap-bundle.mjs";
import launcher from "../sea-launcher.cjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-standalone-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("asset names follow dirgha-<version>-<platform>-<arch>[.exe]", () => {
  assert.equal(assetName("2.2.8", "win32", "x64"), "dirgha-2.2.8-win32-x64.exe");
  assert.equal(assetName("2.2.8", "darwin", "arm64"), "dirgha-2.2.8-darwin-arm64");
  assert.equal(assetName("2.2.8", "linux", "x64"), "dirgha-2.2.8-linux-x64");
  assert.equal(platformLabel("win32", "x64"), "win32-x64");
});

test("payload tar round-trips through the air-gap reader, including long paths", () => {
  const longPath = `node_modules/@scope/${"nested/".repeat(14)}file.js`;
  assert.ok(longPath.length > 100, "fixture path must exceed the 100-byte ustar name field");
  const files = new Map([
    ["package.json", { data: Buffer.from('{"version":"2.2.8"}\n'), mode: 0o644 }],
    ["bin/dirgha.mjs", { data: Buffer.from("#!/usr/bin/env node\n"), mode: 0o755 }],
    ["extensions/firefox-mv3/lokahi_gate.wasm", { data: Buffer.from([0x00, 0x61, 0x73, 0x6d]), mode: 0o644 }],
    [longPath, { data: Buffer.from("export const long = true;\n"), mode: 0o644 }],
  ]);
  const archive = packTarGz(files);
  const unpacked = unpackTarGz(archive);
  assert.equal(unpacked.size, files.size);
  for (const [name, entry] of files) {
    assert.deepEqual(unpacked.get(name).data, entry.data, name);
  }
  assert.equal(unpacked.get("bin/dirgha.mjs").mode & 0o111, 0o111);
});

test("launcher extracts a payload tar into the cache directory", (t) => {
  const work = tempDir(t);
  const files = new Map([
    ["package.json", { data: Buffer.from('{"name":"@dirgha/code","version":"2.2.8"}\n'), mode: 0o644 }],
    ["bin/dirgha.mjs", { data: Buffer.from("export const ok = true;\n"), mode: 0o755 }],
    ["dist/cli/main.js", { data: Buffer.from("export {};\n"), mode: 0o644 }],
  ]);
  const archive = packTarGz(files);
  const dest = join(work, "extracted");
  mkdirSync(dest, { recursive: true });
  const count = launcher.extractTarGz(archive, dest);
  assert.equal(count, 3);
  assert.equal(readFileSync(join(dest, "package.json"), "utf8"), '{"name":"@dirgha/code","version":"2.2.8"}\n');
  assert.equal(readFileSync(join(dest, "dist", "cli", "main.js"), "utf8"), "export {};\n");
  assert.equal(launcher.extractTarGz(archive, join(work, "second")), 3);
});

test("launcher rejects traversal, absolute and non-regular tar entries", (t) => {
  const work = tempDir(t);
  const dest = join(work, "dest");
  mkdirSync(dest, { recursive: true });
  assert.throws(() => launcher.safeJoin(dest, "../escape.txt"), /unsafe tar path/);
  assert.throws(() => launcher.safeJoin(dest, "/etc/passwd"), /unsafe tar path/);
  assert.throws(() => launcher.safeJoin(dest, "C:\\Windows\\system32\\evil.dll"), /unsafe tar path/);
  assert.throws(() => launcher.safeJoin(dest, "a/../../b"), /unsafe tar path/);
  assert.equal(launcher.safeJoin(dest, "dist/cli/main.js"), join(dest, "dist", "cli", "main.js"));

  // A symlink entry (type '2') must be refused, not followed.
  const header = Buffer.alloc(512);
  header.write("link", 0, 100, "utf8");
  header.write("0000777\0", 100, 8, "ascii");
  header.write("00000000000\0", 124, 12, "ascii");
  header.write("2", 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  const archive = gzipSync(Buffer.concat([header, Buffer.alloc(1024)]));
  assert.throws(() => launcher.extractTarGz(archive, dest), /unsupported tar entry type/);
});

test("ensurePayload extracts once and reuses the completed cache", (t) => {
  const work = tempDir(t);
  const archive = packTarGz(
    new Map([["bin/dirgha.mjs", { data: Buffer.from("export {};\n"), mode: 0o644 }]]),
  );
  const fakeSea = { getAsset: (key) => (key === "payload.tgz" ? archive : null) };
  const env = { DIRGHA_CLI_CACHE_DIR: join(work, "cache") };
  const root = launcher.ensurePayload(fakeSea, "2.2.8", env);
  assert.equal(root, join(work, "cache", "2.2.8"));
  assert.ok(existsSync(join(root, ".complete")));
  assert.ok(existsSync(join(root, "bin", "dirgha.mjs")));
  // Second call returns the same root without touching the payload.
  const brokenSea = { getAsset: () => { throw new Error("should not be called"); } };
  assert.equal(launcher.ensurePayload(brokenSea, "2.2.8", env), root);
  assert.equal(launcher.cacheRoot("2.2.8", env), root);
});

test("collectFiles skips symlinks and records executable modes", (t) => {
  const root = tempDir(t);
  mkdirSync(join(root, "bin"), { recursive: true });
  writeFileSync(join(root, "bin", "dirgha.mjs"), "#!/usr/bin/env node\n", { mode: 0o755 });
  writeFileSync(join(root, "package.json"), "{}\n");
  if (process.platform !== "win32") {
    symlinkSync(join(root, "package.json"), join(root, "link.json"));
  }
  const files = collectFiles(root);
  assert.ok(files.has("bin/dirgha.mjs"));
  assert.ok(files.has("package.json"));
  assert.equal(files.has("link.json"), false);
  if (process.platform !== "win32") {
    assert.equal(files.get("bin/dirgha.mjs").mode, 0o755);
  }
});

test("sha256File hashes the built asset for the .sha256 sidecar", (t) => {
  const root = tempDir(t);
  const file = join(root, "asset.bin");
  writeFileSync(file, "dirgha");
  assert.equal(
    sha256File(file),
    "9444df474759176b8991ec4d9994725294a13b26afa28a0bdcf9e6ed0f6935b2",
  );
  assert.ok(existsSync(join(repo, "scripts", "sea-launcher.cjs")));
});

test("normalizeArgs drops the executable and cached entry paths from detached children", () => {
  const exe = "/opt/dirgha/dirgha";
  const entry = "/home/u/.dirgha/cli/2.2.8/bin/dirgha.mjs";
  // `dirgha node start --detach` spawns [exe, exe, "node", "start"].
  assert.deepEqual(launcher.normalizeArgs([exe, "node", "start"], exe, entry), ["node", "start"]);
  // The detached child re-enters with the cached entry path as argv[1].
  assert.deepEqual(launcher.normalizeArgs([entry, "node", "start"], exe, entry), ["node", "start"]);
  assert.deepEqual(launcher.normalizeArgs(["ask", "hi"], exe, entry), ["ask", "hi"]);
  assert.deepEqual(launcher.normalizeArgs([], exe, entry), []);
});

test("isNodeMode recognises Node runtime invocations but not CLI flags", () => {
  assert.equal(launcher.isNodeMode(["--test", "x.test.mjs"]), true);
  assert.equal(launcher.isNodeMode(["--test-reporter=spec", "x.test.mjs"]), true);
  assert.equal(
    launcher.isNodeMode(["--experimental-strip-types", "--input-type=module", "-e", "console.log(1)"]),
    true,
  );
  assert.equal(launcher.isNodeMode(["-e", "console.log(1)"]), true);
  assert.equal(launcher.isNodeMode(["--eval=1+1"]), true);
  assert.equal(launcher.isNodeMode(["--input-type=module", "-e", "x"]), true);
  assert.equal(launcher.isNodeMode(["ask", "hi"]), false);
  assert.equal(launcher.isNodeMode(["--version"]), false);
  assert.equal(launcher.isNodeMode(["--print"]), false);
  assert.equal(launcher.isNodeMode(["doctor", "--json"]), false);
  assert.equal(launcher.isNodeMode([]), false);
});
