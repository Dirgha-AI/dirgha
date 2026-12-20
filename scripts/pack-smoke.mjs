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
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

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

const npmCli = process.env.npm_execpath;
if (!npmCli) throw new Error("pack-smoke must run through npm so npm_execpath is available");

const work = mkdtempSync(join(tmpdir(), "dirgha-pack-"));
let gatewayServer;
try {
  const packOut = execFileSync(
    process.execPath,
    [npmCli, "pack", "--json", "--pack-destination", work],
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
  check(
    ![...shipped].some((p) => p.includes("__pycache__/") || /\.py[co]$/.test(p)),
    "tarball ships no Python bytecode caches"
  );
  for (const [name, target] of Object.entries(pkg.bin ?? {})) {
    check(shipped.has(target), `bin "${name}" is shipped (${target})`);
  }
  check(shipped.has("dist/cli/main.js"), "tarball ships the compiled CLI");
  check(shipped.has("dist/gateway/server.js"), "tarball ships the compiled Gateway");
  check(shipped.has("extensions/firefox-mv3/lokahi_gate.wasm"), "tarball ships browser-target Lokahi WASM");
  check(shipped.has("extensions/firefox-mv3/background.js"), "tarball ships the extension background worker");
  check(shipped.has("extensions/firefox-mv3/content-agent-dom.js"), "tarball ships the extension DOM agent");
  check(shipped.has("plugins/dsh-plugin-dirgha/index.ts"), "tarball ships the dsh plugin");
  check(shipped.has("plugins/dsh-plugin-dirgha/cordis.patch.yml"), "tarball ships the dsh Cordis bundle");
  check(shipped.has("plugins/robotics-physical-ai/mujoco_eval_sidecar.py"), "tarball ships the robotics sidecar");
  check(shipped.has("docs/safety.md"), "tarball ships linked safety documentation");
  check(shipped.has("modules.manifest.json"), "tarball ships the canonical module manifest");
  check(shipped.has("design/modules.schema.json"), "tarball ships the module manifest schema");
  check(shipped.has("docs/MODULES.md"), "tarball ships the module map");
  check(shipped.has("docs/RELEASES.md"), "tarball ships the release-train guide");
  check(shipped.has("packages/lab-sdk/dist/packages/lab-sdk/src/index.js"), "tarball ships the built Lab SDK");
  check(shipped.has("packages/lab-sdk/dist/packages/lab-conformance/src/index.js"), "tarball ships the built driver conformance kit");
  check(shipped.has("docs/lab/DRIVER-CONFORMANCE.md"), "tarball ships the driver conformance guide");
  check(shipped.has("packages/lab-sdk/dist/packages/lab-packs/src/index.js"), "tarball ships the built protocol pack kit");
  check(shipped.has("docs/lab/PROTOCOL-PACKS.md"), "tarball ships the protocol pack guide");
  check(shipped.has("packages/lab-sdk/dist/packages/lab-protocols/src/index.js"), "tarball ships the built protocol library");
  check(shipped.has("docs/lab/PROTOCOL-LIBRARY.md"), "tarball ships the protocol library guide");
  check(shipped.has("packages/lab-sdk/dist/packages/lab-fleet/src/index.js"), "tarball ships the built fleet operations kit");
  check(shipped.has("docs/lab/FLEET-OPERATIONS.md"), "tarball ships the fleet operations guide");
  check(shipped.has("packages/lab-sdk/dist/packages/lab-console/src/index.js"), "tarball ships the built operations console");
  check(shipped.has("docs/lab/OPERATIONS-CONSOLE.md"), "tarball ships the operations console guide");
  check(shipped.has("examples/lab-driver-template/src/index.ts"), "tarball ships the driver author template");
  check(shipped.has("examples/lab-protocol-pack/protocol-pack.json"), "tarball ships the reference protocol pack");
  check(shipped.has("examples/lab-workcell/workcell.json"), "tarball ships the Lab reference workcell");
  check(shipped.has("examples/lab-workcell-second/workcell.json"), "tarball ships the second workcell image");
  check(shipped.has("docs/lab/QUICKSTART.md"), "tarball ships the Lab quickstart");
  check(shipped.has("llms.txt"), "tarball ships the linked LLM documentation index");
  check(shipped.has("AGENTS.md"), "tarball ships the linked contributor agent guide");
  check(!shipped.has("docs/ROADMAP.md"), "tarball excludes the strategy roadmap");
  check(
    ![...shipped].some((p) => p.startsWith("deploy/") || p.startsWith("infra/")),
    "tarball excludes private deployment and infrastructure configs"
  );
  check(
    !shipped.has("docs/cli/subagent-dashboard-and-delegation-fixes-2026-04-25.md"),
    "tarball excludes the internal engineering postmortem"
  );
  check(shipped.has("SECURITY.md"), "tarball ships SECURITY.md");
  check(shipped.has("CONTRIBUTORS.md"), "tarball ships CONTRIBUTORS.md referenced by NOTICE");
  check(
    ![...shipped].some((p) => p.endsWith(".map")),
    "tarball ships no source maps"
  );

  // Unpack and lay it out exactly as npm does for a global/npx install.
  const unpacked = join(work, "unpacked");
  mkdirSync(unpacked, { recursive: true });
  const tar = process.platform === "win32"
    ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
    : "tar";
  execFileSync(tar, ["-xzf", tarball, "-C", unpacked]);
  const danglingSourceMaps = [...shipped].filter((p) => {
    if (!p.endsWith(".js")) return false;
    return readFileSync(join(unpacked, "package", p), "utf8").includes("sourceMappingURL=");
  });
  check(
    danglingSourceMaps.length === 0,
    `tarball ships no dangling sourceMappingURL references (found ${danglingSourceMaps.length})`,
  );
  const installed = join(work, "app", "node_modules", "@dirgha", "code");
  mkdirSync(dirname(installed), { recursive: true });
  symlinkSync(join(unpacked, "package"), installed, process.platform === "win32" ? "junction" : "dir");
  const binDir = join(work, "app", "node_modules", ".bin");
  mkdirSync(binDir, { recursive: true });
  const binLink = join(binDir, process.platform === "win32" ? "dirgha.cmd" : "dirgha");
  const installedBin = join(installed, "bin", "dirgha.mjs");
  if (process.platform === "win32") {
    writeFileSync(binLink, `@"${process.execPath}" "%~dp0..\\@dirgha\\code\\bin\\dirgha.mjs" %*\r\n`);
  } else {
    symlinkSync(installedBin, binLink);
  }

  const versionOut = execFileSync(
    process.platform === "win32"
      ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe")
      : process.execPath,
    process.platform === "win32" ? ["/d", "/s", "/c", binLink, "--version"] : [binLink, "--version"],
    { cwd: join(work, "app"), encoding: "utf8" },
  ).trim();
  check(
    versionOut === `@dirgha/code ${pkg.version}`,
    `installed bin reports version (got ${JSON.stringify(versionOut)})`
  );

  // The packaged launcher must not print an empty success the way a broken
  // entry-point check does.
  check(versionOut.length > 0, "installed bin prints a version line");
  const architectureDocs = readFileSync(join(installed, "docs/ARCHITECTURE.md"), "utf8");
  check(!architectureDocs.includes("## Roadmap"), "tarball architecture docs exclude sprint planning");

  const launcher = await import(pathToFileURL(installedBin).href);
  const wasmCheck = await launcher.runWasmSelfCheck();
  check(wasmCheck.wasmFound && wasmCheck.redTeamPassed === 50 && wasmCheck.cAbiVerified,
    "installed WASM passes the 50-case red-team and C-ABI checks from an unrelated cwd");
  const wasmModule = await WebAssembly.compile(readFileSync(join(installed, "extensions/firefox-mv3/lokahi_gate.wasm")));
  check(WebAssembly.Module.imports(wasmModule).length === 0, "installed WASM has zero imports");

  const pluginSource = readFileSync(join(installed, "plugins/dsh-plugin-dirgha/index.ts"), "utf8");
  const pluginOutput = join(installed, "plugins/dsh-plugin-dirgha/index.smoke.mjs");
  writeFileSync(pluginOutput, ts.transpileModule(pluginSource, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText);
  const plugin = await import(pathToFileURL(pluginOutput).href);
  check(await plugin.evaluateWithLokahiWasm("echo packaged", false), "installed dsh plugin loads packaged WASM by module location");
  check(!(await plugin.evaluateWithLokahiWasm("sudo rm -fr /", true)), "installed dsh plugin denies a destructive action");

  const { startGatewayServer } = await import(pathToFileURL(join(installed, "dist/gateway/server.js")).href);
  gatewayServer = startGatewayServer({ port: 0, host: "127.0.0.1", cwd: join(work, "app") });
  await new Promise((resolve, reject) => {
    gatewayServer.once("listening", resolve);
    gatewayServer.once("error", reject);
  });
  const address = gatewayServer.address();
  const health = await fetch(`http://127.0.0.1:${address.port}/health`);
  check(health.ok && (await health.json()).status === "ok", "installed Gateway starts and serves health");
} finally {
  if (gatewayServer?.listening) {
    await new Promise((resolve) => gatewayServer.close(resolve));
  }
  rmSync(work, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`\n${failures.length} packaging check(s) failed`);
  process.exit(1);
}
console.log("\npackage smoke passed");
