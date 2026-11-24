#!/usr/bin/env node
/**
 * Packaging smoke test: build the tarball npm would publish, lay it out the way
 * npm installs it (package dir + node_modules/.bin symlink) and run the CLI
 * through that symlink.
 *
 * This is the check that catches a CLI that exits 0 having printed nothing when
 * invoked as `npx @dirgha/code` — `node bin/dirgha.mjs` never exercises the
 * symlink path. Run `npm run build` first; it needs dist/.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const failures = [];

function check(ok, message) {
  if (ok) {
    console.log(`ok - ${message}`);
  } else {
    failures.push(message);
    console.log(`not ok - ${message}`);
  }
}

const work = mkdtempSync(join(tmpdir(), "dirgha-pack-"));
try {
  const packOut = execFileSync(
    process.platform === "win32" ? "npm.cmd" : "npm",
    ["pack", "--json", "--pack-destination", work],
    { cwd: root, encoding: "utf8" }
  );
  const [{ filename, files }] = JSON.parse(packOut);
  const tarball = join(work, filename);

  const shipped = new Set(files.map((f) => f.path));
  check(shipped.has("bin/dirgha.mjs"), "tarball ships bin/dirgha.mjs");
  check(shipped.has("package.json"), "tarball ships package.json");
  check(
    ![...shipped].some((p) => p.startsWith("node_modules/")),
    "tarball ships no node_modules"
  );
  check(
    ![...shipped].some((p) => /(^|\/)\.env($|\.)/.test(p)),
    "tarball ships no .env files"
  );
  for (const [name, target] of Object.entries(pkg.bin ?? {})) {
    check(shipped.has(target), `bin "${name}" is shipped (${target})`);
  }
  check(shipped.has("dist/cli/main.js"), "tarball ships the compiled CLI");
  check(shipped.has("SECURITY.md"), "tarball ships SECURITY.md");
  check(
    ![...shipped].some((p) => p.endsWith(".map")),
    "tarball ships no source maps"
  );

  // Unpack and lay it out exactly as npm does for a global/npx install.
  const unpacked = join(work, "unpacked");
  mkdirSync(unpacked, { recursive: true });
  execFileSync("tar", ["-xzf", tarball, "-C", unpacked]);
  const installed = join(work, "app", "node_modules", "@dirgha", "code");
  mkdirSync(dirname(installed), { recursive: true });
  symlinkSync(join(unpacked, "package"), installed, "dir");
  const binDir = join(work, "app", "node_modules", ".bin");
  mkdirSync(binDir, { recursive: true });
  const binLink = join(binDir, "dirgha");
  symlinkSync(join(installed, "bin", "dirgha.mjs"), binLink);

  const versionOut = execFileSync(process.execPath, [binLink, "--version"], {
    cwd: join(work, "app"),
    encoding: "utf8",
  }).trim();
  check(
    versionOut === `@dirgha/code ${pkg.version}`,
    `installed bin reports version (got ${JSON.stringify(versionOut)})`
  );

  // The packaged launcher must not print an empty success the way a broken
  // entry-point check does.
  check(versionOut.length > 0, "installed bin prints a version line");
} finally {
  rmSync(work, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`\n${failures.length} packaging check(s) failed`);
  process.exit(1);
}
console.log("\npackage smoke passed");
