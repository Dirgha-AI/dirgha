#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const artifactsRoot = join(desktopRoot, "test-results", "native");
const harnessPath = join(desktopRoot, "e2e", "nativeHarness.ts");
const appBinary = join(
  desktopRoot,
  "src-tauri",
  "target",
  "release",
  process.platform === "win32" ? "dirgha-desktop.exe" : "dirgha-desktop",
);
const playwrightCli = join(
  desktopRoot,
  "node_modules",
  "@playwright",
  "test",
  "cli.js",
);
const linuxCommand =
  "cd <repo>/desktop && npm ci && node scripts/run-native-e2e.mjs --rebuild";
let currentRunDir = artifactsRoot;

const args = new Set(process.argv.slice(2));
const rebuild = args.has("--rebuild");
const skipBuild = args.has("--skip-build");
const macosProcessSmoke =
  args.has("--macos-process-smoke") || process.platform === "darwin";

if (args.has("--help")) {
  console.log(`Usage: node scripts/run-native-e2e.mjs [--rebuild] [--skip-build] [--macos-process-smoke]

Runs the native Tauri smoke (WebKitWebDriver on Linux, msedgedriver on Windows).
The script builds the web frontend and release binary when missing, starts
tauri-driver, runs the Playwright native project, and writes JSON/screenshots
under desktop/test-results/native/.

On macOS it runs a process-level launch smoke instead (tauri-driver has no
macOS WebDriver): build the release binary, launch it with the stub sidecar
via DIRGHA_APP_SERVER_PATH, assert the process stays up, and assert the stub
receives initialize. It does not drive a window or produce a receipt.

Options:
  --rebuild       Force npm run build:web and npm run tauri -- build --no-bundle.
  --skip-build    Reuse desktop/src-tauri/target/release/dirgha-desktop(.exe).
  --macos-process-smoke  Run the macOS process-level launch smoke (default on macOS).
  --stub-self-test  Validate only the local stdio stub (never a native pass).

Linux prerequisites: Node 22.6+, npm, Rust, tauri-driver, WebKitWebDriver,
webkit2gtk development libraries, and xvfb-run when no display is available.
Install tauri-driver with: cargo install tauri-driver --locked
Debian/Ubuntu packages: webkit2gtk-driver xvfb libwebkit2gtk-4.1-dev

Windows prerequisites: Node 22.6+, npm, Rust, tauri-driver, the WebView2
runtime, and msedgedriver matching the WebView2 version (set MSEDGEDRIVER to
msedgedriver.exe, or place it on PATH).
`);
  process.exit(0);
}

mkdirSync(artifactsRoot, { recursive: true });

if (args.has("--stub-self-test")) {
  process.exitCode = await runStubSelfTest();
} else if (macosProcessSmoke) {
  process.exitCode = await runMacOsProcessSmoke();
} else {
  process.exitCode = await runNative();
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function executable(name, environmentVariable) {
  const configured = environmentVariable ? process.env[environmentVariable] : null;
  if (configured && existsSync(configured)) return configured;
  const locator = process.platform === "win32" ? "where.exe" : "which";
  const located = spawnSync(locator, [name], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (!located.error && located.status === 0 && located.stdout.trim()) return name;
  if (name === "tauri-driver") {
    const cargoBinary = join(
      homedir(),
      ".cargo",
      "bin",
      process.platform === "win32" ? "tauri-driver.exe" : "tauri-driver",
    );
    if (existsSync(cargoBinary)) return cargoBinary;
  }
  return null;
}

function commandOutput(command, args, cwd) {
  if (process.platform === "win32" && command === "npm") {
    const npmCli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    if (existsSync(npmCli)) return commandOutput(process.execPath, [npmCli, ...args], cwd);
  }
  const probe = spawnSync(command, args, {
    encoding: "utf8",
    windowsHide: true,
    cwd,
  });
  return probe.error || probe.status !== 0 ? null : probe.stdout.trim();
}

function prerequisites() {
  const blockers = [];
  const versions = { platform: process.platform };
  if (process.platform !== "linux" && process.platform !== "win32") {
    blockers.push(
      "this native harness supports Linux (tauri-driver + WebKitWebDriver) " +
        "and Windows (tauri-driver + msedgedriver); " +
        "a web-host Playwright run is not a substitute",
    );
  }
  const nodeVersion = commandOutput(process.execPath, ["--version"]);
  versions.node = nodeVersion;
  if (!nodeVersion) blockers.push("Node.js is unavailable");
  else {
    const match = nodeVersion.match(/^v(\d+)\.(\d+)/);
    if (!match || Number(match[1]) < 22 || (Number(match[1]) === 22 && Number(match[2]) < 6)) {
      blockers.push("Node.js 22.6 or newer is required for TypeScript stripping");
    }
  }
  versions.npm = commandOutput("npm", ["--version"]);
  versions.cargo = commandOutput("cargo", ["--version"]);
  if (!versions.npm) blockers.push("npm is unavailable");
  if (!versions.cargo) blockers.push("cargo is unavailable");
  versions.tauriDriver = executable("tauri-driver", "TAURI_DRIVER");
  if (process.platform === "win32") {
    versions.edgeDriver = executable("msedgedriver", "MSEDGEDRIVER");
    if (!versions.tauriDriver) {
      blockers.push("tauri-driver is unavailable (cargo install tauri-driver --locked)");
    }
    if (!versions.edgeDriver) {
      blockers.push(
        "msedgedriver is unavailable (set MSEDGEDRIVER to msedgedriver.exe matching WebView2)",
      );
    }
  } else {
    versions.webKitWebDriver = executable(
      "WebKitWebDriver",
      "WEBKIT_WEB_DRIVER",
    );
    if (!versions.tauriDriver) {
      blockers.push("tauri-driver is unavailable (cargo install tauri-driver --locked)");
    }
    if (!versions.webKitWebDriver) {
      blockers.push(
        "WebKitWebDriver is unavailable (Debian/Ubuntu: apt-get install webkit2gtk-driver)",
      );
    }
  }
  if (process.platform === "linux") {
    const pkgConfig = executable("pkg-config");
    const webkit =
      pkgConfig &&
      (commandOutput(pkgConfig, ["--exists", "webkit2gtk-4.1"]) !== null ||
        commandOutput(pkgConfig, ["--exists", "webkit2gtk-4.0"]) !== null);
    if (!webkit) {
      blockers.push(
        "WebKitGTK development libraries are unavailable " +
          "(Debian/Ubuntu: apt-get install libwebkit2gtk-4.1-dev)",
      );
    }
    const needsXvfb =
      process.env.DIRGHA_NATIVE_E2E_FORCE_XVFB === "1" ||
      (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY);
    if (needsXvfb && !executable("xvfb-run")) {
      blockers.push("xvfb-run is unavailable (Debian/Ubuntu: apt-get install xvfb)");
    }
  }
  if (!existsSync(playwrightCli)) {
    blockers.push(
      "@playwright/test is not installed; run npm ci in desktop/",
    );
  }
  return { ok: blockers.length === 0, blockers, versions };
}

function blockedResult(blockers, versions) {
  const result = {
    status: "blocked",
    summary: "Native Tauri smoke was not run; prerequisites are unavailable.",
    blockers,
    prerequisites: versions,
    linuxCommand,
    note: "No web-only result is reported as native success.",
  };
  writeJson(join(artifactsRoot, "result.json"), result);
  writeJson(join(artifactsRoot, "latest.json"), {
    status: result.status,
    result: join(artifactsRoot, "result.json"),
  });
  console.error(`[native-e2e] BLOCKED: ${blockers.join("; ")}`);
  console.error(`[native-e2e] Linux command: ${linuxCommand}`);
  return 2;
}

async function maybeRunUnderXvfb() {
  if (process.platform !== "linux") return null;
  if (process.env.DIRGHA_NATIVE_E2E_XVFB === "1") return null;
  const needsXvfb =
    process.env.DIRGHA_NATIVE_E2E_FORCE_XVFB === "1" ||
    (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY);
  if (!needsXvfb) return null;
  const xvfb = executable("xvfb-run");
  if (!xvfb) return null;
  const child = spawn(
    xvfb,
    ["-a", process.execPath, fileURLToPath(import.meta.url), ...process.argv.slice(2)],
    {
      stdio: "inherit",
      env: { ...process.env, DIRGHA_NATIVE_E2E_XVFB: "1" },
    },
  );
  return await new Promise((resolveExit) => {
    child.on("error", (error) => {
      console.error(`[native-e2e] xvfb-run failed: ${error.message}`);
      resolveExit(2);
    });
    child.on("exit", (code) => resolveExit(code ?? 1));
  });
}

async function runNative() {
  const startedAt = new Date().toISOString();
  const checks = prerequisites();
  if (!checks.ok) return blockedResult(checks.blockers, checks.versions);

  const xvfbExit = await maybeRunUnderXvfb();
  if (xvfbExit !== null) return xvfbExit;

  const runDir = mkdtempSync(join(artifactsRoot, "run-"));
  currentRunDir = runDir;
  const paths = preparePaths(runDir);
  const commands = [];
  const tauriConfigPath = join(desktopRoot, "src-tauri", "tauri.conf.json");
  const tauriConfigBackup = existsSync(tauriConfigPath)
    ? readFileSync(tauriConfigPath)
    : null;
  let driver = null;
  let status = "failed";
  let summary = "Native Tauri smoke failed before completion.";
  let failure;

  try {
    if (rebuild || (!skipBuild && (!existsSync(appBinary) || !existsSync(join(desktopRoot, "dist", "index.html"))))) {
      if (skipBuild) throw new Error("--skip-build was set but the release app is missing");
      commands.push("npm run build:web");
      const webBuild = npmInvocation(["run", "build:web"]);
      const webBuildStatus = await runLogged(
        "build-web",
        webBuild.command,
        webBuild.args,
        desktopRoot,
        process.env,
        15 * 60_000,
      );
      if (webBuildStatus !== 0) {
        throw new Error(`npm run build:web failed with exit code ${webBuildStatus}`);
      }
      // The checked-in Tauri config declares the optional Python sidecar.
      // Native e2e uses the deterministic stdio stub, so prepare-sidecar
      // removes that absent resource for this build. Restore the config in
      // finally so the harness never leaves a developer worktree modified.
      commands.push("node scripts/prepare-sidecar.mjs");
      const sidecarStatus = await runLogged(
        "prepare-sidecar",
        process.execPath,
        ["scripts/prepare-sidecar.mjs"],
        desktopRoot,
        process.env,
        5 * 60_000,
      );
      if (sidecarStatus !== 0) {
        throw new Error(`prepare-sidecar.mjs failed with exit code ${sidecarStatus}`);
      }
      commands.push("npm run tauri -- build --no-bundle");
      const tauriBuild = npmInvocation(["run", "tauri", "--", "build", "--no-bundle"]);
      const tauriBuildStatus = await runLogged(
        "build-tauri",
        tauriBuild.command,
        tauriBuild.args,
        desktopRoot,
        process.env,
        15 * 60_000,
      );
      if (tauriBuildStatus !== 0) {
        throw new Error(`cargo build failed with exit code ${tauriBuildStatus}`);
      }
    }
    if (!existsSync(appBinary)) {
      throw new Error(`release app binary is missing: ${appBinary}`);
    }

    const driverUrl = `http://127.0.0.1:${await freePort()}`;
    let nativePort = await freePort();
    while (nativePort === Number(new URL(driverUrl).port)) nativePort = await freePort();
    const driverArgs = ["--port", new URL(driverUrl).port, "--native-port", String(nativePort)];
    if (process.platform === "win32") {
      driverArgs.push("--native-driver", checks.versions.edgeDriver);
    } else if (process.env.WEBKIT_WEB_DRIVER) {
      driverArgs.push("--native-driver", process.env.WEBKIT_WEB_DRIVER);
    }
    const driverCommand = checks.versions.tauriDriver;
    commands.push(`${driverCommand} ${driverArgs.join(" ")}`);
    driver = await startDriver(
      driverCommand,
      driverArgs,
      driverUrl,
      runtimeEnv(paths),
      join(runDir, "tauri-driver.log"),
    );

    const playwrightOutput = join(runDir, "playwright-artifacts");
    const playwrightResults = join(runDir, "playwright-results.json");
    commands.push(
      `node ${playwrightCli} test native.spec.ts --config=playwright.config.ts --project=native --output=${playwrightOutput}`,
    );
    const playwrightStatus = await runLogged(
      "playwright",
      process.execPath,
      [
        playwrightCli,
        "test",
        "native.spec.ts",
        "--config=playwright.config.ts",
        "--project=native",
        `--output=${playwrightOutput}`,
      ],
      desktopRoot,
      {
        ...process.env,
        DIRGHA_NATIVE_DRIVER_URL: driverUrl,
        DIRGHA_NATIVE_APP_BINARY: appBinary,
        DIRGHA_NATIVE_STUB_STATE: paths.statePath,
        DIRGHA_NATIVE_STUB_ARTIFACT_DIR: paths.artifactDir,
        DIRGHA_NATIVE_WORKSPACE: paths.workspace,
        DIRGHA_NATIVE_RESULTS_JSON: playwrightResults,
      },
      180_000,
    );

    const state = existsSync(paths.statePath)
      ? JSON.parse(readFileSync(paths.statePath, "utf8"))
      : null;
    const receipt = state?.receiptPath && existsSync(state.receiptPath)
      ? JSON.parse(readFileSync(state.receiptPath, "utf8"))
      : null;
    if (state) copyFileSync(paths.statePath, join(runDir, "stub-state.json"));
    if (receipt) copyFileSync(state.receiptPath, join(runDir, "native-receipt.json"));
    const passed =
      playwrightStatus === 0 &&
      state?.approvals?.[0]?.status === "approved_once" &&
      state?.turns?.[0]?.status === "completed" &&
      receipt?.simulated === true &&
      receipt?.source === "native-e2e-stub";
    status = passed ? "passed" : "failed";
    summary = passed
      ? "Native Tauri window completed the stub-backed launch-to-receipt smoke."
      : "Native Playwright project failed or did not produce the expected stub receipt.";
  } catch (error) {
    failure = error;
    summary = error instanceof Error ? error.message : String(error);
  } finally {
    if (tauriConfigBackup) writeFileSync(tauriConfigPath, tauriConfigBackup);
    if (driver) await stopProcess(driver.child, driver.logPath);
  }

  const result = {
    status,
    summary,
    startedAt,
    completedAt: new Date().toISOString(),
    commit: commandOutput("git", ["rev-parse", "HEAD"], resolve(desktopRoot, "..")),
    platform: process.platform,
    prerequisites: checks.versions,
    commands,
    runDir,
    artifacts: {
      result: join(runDir, "result.json"),
      playwrightResults: join(runDir, "playwright-results.json"),
      playwrightLog: join(runDir, "playwright.log"),
      playwrightOutput: join(runDir, "playwright-artifacts"),
      driverLog: join(runDir, "tauri-driver.log"),
      stubState: join(runDir, "stub-state.json"),
      receipt: join(runDir, "native-receipt.json"),
    },
    ...(failure ? { failure: String(failure) } : {}),
    limitations: [
      "The control plane and model are deterministic local stubs.",
      "The receipt is simulated test evidence, not a production signature.",
      "No real model, network, or product tool execution is proven.",
    ],
  };
  writeJson(join(runDir, "result.json"), result);
  writeJson(join(artifactsRoot, "latest.json"), {
    status,
    runDir,
    result: join(runDir, "result.json"),
  });
  console.log(`[native-e2e] ${status.toUpperCase()}: ${summary}`);
  console.log(`[native-e2e] artifacts: ${runDir}`);
  return status === "passed" ? 0 : 1;
}

function macOsPrerequisites() {
  const blockers = [];
  const versions = { platform: process.platform };
  if (process.platform !== "darwin") {
    blockers.push("the macOS process-level smoke requires macOS (darwin)");
  }
  const nodeVersion = commandOutput(process.execPath, ["--version"]);
  versions.node = nodeVersion;
  if (!nodeVersion) blockers.push("Node.js is unavailable");
  else {
    const match = nodeVersion.match(/^v(\d+)\.(\d+)/);
    if (!match || Number(match[1]) < 22 || (Number(match[1]) === 22 && Number(match[2]) < 6)) {
      blockers.push("Node.js 22.6 or newer is required for TypeScript stripping");
    }
  }
  versions.npm = commandOutput("npm", ["--version"]);
  versions.cargo = commandOutput("cargo", ["--version"]);
  if (!versions.npm) blockers.push("npm is unavailable");
  if (!versions.cargo) blockers.push("cargo is unavailable");
  return { ok: blockers.length === 0, blockers, versions };
}

function waitMs(ms) {
  return new Promise((resolveWait) => setTimeout(resolveWait, ms));
}

function findStubInitialize(requestLog) {
  if (!existsSync(requestLog)) return null;
  for (const line of readFileSync(requestLog, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry?.method === "initialize") return entry;
    } catch {
      // The stub may be mid-write; the next poll reads the complete line.
    }
  }
  return null;
}

async function runMacOsProcessSmoke() {
  const startedAt = new Date().toISOString();
  const checks = macOsPrerequisites();
  if (!checks.ok) {
    const result = {
      status: "blocked",
      mode: "macos-process-level",
      summary: "macOS process-level launch smoke was not run; prerequisites are unavailable.",
      blockers: checks.blockers,
      prerequisites: checks.versions,
      note: "Process-level smoke only; no WebDriver or receipt is claimed.",
    };
    writeJson(join(artifactsRoot, "result.json"), result);
    writeJson(join(artifactsRoot, "latest.json"), {
      status: result.status,
      mode: result.mode,
      result: join(artifactsRoot, "result.json"),
    });
    console.error(`[native-e2e] BLOCKED: ${checks.blockers.join("; ")}`);
    return 2;
  }

  const runDir = mkdtempSync(join(artifactsRoot, "macos-"));
  currentRunDir = runDir;
  const paths = preparePaths(runDir);
  const commands = [];
  const tauriConfigPath = join(desktopRoot, "src-tauri", "tauri.conf.json");
  const tauriConfigBackup = existsSync(tauriConfigPath)
    ? readFileSync(tauriConfigPath)
    : null;
  const appLog = join(runDir, "app.log");
  let child = null;
  let status = "failed";
  let summary = "macOS process-level launch smoke failed before completion.";
  let failure;
  let initializeRequest = null;

  try {
    if (
      rebuild ||
      (!skipBuild &&
        (!existsSync(appBinary) || !existsSync(join(desktopRoot, "dist", "index.html"))))
    ) {
      if (skipBuild) throw new Error("--skip-build was set but the release app is missing");
      commands.push("npm run build:web");
      const webBuild = npmInvocation(["run", "build:web"]);
      const webBuildStatus = await runLogged(
        "build-web",
        webBuild.command,
        webBuild.args,
        desktopRoot,
        process.env,
        15 * 60_000,
      );
      if (webBuildStatus !== 0) {
        throw new Error(`npm run build:web failed with exit code ${webBuildStatus}`);
      }
      commands.push("node scripts/prepare-sidecar.mjs");
      const sidecarStatus = await runLogged(
        "prepare-sidecar",
        process.execPath,
        ["scripts/prepare-sidecar.mjs"],
        desktopRoot,
        process.env,
        5 * 60_000,
      );
      if (sidecarStatus !== 0) {
        throw new Error(`prepare-sidecar.mjs failed with exit code ${sidecarStatus}`);
      }
      commands.push("npm run tauri -- build --no-bundle");
      const tauriBuild = npmInvocation(["run", "tauri", "--", "build", "--no-bundle"]);
      const tauriBuildStatus = await runLogged(
        "build-tauri",
        tauriBuild.command,
        tauriBuild.args,
        desktopRoot,
        process.env,
        25 * 60_000,
      );
      if (tauriBuildStatus !== 0) {
        throw new Error(`cargo build failed with exit code ${tauriBuildStatus}`);
      }
    }
    if (!existsSync(appBinary)) {
      throw new Error(`release app binary is missing: ${appBinary}`);
    }

    const timeoutMs = Number(process.env.DIRGHA_MACOS_SMOKE_TIMEOUT_MS || "90000");
    const settleMs = Number(process.env.DIRGHA_MACOS_SMOKE_SETTLE_MS || "3000");
    commands.push(`${appBinary}  # DIRGHA_APP_SERVER_PATH=<stub>`);
    const log = openSync(appLog, "w");
    child = spawn(appBinary, [], {
      cwd: desktopRoot,
      env: runtimeEnv(paths),
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    closeSync(log);
    const forward = (stream) => {
      stream?.on("data", (chunk) => appendFileSync(appLog, chunk));
    };
    forward(child.stdout);
    forward(child.stderr);
    let exited = null;
    let spawnError = null;
    child.on("exit", (code, signal) => {
      exited = { code, signal };
    });
    child.on("error", (error) => {
      spawnError = error;
    });

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (spawnError) {
        throw new Error(`failed to launch ${appBinary}: ${spawnError.message}`);
      }
      if (exited) {
        throw new Error(
          `app exited before the stub received initialize (code=${exited.code}, signal=${exited.signal}): ${logTail(appLog)}`,
        );
      }
      initializeRequest = findStubInitialize(paths.requestLog);
      if (initializeRequest) break;
      await waitMs(500);
    }
    if (!initializeRequest) {
      throw new Error(
        `stub did not receive initialize within ${timeoutMs}ms: ${logTail(appLog)}`,
      );
    }

    const settleUntil = Date.now() + settleMs;
    while (Date.now() < settleUntil) {
      if (exited) {
        throw new Error(
          `app exited right after initialize (code=${exited.code}, signal=${exited.signal}): ${logTail(appLog)}`,
        );
      }
      await waitMs(250);
    }

    status = "passed";
    summary =
      "macOS process-level smoke passed: the Tauri app stayed up and the stub sidecar received initialize.";
  } catch (error) {
    failure = error;
    summary = error instanceof Error ? error.message : String(error);
  } finally {
    if (tauriConfigBackup) writeFileSync(tauriConfigPath, tauriConfigBackup);
    if (child) await stopProcess(child, appLog);
  }

  const result = {
    status,
    mode: "macos-process-level",
    summary,
    startedAt,
    completedAt: new Date().toISOString(),
    commit: commandOutput("git", ["rev-parse", "HEAD"], resolve(desktopRoot, "..")),
    platform: process.platform,
    prerequisites: checks.versions,
    commands,
    runDir,
    initializeRequest,
    artifacts: {
      result: join(runDir, "result.json"),
      appLog,
      stubRequestLog: paths.requestLog,
      stubState: paths.statePath,
    },
    ...(failure ? { failure: String(failure) } : {}),
    limitations: [
      "Process-level smoke only: launches the Tauri binary and checks it stays alive while the stub sidecar receives initialize.",
      "Not a WebDriver or Playwright run: no window interaction, screenshot, or launch-to-receipt flow is exercised on macOS.",
      "The sidecar is the deterministic local stub; no real model, network, or product tool execution is proven.",
    ],
  };
  writeJson(join(runDir, "result.json"), result);
  writeJson(join(artifactsRoot, "latest.json"), {
    status,
    mode: "macos-process-level",
    runDir,
    result: join(runDir, "result.json"),
  });
  console.log(`[native-e2e] ${status.toUpperCase()}: ${summary}`);
  console.log(`[native-e2e] artifacts: ${runDir}`);
  return status === "passed" ? 0 : 1;
}

function preparePaths(runDir) {
  const paths = {
    runDir,
    home: join(runDir, "home"),
    workspace: join(runDir, "workspace"),
    artifactDir: join(runDir, "evidence"),
    statePath: join(runDir, "stub-state.json"),
    requestLog: join(runDir, "stub-requests.jsonl"),
    wrapper: join(
      runDir,
      "bin",
      process.platform === "win32" ? "native-stub.cmd" : "native-stub",
    ),
  };
  for (const directory of [
    paths.home,
    paths.workspace,
    paths.artifactDir,
    dirname(paths.wrapper),
  ]) {
    mkdirSync(directory, { recursive: true });
  }
  writeFileSync(
    join(paths.workspace, "README.md"),
    "Isolated workspace for the Dirgha native Tauri smoke.\n",
  );
  if (process.platform === "win32") {
    writeFileSync(
      paths.wrapper,
      `@echo off\r\n"${process.execPath}" --experimental-strip-types "${harnessPath}" --stub\r\n`,
    );
  } else {
    writeFileSync(
      paths.wrapper,
      `#!/bin/sh\nexec ${shellQuote(process.execPath)} --experimental-strip-types ${shellQuote(harnessPath)} --stub\n`,
    );
    chmodSync(paths.wrapper, 0o755);
  }
  return paths;
}

function runtimeEnv(paths) {
  const windowsHome = {
    ...(process.platform === "win32"
      ? {
          USERPROFILE: paths.home,
          APPDATA: join(paths.home, "AppData", "Roaming"),
          LOCALAPPDATA: join(paths.home, "AppData", "Local"),
        }
      : {}),
  };
  for (const directory of Object.values(windowsHome)) {
    mkdirSync(directory, { recursive: true });
  }
  return {
    ...process.env,
    ...windowsHome,
    HOME: paths.home,
    XDG_CONFIG_HOME: join(paths.home, ".config"),
    XDG_DATA_HOME: join(paths.home, ".local", "share"),
    XDG_CACHE_HOME: join(paths.home, ".cache"),
    // App-server runtime home contract (vendored upstream names, read by
    // app_server/_upstream/core/config.py), not harness config.
    DEEPCODE_HOME: paths.home,
    DEEPCODE_SESSIONS_DIR: join(paths.home, "sessions"),
    DIRGHA_DATABASE_PATH: join(paths.runDir, "state.sqlite3"),
    DIRGHA_APP_SERVER_PATH: paths.wrapper,
    DIRGHA_NATIVE_STUB_WORKSPACE: paths.workspace,
    DIRGHA_NATIVE_STUB_ARTIFACT_DIR: paths.artifactDir,
    DIRGHA_NATIVE_STUB_STATE: paths.statePath,
    DIRGHA_NATIVE_STUB_REQUEST_LOG: paths.requestLog,
    DIRGHA_ARTIFACT_DIR: paths.artifactDir,
    LIBGL_ALWAYS_SOFTWARE: "1",
    WEBKIT_DISABLE_DMABUF_RENDERER: "1",
    NO_AT_BRIDGE: "1",
  };
}

function shellQuote(value) {
  return `'${value.replaceAll(`'`, `'\\''`)}'`;
}

function npmInvocation(args) {
  if (process.platform === "win32") {
    const npmCli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    if (existsSync(npmCli)) {
      return { command: process.execPath, args: [npmCli, ...args] };
    }
    return { command: "cmd.exe", args: ["/d", "/s", "/c", "npm", ...args] };
  }
  return { command: "npm", args };
}

async function freePort() {
  const { createServer } = await import("node:net");
  const server = createServer();
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : null;
  await new Promise((resolveClose, reject) =>
    server.close((error) => (error ? reject(error) : resolveClose())),
  );
  if (!port) throw new Error("could not allocate a loopback port");
  return port;
}

async function startDriver(
  command,
  args,
  baseUrl,
  env,
  logPath,
) {
  const log = openSync(logPath, "w");
  const child = spawn(command, args, {
    cwd: desktopRoot,
    env,
    stdio: ["ignore", log, log],
    detached: process.platform !== "win32",
  });
  closeSync(log);
  let spawnError = null;
  child.on("error", (error) => {
    spawnError = error;
  });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (spawnError) throw new Error(`could not start tauri-driver: ${spawnError.message}`);
    if (child.exitCode !== null) {
      throw new Error(
        `tauri-driver exited early (${child.exitCode}): ${logTail(logPath)}`,
      );
    }
    try {
      const response = await fetch(`${baseUrl}/status`, {
        signal: AbortSignal.timeout(1000),
      });
      if (response.ok) return { child, logPath, baseUrl };
    } catch {
      // Driver is still starting.
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
  }
  await stopProcess(child, logPath);
  throw new Error(`tauri-driver did not become ready: ${logTail(logPath)}`);
}

function killProcessTree(child, signal) {
  if (!child?.pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill.exe", ["/pid", String(child.pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    return;
  }
  process.kill(-child.pid, signal);
}

async function stopProcess(child, logPath) {
  if (!child || child.exitCode !== null) return;
  try {
    killProcessTree(child, "SIGTERM");
  } catch {
    // Already gone.
  }
  if (child.exitCode !== null) return;
  const exited = await Promise.race([
    new Promise((resolveExit) => child.once("exit", resolveExit)),
    new Promise((resolveTimeout) => setTimeout(resolveTimeout, 5000)),
  ]);
  if (exited === undefined && child.exitCode === null) {
    try {
      killProcessTree(child, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  if (child.exitCode === null) {
    console.error(`[native-e2e] warning: driver log tail: ${logTail(logPath)}`);
  }
}

function logTail(path) {
  if (!existsSync(path)) return "no log";
  return readFileSync(path, "utf8").trim().split("\n").slice(-20).join("\n");
}

function runLogged(
  name,
  command,
  args,
  cwd,
  env,
  timeoutMs,
) {
  const logPath = join(currentRunDir, `${name}.log`);
  return new Promise((resolveRun, reject) => {
    const log = openSync(logPath, "w");
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    closeSync(log);
    let settled = false;
    const forward = (stream, output) => {
      stream?.on("data", (chunk) => {
        appendFileSync(logPath, chunk);
        output.write(chunk);
      });
    };
    forward(child.stdout, process.stdout);
    forward(child.stderr, process.stderr);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        killProcessTree(child, "SIGKILL");
      } catch {
        // Already gone.
      }
      reject(new Error(`${name} timed out after ${timeoutMs}ms; see ${logPath}`));
    }, timeoutMs);
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveRun(code ?? 1);
    });
  });
}

async function runStubSelfTest() {
  const runDir = mkdtempSync(join(artifactsRoot, "stub-self-test-"));
  currentRunDir = runDir;
  const paths = preparePaths(runDir);
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", harnessPath, "--stub"],
    { env: runtimeEnv(paths), stdio: ["pipe", "pipe", "pipe"] },
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  const pending = new Map();
  let serial = 0;
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on(
    "line",
    (line) => {
      try {
        const frame = JSON.parse(line);
        if (typeof frame.id === "number" && pending.has(frame.id)) {
          const entry = pending.get(frame.id);
          pending.delete(frame.id);
          clearTimeout(entry.timer);
          if (frame.error) entry.reject(new Error(JSON.stringify(frame.error)));
          else entry.resolve(frame.result);
        }
      } catch {
        // The native test reports malformed frames; keep stderr for diagnostics.
      }
    },
  );
  const request = (method, params) =>
    new Promise((resolveRequest, reject) => {
      const id = ++serial;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`stub request timed out: ${method}`));
      }, 10_000);
      pending.set(id, { resolve: resolveRequest, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  try {
    const initialized = await request("initialize", {
      protocolVersion: "1.0",
      clientInfo: { name: "native-stub-self-test", version: "1" },
    });
    if (initialized.protocolVersion !== "1.0") throw new Error("bad handshake");
    const projects = await request("project/list", {});
    if (projects.projects.length !== 1) throw new Error("project was not seeded");
    const started = await request("thread/start", {
      projectId: projects.projects[0].id,
      title: "Stub self-test",
      mode: "code",
    });
    const turn = await request("turn/start", {
      threadId: started.thread.id,
      prompt: "stub self-test",
      messageId: "stub-self-test",
    });
    if (turn.turn.status !== "waiting_approval") {
      throw new Error("stub turn did not request approval");
    }
    const responded = await request("approval/respond", {
      approvalId: turn.approvals[0].id,
      decision: "approved_once",
    });
    if (responded.approval.status !== "approved_once") {
      throw new Error("stub approval was not recorded");
    }
    const artifact = await request("artifact/read", {
      artifactId: "native-artifact-1",
    });
    const receipt = JSON.parse(artifact.content);
    const canonical = stableStringify(receipt.action);
    const digest = `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
    if (receipt.actionDigest !== digest) throw new Error("receipt digest mismatch");
    const result = {
      status: "stub-only-passed",
      summary: "Local stdio stub handshake/turn/approval/receipt passed; no native window ran.",
      runDir,
      receiptPath: JSON.parse(readFileSync(paths.statePath, "utf8")).receiptPath,
      native: false,
    };
    writeJson(join(runDir, "result.json"), result);
    writeJson(join(artifactsRoot, "stub-self-test-latest.json"), result);
    console.log(`[native-e2e] STUB-ONLY PASS: ${runDir}`);
    child.stdin.end();
    return 0;
  } catch (error) {
    child.kill();
    const result = {
      status: "stub-only-failed",
      summary: String(error),
      stderr,
      runDir,
      native: false,
    };
    writeJson(join(runDir, "result.json"), result);
    console.error(`[native-e2e] STUB-ONLY FAIL: ${String(error)}`);
    return 1;
  }
}

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
  }
  const record = value;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",")}}`;
}
