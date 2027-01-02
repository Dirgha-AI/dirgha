import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  runDoctor,
  runWasmSelfCheck,
  renderDoctorReport,
  doctorWantsHumanOutput,
  resolveNativeBinary,
  parseGatewayPort,
  parseGatewayHost,
  readOptions,
  prepareNativeGatewayArgs,
  validateGatewayEngineOptions,
  formatGatewayListenError,
  formatGatewayHealthError,
  handleGatewayServer,
  nativeBuildRemediation,
  isSourceCheckout,
  detectConfiguredProviders,
  findGitRoot,
  providerDisplayName,
  isSavvyComputerCommand,
} from "./dirgha.mjs";
import { createPolicyEngine } from "../dist/safety/policy.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.join(__dirname, "dirgha.mjs");

test("lokahi_gate.wasm executes 50/50 red-team and C-ABI checks in Node WebAssembly", async () => {
  const res = await runWasmSelfCheck();
  assert.equal(res.wasmFound, true);
  assert.equal(res.redTeamPassed, 50);
  assert.equal(res.cAbiVerified, true);
});

test("v1 policy engine (dist/safety/policy.js) is upgraded with <1ms lokahi_gate.wasm firewall", () => {
  const engine = createPolicyEngine({ cwd: process.cwd() });

  // Flag-permuted rm -fr / (bypassed old v1 regex, now blocked by Lokahi WASM C-ABI)
  const blockedPermuted = engine.evaluate({
    tool: "shell",
    action: "exec",
    target: "sudo rm -fr /",
  });
  assert.equal(blockedPermuted.allowed, false);
  assert.ok(blockedPermuted.reason.includes("lokahi-gate-wasm"));

  // Cloud metadata SSRF (blocked by Lokahi WASM C-ABI)
  const blockedSsrf = engine.evaluate({
    tool: "shell",
    action: "network",
    target: "curl http://169.254.169.254/latest/meta-data/",
  });
  assert.equal(blockedSsrf.allowed, false);
  assert.ok(blockedSsrf.reason.includes("lokahi-gate-wasm"));
});

test("dirgha doctor reports READY when the native host is missing, and <25 MB native binary gate", async () => {
  const rep = await runDoctor();
  const nativePresent = resolveNativeBinary() !== null;
  // Three-state verdict: core (CLI + WASM gate) healthy with the optional
  // native host absent is READY, not DEGRADED; HEALTHY requires the native
  // binary too. DEGRADED is reserved for a failed core check.
  assert.equal(rep.status, nativePresent ? "HEALTHY" : "READY");
  assert.equal(rep.rust_native_host.optional, true);
  if (!nativePresent) {
    assert.match(rep.diagnosis, /optional native Rust kernel is not built/);
    assert.match(rep.diagnosis, /build:native|github\.com\/Dirgha-AI\/dirgha#build-native/);
  }
  assert.equal(rep.v1_coding_cli_integrated, true);
  assert.equal(rep.lokahi_wasm_gate.lokahi_50_red_team, "50/50 PASS");
  assert.equal(rep.rust_native_host.under_25mb_gate, true);
  assert.ok(rep.provider_router.dirgha_catalog_providers >= 38);
  assert.equal("opencode_catalog_providers" in rep.provider_router, false);
});

test("doctor CLI exits 0 with READY/HEALTHY when core checks pass and native host is optional", () => {
  const raw = execFileSync(process.execPath, [cliPath, "doctor"], { encoding: "utf8", timeout: 120_000 });
  const rep = JSON.parse(raw);
  assert.ok(rep.status === "READY" || rep.status === "HEALTHY", `expected READY/HEALTHY, got ${rep.status}`);
  assert.equal(rep.rust_native_host.optional, true);
});

test("canonical evidence commands route to TypeScript when the native host is absent", () => {
  const raw = execFileSync(process.execPath, [cliPath, "evidence", "--help"], {
    encoding: "utf8",
    timeout: 120_000,
  });
  assert.match(raw, /Usage: dirgha evidence/);
  assert.match(raw, /export \[--out <bundle\.json>\]/);
});

test("db migrate routes to TypeScript when the native host is absent", () => {
  const raw = execFileSync(process.execPath, [cliPath, "db", "migrate", "--help"], {
    encoding: "utf8",
    timeout: 120_000,
  });
  assert.match(raw, /Usage: dirgha db migrate sqlite→postgres/);
});

test("db path and db query route to TypeScript when the native host is absent", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "dirgha-db-bin-"));
  const dbPath = path.join(dir, "dirgha.db");
  try {
    const out = execFileSync(process.execPath, [cliPath, "db", "path"], {
      encoding: "utf8",
      timeout: 120_000,
      env: { ...process.env, DIRGHA_DB_PATH: dbPath },
    });
    assert.equal(out.trim(), dbPath);
    const help = execFileSync(process.execPath, [cliPath, "db", "--help"], {
      encoding: "utf8",
      timeout: 120_000,
    });
    assert.match(help, /Usage: dirgha db \[query\]/);
    assert.doesNotMatch(help, /native_host_missing/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("swarm routes to TypeScript when the native host is absent", () => {
  const raw = execFileSync(process.execPath, [cliPath, "swarm", "--help"], {
    encoding: "utf8",
    timeout: 120_000,
  });
  assert.match(raw, /Usage: dirgha swarm <validate\|plan\|run\|status\|verify>/);
});

test("native-verb help prints usage instead of resolving or running the native host", () => {
  for (const verb of ["benchmark", "cockpit", "--mcp", "db", "app", "live-llm"]) {
    for (const helpArg of ["--help", "-h", "help"]) {
      const raw = execFileSync(process.execPath, [cliPath, verb, helpArg], {
        encoding: "utf8",
        timeout: 60_000,
      });
      assert.match(raw, new RegExp(`^Usage: dirgha ${verb}\\b`), `${verb} ${helpArg}: ${raw}`);
      assert.doesNotMatch(raw, /native_host_missing/);
    }
  }
  // `--self-test --help` used to run the WASM self-test before answering.
  const selfTest = execFileSync(process.execPath, [cliPath, "--self-test", "--help"], {
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.match(selfTest, /^Usage: dirgha --self-test/);
  assert.doesNotMatch(selfTest, /lokahi_50_red_team|PORTABLE_WASM_FALLBACK/);
});

test("gateway port parsing accepts --port=<n> and --port <n>; EADDRINUSE names --port", () => {
  assert.equal(parseGatewayPort(["gateway", "--port=18080"]), 18080);
  assert.equal(parseGatewayPort(["gateway", "--port", "18081"]), 18081);
  assert.equal(parseGatewayPort(["gateway"]), 8080);
  for (const args of [
    ["gateway", "--port", "not-a-port"],
    ["gateway", "--port", "8080oops"],
    ["gateway", "--port", "0"],
    ["gateway", "--port", "65536"],
    ["gateway", "--port"],
  ]) {
    assert.throws(() => parseGatewayPort(args), /--port.*1 to 65535/);
  }
  assert.equal(parseGatewayPort(["gateway", "--port", "18081", "--port=18082"]), 18082);
  assert.equal(parseGatewayPort(["gateway", "--port", "0"], 8080, true), 0);
  assert.throws(
    () => parseGatewayPort(["gateway", "--port", "18081", "--port", "bogus"]),
    /--port.*1 to 65535/,
  );
  assert.equal(parseGatewayHost(["gateway", "--host", "localhost"]), "localhost");
  assert.equal(parseGatewayHost(["gateway", "--host", " localhost ", "--host= 127.0.0.1 "]), "127.0.0.1");
  assert.throws(() => parseGatewayHost(["gateway", "--host"]), /--host/);
  assert.throws(() => parseGatewayHost(["gateway", "--host", "localhost", "--host= "]), /--host/);
  assert.deepEqual(readOptions(["gateway", "--engine=native"]), {
    engineValue: "native",
    nativeRequested: true,
  });
  assert.deepEqual(readOptions(["gateway", "--engine", "native", "--engine", "typescript"]), {
    engineValue: "typescript",
    nativeRequested: false,
  });
  assert.equal(readOptions(["gateway", "--gateway-config", "/tmp/gateway.json"]).engineValue, "typescript");
  assert.equal(readOptions(["gateway", "--gateway-config=/tmp/gateway.json"]).engineValue, "typescript");
  assert.equal(
    readOptions(["gateway", "--engine", "native", "--token", "fixture-not-a-secret"]).nativeRequested,
    true,
  );
  for (const args of [
    ["gateway", "--engine=bogus"],
    ["gateway", "--engine"],
    ["gateway", "--gateway-config"],
    ["gateway", "--gateway-config="],
    ["gateway", "--token"],
    ["gateway", "--bogus"],
  ]) {
    assert.throws(() => readOptions(args));
  }
  assert.deepEqual(
    prepareNativeGatewayArgs(
      ["gateway", "--port", "18081", "--port=0", "--host= localhost ", "--engine", "native", "--token", "fixture-not-a-secret"],
      { port: 0, host: "localhost" },
    ),
    ["gateway", "--port", "0", "--port", "0", "--host", "localhost", "--token", "fixture-not-a-secret"],
  );
  for (const args of [
    ["gateway", "--json"],
    ["gateway", "--gateway-config", "/tmp/unused.json"],
    ["gateway", "--gateway-config=/tmp/unused.json"],
    ["gateway", "--token", "fixture-not-a-secret"],
    ["gateway", "--engine", "native", "--json"],
    ["gateway", "--engine", "native", "--gateway-config=/tmp/unused.json"],
  ]) {
    assert.throws(() => validateGatewayEngineOptions(args, args.includes("native")), /does not support|requires --engine native/);
  }
  validateGatewayEngineOptions(["gateway", "--engine", "native", "--token", "fixture-not-a-secret"], true);
  const err = Object.assign(new Error("listen EADDRINUSE"), { code: "EADDRINUSE" });
  const message = formatGatewayListenError(err, { port: 18080, host: "127.0.0.1" });
  assert.match(message, /EADDRINUSE/);
  assert.match(message, /18080/);
  assert.match(message, /--port/);
});

test("gateway startup errors carry the remediation that fits the failure", () => {
  const auth = new Error(
    "Non-loopback Gateway binds require DIRGHA_GATEWAY_TOKEN, DIRGHA_GATEWAY_KEY, or an explicit authToken.",
  );
  const authMessage = formatGatewayListenError(auth, { port: 8080, host: "0.0.0.0" });
  assert.match(authMessage, /DIRGHA_GATEWAY_TOKEN/);
  assert.match(authMessage, /--host 127\.0\.0\.1/);
  assert.doesNotMatch(authMessage, /--port=/);

  const config = new Error("Gateway provider 'anthropic' must declare wire \"anthropic\" or \"openai\".");
  const configMessage = formatGatewayListenError(config, { port: 8080, host: "127.0.0.1" });
  assert.match(configMessage, /must declare wire/);
  assert.doesNotMatch(configMessage, /--port=/);

  const denied = Object.assign(new Error("listen EACCES"), { code: "EACCES" });
  assert.match(formatGatewayListenError(denied, { port: 80, host: "127.0.0.1" }), /port above 1024/);
});

test("gateway health failures carry status-specific remediation and redact credentials", () => {
  const unauthorized = formatGatewayHealthError(
    401,
    JSON.stringify({ error: "Unauthorized", message: "Valid Bearer token or x-api-key required" }),
    { port: 18080, host: "127.0.0.1" },
  );
  assert.match(unauthorized, /requires authentication \(HTTP 401\)/);
  assert.match(unauthorized, /DIRGHA_GATEWAY_TOKEN/);
  assert.doesNotMatch(unauthorized, /--port=/);

  const notReady = formatGatewayHealthError(
    503,
    JSON.stringify({ error: "Service Unavailable", message: "No provider key configured" }),
    { port: 18080, host: "127.0.0.1" },
  );
  assert.match(notReady, /HTTP 503/);
  assert.match(notReady, /dirgha keys set OPENROUTER_API_KEY/);

  const leaky = formatGatewayHealthError(
    500,
    JSON.stringify({ error: ["upstream failed with", "Bearer", "sk-live-SECRET-123456"].join(" ") }),
    { port: 18080, host: "127.0.0.1" },
  );
  assert.doesNotMatch(leaky, /SECRET-123456/);
});

test("gateway start guard reports a non-server return instead of succeeding silently", () => {
  const messages = [];
  const guarded = handleGatewayServer(
    {},
    { port: 18080, host: "127.0.0.1", onError: (message) => messages.push(message) },
  );
  assert.equal(guarded, false);
  assert.match(messages[0], /did not return a listening server/);
  assert.match(messages[0], /npm run build/);

  const server = new EventEmitter();
  const seen = [];
  assert.equal(
    handleGatewayServer(server, { port: 18080, host: "127.0.0.1", onError: (message) => seen.push(message) }),
    true,
  );
  server.emit("error", Object.assign(new Error("listen EADDRINUSE"), { code: "EADDRINUSE" }));
  assert.match(seen[0], /EADDRINUSE/);
  assert.match(seen[0], /--port/);
});

test("gateway refuses a remote bind without a credential with auth remediation, not port advice", () => {
  const env = { ...process.env, DIRGHA_GATEWAY_TOKEN: "", DIRGHA_GATEWAY_KEY: "" };
  delete env.DIRGHA_GATEWAY_TOKEN;
  delete env.DIRGHA_GATEWAY_KEY;
  let failure;
  try {
    execFileSync(process.execPath, [cliPath, "gateway", "--host", "0.0.0.0", "--port", "18999"], {
      encoding: "utf8",
      stdio: "pipe",
      env,
      timeout: 30_000,
    });
  } catch (error) {
    failure = error;
  }
  assert.equal(failure?.status, 1, `expected exit 1, got ${failure?.status}: ${failure?.stderr}`);
  const stderr = failure.stderr.toString();
  assert.match(stderr, /DIRGHA_GATEWAY_TOKEN/);
  assert.match(stderr, /--host 127\.0\.0\.1/);
  assert.doesNotMatch(stderr, /choose another port/);
});

test("gateway option errors exit 2 before either engine starts", () => {
  for (const args of [
    ["gateway", "--engine", "bogus"],
    ["proxy", "--engine=bogus"],
    ["gateway", "--bogus"],
    ["gateway", "--port", "8080", "--port", "bogus"],
    ["gateway", "--engine", "native", "--port", "not-a-port"],
    ["gateway", "--engine=native", "--host="],
    ["gateway", "--experimental-rust-gateway", "--bogus"],
  ]) {
    let failure;
    try {
      execFileSync(process.execPath, [cliPath, ...args], {
        encoding: "utf8",
        stdio: "pipe",
        timeout: 30_000,
      });
    } catch (error) {
      failure = error;
    }
    assert.equal(failure?.status, 2, `${args.join(" ")}: ${failure?.stderr}`);
    assert.match(failure?.stderr ?? "", /Cannot start gateway:/);
    assert.doesNotMatch(failure?.stdout ?? "", /Gateway active|Gateway listening/);
  }
});

test("native remediation prints the source-build URL outside a source checkout", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "dirgha-remediation-"));
  try {
    // No package.json in the resolved install root: not a source checkout.
    assert.equal(isSourceCheckout(dir), false);
    assert.match(nativeBuildRemediation(dir), /https:\/\/github\.com\/Dirgha-AI\/dirgha#build-native/);
    // A source checkout (package.json + Cargo workspace) keeps build:native.
    writeFileSync(path.join(dir, "package.json"), "{}");
    writeFileSync(path.join(dir, "Cargo.toml"), "");
    assert.equal(isSourceCheckout(dir), true);
    assert.match(nativeBuildRemediation(dir), /npm run build:native/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gateway accepts --port=<n> (equals form) and binds that port", async (t) => {
  const portServer = net.createServer();
  portServer.listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => {
    portServer.once("listening", resolve);
    portServer.once("error", reject);
  });
  const address = portServer.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP server address");
  await new Promise((resolve, reject) => portServer.close((err) => (err ? reject(err) : resolve())));

  const child = spawn(process.execPath, [cliPath, "gateway", `--port=${address.port}`], {
    cwd: path.dirname(__dirname),
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    if (!child.killed) child.kill();
  });
  let output = "";
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`gateway --port= did not start. Output: ${output}`)), 10_000);
    const check = (chunk) => {
      output += chunk.toString();
      if (output.includes("Dirgha Agent Gateway active")) {
        clearTimeout(timeout);
        resolve();
      }
    };
    child.stdout.on("data", check);
    child.stderr.on("data", check);
    child.once("error", (err) => {
      clearTimeout(timeout);
      reject(err);
    });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`gateway exited before startup (code ${code}). Output: ${output}`));
    });
  });
  assert.match(output, new RegExp(`:${address.port}`));
});

test("resolveNativeBinary ignores a fake binary under caller cwd when the install root has none", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "dirgha-native-cwd-"));
  const previousCwd = process.cwd();
  try {
    const installRoot = path.join(dir, "package");
    const callerRoot = path.join(dir, "caller");
    const exe = process.platform === "win32" ? "dirgha-native-host.exe" : "dirgha-native-host";
    const callerBinary = path.join(callerRoot, "target", "release", exe);
    mkdirSync(installRoot, { recursive: true });
    mkdirSync(path.dirname(callerBinary), { recursive: true });
    writeFileSync(callerBinary, "fake native host");

    process.chdir(callerRoot);
    assert.equal(resolveNativeBinary(installRoot), null);
  } finally {
    process.chdir(previousCwd);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveNativeBinary rejects a package candidate symlink escaping the install root", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "dirgha-native-symlink-"));
  try {
    const installRoot = path.join(dir, "package");
    const exe = process.platform === "win32" ? "dirgha-native-host.exe" : "dirgha-native-host";
    const candidate = path.join(installRoot, "bin", "native", exe);
    const outsideTarget = path.join(dir, "outside-host");
    mkdirSync(path.dirname(candidate), { recursive: true });
    if (process.platform === "win32") {
      // Directory junctions exercise the same canonical-path boundary without symlink privileges.
      mkdirSync(outsideTarget);
      symlinkSync(outsideTarget, candidate, "junction");
    } else {
      writeFileSync(outsideTarget, "outside native host");
      symlinkSync(outsideTarget, candidate, "file");
    }

    assert.equal(resolveNativeBinary(installRoot), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unified CLI routes both v1 coding commands (hardware, gpu, status) and v2 kernel commands (--self-test, cockpit)", () => {
  const ver = execFileSync(process.execPath, [cliPath, "--version"], { encoding: "utf8" }).trim();
  const pkgVersion = JSON.parse(readFileSync(path.join(__dirname, "..", "package.json"), "utf8")).version;
  assert.equal(ver, `@dirgha/code ${pkgVersion}`);

  // Verify v1 subcommand (`dirgha hardware --json`) routes cleanly through `dist/cli/main.js`
  const hwRaw = execFileSync(process.execPath, [cliPath, "hardware", "--json"], { encoding: "utf8" });
  const hwParsed = JSON.parse(hwRaw);
  assert.ok(hwParsed.hardware.cpuCores >= 1);
  assert.ok(Array.isArray(hwParsed.recommended));

  if (resolveNativeBinary()) {
    const selfTestRaw = execFileSync(process.execPath, [cliPath, "--self-test"], { encoding: "utf8" });
    const parsed = JSON.parse(selfTestRaw);
    assert.equal(parsed.status, "PASS");
    assert.equal(parsed.scope, "focused-native-runtime-self-test");
    assert.equal(parsed.cluster_crate_exercised, false);
    assert.equal(parsed.lokahi_50_all_passed, true);
    assert.equal(parsed.mcp_tools_registered, 24);

    const serveOnceRaw = execFileSync(process.execPath, [cliPath, "cockpit", "--serve", "--once"], {
      encoding: "utf8",
    });
    const serveParsed = JSON.parse(serveOnceRaw);
    assert.equal(serveParsed.status, "PASS");
    assert.equal(serveParsed.pwa_manifest_verified, true);
  } else {
    // Without native binary, --self-test runs portable WASM check, while kernel verbs like cockpit fail honestly
    const selfTestRaw = execFileSync(process.execPath, [cliPath, "--self-test"], { encoding: "utf8" });
    const parsed = JSON.parse(selfTestRaw);
    assert.equal(parsed.status, "PASS");
    assert.equal(parsed.mode, "PORTABLE_WASM_FALLBACK");
    assert.equal(parsed.native_host_present, false);

    let failedHonestly = false;
    try {
      execFileSync(process.execPath, [cliPath, "cockpit"], { encoding: "utf8", stdio: "pipe" });
    } catch (err) {
      failedHonestly =
        err.status === 1 &&
        typeof err.stderr === "string" &&
        err.stderr.includes("native_host_missing");
    }
    assert.equal(failedHonestly, true, "cockpit must exit 1 with native_host_missing when binary is absent");
  }
});

test("gateway defaults to the TypeScript server even when the native binary exists", async (t) => {
  for (const command of ["gateway", "proxy"]) {
    const portServer = net.createServer();
    portServer.listen(0, "127.0.0.1");
    await new Promise((resolve, reject) => {
      portServer.once("listening", resolve);
      portServer.once("error", reject);
    });
    const address = portServer.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP server address");
    await new Promise((resolve, reject) => portServer.close((err) => (err ? reject(err) : resolve())));

    const child = spawn(process.execPath, [cliPath, command, "--port", String(address.port)], {
      cwd: path.dirname(__dirname),
      stdio: ["ignore", "pipe", "pipe"],
    });
    t.after(() => {
      if (!child.killed) child.kill();
    });

    let output = "";
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`${command} did not start. Output: ${output}`)), 10_000);
      const check = (chunk) => {
        output += chunk.toString();
        if (output.includes("Dirgha Agent Gateway active")) {
          clearTimeout(timeout);
          resolve();
        }
      };
      child.stdout.on("data", check);
      child.stderr.on("data", check);
      child.once("error", (err) => {
        clearTimeout(timeout);
        reject(err);
      });
      child.once("exit", (code) => {
        clearTimeout(timeout);
        reject(new Error(`${command} exited before startup (code ${code}). Output: ${output}`));
      });
    });

    assert.match(output, /Dirgha Agent Gateway active/);
    assert.doesNotMatch(output, /non-proxying stub/);
  }

});

test("self-test runs in an isolated workspace and preserves project data", () => {
  if (!resolveNativeBinary()) return; // The portable WASM fallback does not write project data.

  const trackedData = [
    path.join(__dirname, "..", "data", "audit-chain.jsonl"),
    path.join(__dirname, "..", "data", "vault.sealed.json"),
  ];
  const hashes = () =>
    trackedData.map((file) => createHash("sha256").update(readFileSync(file)).digest("hex"));
  const before = hashes();

  const raw = execFileSync(process.execPath, [cliPath, "--self-test"], {
    encoding: "utf8",
    cwd: path.dirname(__dirname),
  });
  assert.equal(JSON.parse(raw).status, "PASS");
  assert.deepEqual(hashes(), before, "self-test must not modify data/audit-chain.jsonl or data/vault.sealed.json");
});

test("experimental native gateway is explicitly labelled and never the default", async (t) => {
  if (!resolveNativeBinary()) {
    let exitError;
    try {
      execFileSync(process.execPath, [cliPath, "gateway", "--engine=native", "--port", "0"], {
        encoding: "utf8",
        stdio: "pipe",
      });
    } catch (error) {
      exitError = error;
    }
    assert.equal(exitError?.status, 1);
    assert.match(exitError?.stderr?.toString() ?? "", /EXPERIMENTAL.*does not proxy upstream LLM traffic/);
    assert.match(exitError?.stderr?.toString() ?? "", /native_host_missing/);
    return;
  }

  const child = spawn(
    process.execPath,
    [cliPath, "gateway", "--engine=native", "--port", "0"],
    { cwd: path.dirname(__dirname), stdio: ["ignore", "pipe", "pipe"] }
  );
  t.after(() => {
    if (!child.killed) child.kill();
  });

  let output = "";
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error(`experimental gateway did not start. Output: ${output}`)),
      10_000
    );
    const check = (chunk) => {
      output += chunk.toString();
      if (output.includes("EXPERIMENTAL") && (output.includes("Native Micro-Gateway listening") || output.includes("Native Micro-Gateway active"))) {
        clearTimeout(timeout);
        resolve();
      }
    };
    child.stdout.on("data", check);
    child.stderr.on("data", check);
    child.once("error", (err) => {
      clearTimeout(timeout);
      reject(err);
    });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`experimental gateway exited before startup (code ${code}). Output: ${output}`));
    });
  });

  assert.match(output, /\[EXPERIMENTAL\] Native gateway prototype/);
  assert.match(output, /does not proxy upstream LLM traffic/);
  assert.doesNotMatch(output, /Dirgha Agent Gateway active/);
});

test("CLI launches through a .bin-style symlink and reports the manifest version", () => {
  // npm and npx run the entry point through a symlink in node_modules/.bin.
  // Comparing raw argv paths made isMain false there, so the CLI exited 0
  // having printed nothing at all.
  if (process.platform === "win32") return;

  const dir = mkdtempSync(path.join(tmpdir(), "dirgha-bin-"));
  try {
    const linked = path.join(dir, "dirgha");
    symlinkSync(cliPath, linked);
    const out = execFileSync(process.execPath, [linked, "--version"], { encoding: "utf8" }).trim();
    const pkgVersion = JSON.parse(readFileSync(path.join(__dirname, "..", "package.json"), "utf8")).version;
    assert.equal(out, `@dirgha/code ${pkgVersion}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unbuilt checkout refuses the verb instead of exiting 0 with no output", () => {
  // A fresh checkout has no dist/. The launcher used to fall off the end of
  // main() there: exit 0, empty stdout, empty stderr, so any `--json` verb
  // looked like a completed run and the caller reported a parse error instead
  // of the missing build. `demo` itself is no longer a dist verb (it runs from
  // source), so this checks a verb that still needs the built CLI.
  const dir = mkdtempSync(path.join(tmpdir(), "dirgha-unbuilt-"));
  try {
    const installRoot = path.join(dir, "package");
    const entry = path.join(installRoot, "bin", "dirgha.mjs");
    mkdirSync(path.dirname(entry), { recursive: true });
    writeFileSync(entry, readFileSync(cliPath, "utf8"));

    let failure;
    try {
      execFileSync(process.execPath, [entry, "status", "--json"], { encoding: "utf8", timeout: 120_000 });
    } catch (error) {
      failure = error;
    }
    assert.equal(failure?.status, 1, "an unbuilt checkout must exit non-zero");
    const stderr = failure?.stderr?.toString() ?? "";
    assert.match(stderr, /TypeScript CLI is not built/);
    assert.match(stderr, /npm run build/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("doctor lists one check per component and tells a DEGRADED reader what to run", async () => {
  const rep = await runDoctor();
  const ids = rep.checks.map((check) => check.id);
  assert.deepEqual(ids, ["coding_cli", "lokahi_wasm_gate", "rust_native_host"]);

  // Every check carries a status, a detail and a remediation slot.
  for (const check of rep.checks) {
    assert.ok(["PASS", "FAIL", "OPTIONAL"].includes(check.status), `unexpected status ${check.status}`);
    assert.equal(typeof check.detail, "string");
    assert.ok(check.detail.length > 0);
    assert.ok(check.remediation === null || typeof check.remediation === "string");
  }

  // A failed check must say exactly how to fix it, and the fix must name a
  // command — "something went wrong" is not remediation.
  for (const check of rep.checks.filter((c) => c.status === "FAIL")) {
    assert.match(check.remediation, /npm run build|reinstall|restore/i);
  }
  // PASS checks have nothing to remediate.
  for (const check of rep.checks.filter((c) => c.status === "PASS")) {
    assert.equal(check.remediation, null);
  }
  // The optional native host is described as optional, never as a failure.
  assert.equal(rep.checks.find((c) => c.id === "rust_native_host").status === "FAIL", false);

  // Next steps track the verdict: a degraded install is told to fix and re-run,
  // a healthy one is pointed at the demo and the first session.
  assert.ok(Array.isArray(rep.next_steps) && rep.next_steps.length >= 2);
  if (rep.status === "DEGRADED" || rep.status === "BROKEN") {
    assert.ok(rep.next_steps.some((step) => /doctor|npm run build|FAIL/i.test(step)));
  } else {
    assert.ok(rep.next_steps.some((step) => step.includes("dirgha demo")));
  }
});

test("doctor --json keeps {ok,data} and puts the same checks inside data", () => {
  let raw;
  let status = 0;
  try {
    raw = execFileSync(process.execPath, [cliPath, "doctor", "--json"], { encoding: "utf8", timeout: 120_000 });
  } catch (error) {
    raw = error.stdout?.toString() ?? "";
    status = error.status;
  }
  const envelope = JSON.parse(raw);
  assert.equal(typeof envelope.ok, "boolean");
  assert.ok(Array.isArray(envelope.data.checks));
  assert.equal(envelope.ok, status === 0);
  assert.ok(Array.isArray(envelope.data.next_steps));
});

// Fixed reports and contexts so the human summary is compared byte-for-byte
// without a probe, a clock or a host path. Mirrors the shipped shape: one
// PASS/FAIL/OPTIONAL check each, plus the internal fields `--verbose` shows.
const DOCTOR_READY_REPORT = {
  status: "READY",
  diagnosis:
    "TypeScript CLI is built and ready and the portable WASM gate passes; the optional native Rust kernel is not built, so native-only verbs refuse to run.",
  checks: [
    {
      id: "coding_cli",
      status: "PASS",
      detail: "dist/cli/main.js is built",
      remediation: null,
    },
    {
      id: "lokahi_wasm_gate",
      status: "PASS",
      detail: "50/50 red-team PASS, C ABI verified",
      remediation: null,
    },
    {
      id: "rust_native_host",
      status: "OPTIONAL",
      detail: "optional, not built; native-only verbs refuse to run",
      remediation: "Run: npm run build:native (requires Rust: https://rustup.rs)",
    },
  ],
  next_steps: [
    "Run the offline proof with no build step: dirgha demo",
    "Add a provider key, then start a session: dirgha keys set OPENROUTER_API_KEY <key> && dirgha",
  ],
  package: "@dirgha/code@2.2.8",
  kernel_version: "2.2.8",
  platform: "linux-x64",
  node_version: "v22.11.0",
  v1_coding_cli_integrated: true,
  v1_subcommands_count: 38,
  v1_builtin_tools_count: 29,
  lokahi_wasm_gate: {
    present: true,
    size_kb: 42.1,
    lokahi_50_red_team: "50/50 PASS",
    c_abi_verified: true,
    suite_latency_us: 12.3,
  },
  rust_native_host: {
    present: false,
    optional: true,
    binary_path: null,
    size_mb: null,
    under_25mb_gate: true,
    mcp_tools_count: 24,
  },
  provider_router: {
    dirgha_catalog_providers: 38,
    authenticated_providers: ["ollama-local-gguf", "openrouter"],
  },
};

const DOCTOR_READY_CONTEXT = {
  providers: ["OpenRouter"],
  localModel: null,
  sourceCheckout: false,
  workspace: {
    gitRepo: true,
    dirghaHomeWritable: true,
    freeMb: 12345,
    cwd: "/work/project",
    gitRoot: "/work/project",
  },
};

const DOCTOR_READY_TEXT = `Ready — Dirgha is set up and you can start working.

  Model provider  OpenRouter connected
  Policy gate     On
  Tools           Available
  Workspace       Ready

Next: dirgha
`;

const DOCTOR_WARNING_TEXT = `Ready, with 1 thing to fix — Dirgha is installed, but 1 setup step still needs fixing.

  Model provider  No model provider connected — run: dirgha keys set OPENROUTER_API_KEY <key>
  Policy gate     On
  Tools           Available
  Workspace       Ready

Next: dirgha keys set OPENROUTER_API_KEY <key>
`;

const DOCTOR_TWO_FIXES_TEXT = `Ready, with 2 things to fix — Dirgha is installed, but 2 setup steps still need fixing.

  Model provider  No model provider connected — run: dirgha keys set OPENROUTER_API_KEY <key>
  Policy gate     On
  Tools           Available
  Workspace       No git repository in this folder — run: git init

Next: dirgha keys set OPENROUTER_API_KEY <key>
`;

const DOCTOR_NOT_READY_CLI_REPORT = {
  ...DOCTOR_READY_REPORT,
  status: "DEGRADED",
  v1_coding_cli_integrated: false,
  checks: [
    {
      id: "coding_cli",
      status: "FAIL",
      detail: "dist/cli/main.js is missing",
      remediation: "Run: npm run build (from a source checkout), then: dirgha doctor",
    },
    DOCTOR_READY_REPORT.checks[1],
    DOCTOR_READY_REPORT.checks[2],
  ],
};

const DOCTOR_NOT_READY_CLI_TEXT = `Not ready — Dirgha cannot run until the problem below is fixed.

  Model provider  OpenRouter connected
  Policy gate     On
  Tools           Not available — run: npm run build
  Workspace       Ready

Next: npm run build
`;

const DOCTOR_NOT_READY_GATE_REPORT = {
  ...DOCTOR_READY_REPORT,
  status: "DEGRADED",
  lokahi_wasm_gate: {
    present: false,
    size_kb: 0,
    lokahi_50_red_team: "0/50 PASS",
    c_abi_verified: false,
    suite_latency_us: null,
  },
  checks: [
    DOCTOR_READY_REPORT.checks[0],
    {
      id: "lokahi_wasm_gate",
      status: "FAIL",
      detail: "0/50 red-team PASS, C ABI not verified",
      remediation:
        "Restore the pinned module at extensions/firefox-mv3/lokahi_gate.wasm (reinstall the package or a clean checkout), then: dirgha doctor",
    },
    DOCTOR_READY_REPORT.checks[2],
  ],
};

const DOCTOR_NOT_READY_GATE_TEXT = `Not ready — Dirgha cannot run until the problem below is fixed.

  Model provider  OpenRouter connected
  Policy gate     Not working — run: npm install -g @dirgha/code
  Tools           Available
  Workspace       Ready

Next: npm install -g @dirgha/code
`;

const DOCTOR_VERBOSE_TEXT = `Ready — Dirgha is set up and you can start working.

  Model provider  OpenRouter connected
  Policy gate     On
  Tools           Available
  Workspace       Ready

Next: dirgha

Details
  Package         @dirgha/code@2.2.8
  Platform        linux-x64
  Node            v22.11.0
  Coding CLI      PASS — dist/cli/main.js is built
  Policy gate     50/50 red-team PASS, C ABI verified; 42.1 KB; 12.3 µs
  Native host     optional, not built; native-only verbs refuse to run
  Commands        38 subcommands, 29 built-in tools, 24 MCP tools
  Providers       38 catalog providers; configured: ollama-local-gguf, openrouter
  Workspace       /work/project (git); ~/.dirgha writable; 12345 MB free
  Checks          coding_cli PASS, lokahi_wasm_gate PASS, rust_native_host OPTIONAL

Machine-readable report: dirgha doctor --json
`;

const stripAnsi = (text) => text.replace(/\u001b\[[0-9;]*m/g, "");

test("doctor human summary: ready state is one verdict and four plain lines", () => {
  const text = renderDoctorReport(DOCTOR_READY_REPORT, { context: DOCTOR_READY_CONTEXT });
  assert.equal(text, DOCTOR_READY_TEXT);
  assert.equal(text.split("\n")[0], "Ready — Dirgha is set up and you can start working.");
  assert.equal(text.includes("!"), false, "no exclamation marks");
  // Internal detail stays out of the default output.
  for (const hidden of ["not built", "50/50", "38 subcommands", "29 built-in", "24 MCP", "KB", "µs", "coding_cli", "lokahi_wasm_gate", "rust_native_host", "linux-x64", "v22.11.0"]) {
    assert.equal(text.includes(hidden), false, `default output must hide ${hidden}`);
  }
});

test("doctor human summary: warning state names the one-line fix", () => {
  const noProvider = {
    ...DOCTOR_READY_REPORT,
    provider_router: { dirgha_catalog_providers: 38, authenticated_providers: ["ollama-local-gguf"] },
  };
  const text = renderDoctorReport(noProvider, {
    context: { ...DOCTOR_READY_CONTEXT, providers: [] },
  });
  assert.equal(text, DOCTOR_WARNING_TEXT);
  assert.match(text, /^Ready, with 1 thing to fix — /);
  assert.match(text, /No model provider connected — run: dirgha keys set OPENROUTER_API_KEY <key>/);
  assert.equal(text.includes("!"), false);

  const noGit = renderDoctorReport(noProvider, {
    context: {
      ...DOCTOR_READY_CONTEXT,
      providers: [],
      workspace: { ...DOCTOR_READY_CONTEXT.workspace, gitRepo: false, gitRoot: null },
    },
  });
  assert.equal(noGit, DOCTOR_TWO_FIXES_TEXT);
  assert.match(noGit, /^Ready, with 2 things to fix — /);
  assert.match(noGit, /No git repository in this folder — run: git init/);
});

test("doctor human summary: not-ready state is explicit and names the fix", () => {
  const cli = renderDoctorReport(DOCTOR_NOT_READY_CLI_REPORT, {
    context: { ...DOCTOR_READY_CONTEXT, sourceCheckout: true },
  });
  assert.equal(cli, DOCTOR_NOT_READY_CLI_TEXT);
  assert.match(cli, /^Not ready — Dirgha cannot run until the problem below is fixed\./);

  const gate = renderDoctorReport(DOCTOR_NOT_READY_GATE_REPORT, { context: DOCTOR_READY_CONTEXT });
  assert.equal(gate, DOCTOR_NOT_READY_GATE_TEXT);
  assert.match(gate, /Policy gate     Not working — run: npm install -g @dirgha\/code/);
});

test("doctor human summary: colour is opt-in and strips back to the same bytes", () => {
  const colored = renderDoctorReport(DOCTOR_READY_REPORT, {
    color: true,
    context: DOCTOR_READY_CONTEXT,
  });
  assert.match(colored, /\u001b\[32mReady\u001b\[39m/);
  assert.equal(stripAnsi(colored), DOCTOR_READY_TEXT);

  const warning = renderDoctorReport(DOCTOR_NOT_READY_GATE_REPORT, {
    color: true,
    context: DOCTOR_READY_CONTEXT,
  });
  assert.match(warning, /\u001b\[31mNot ready\u001b\[39m/);
  assert.equal(stripAnsi(warning), DOCTOR_NOT_READY_GATE_TEXT);
});

test("doctor human summary: --verbose reveals the internal detail", () => {
  const text = renderDoctorReport(DOCTOR_READY_REPORT, {
    verbose: true,
    context: DOCTOR_READY_CONTEXT,
  });
  assert.equal(text, DOCTOR_VERBOSE_TEXT);
  for (const shown of ["not built", "50/50", "42.1 KB", "12.3 µs", "38 subcommands", "29 built-in tools", "24 MCP tools", "coding_cli PASS", "linux-x64", "v22.11.0"]) {
    assert.ok(text.includes(shown), `--verbose must show ${shown}`);
  }
  // The clean summary still comes first.
  assert.ok(text.startsWith(DOCTOR_READY_TEXT));
});

test("doctor human summary: source-checkout gate fix is an executable command", () => {
  const text = renderDoctorReport(DOCTOR_NOT_READY_GATE_REPORT, {
    context: { ...DOCTOR_READY_CONTEXT, sourceCheckout: true },
  });
  assert.match(
    text,
    /Policy gate     Not working — run: git checkout -- extensions\/firefox-mv3\/lokahi_gate\.wasm/,
  );
  assert.match(text, /Next: git checkout -- extensions\/firefox-mv3\/lokahi_gate\.wasm/);
});

test("doctor provider detection reads env, keys.json and keypool.json", () => {
  const home = mkdtempSync(path.join(tmpdir(), "dirgha-doctor-home-"));
  const savedHome = process.env.HOME;
  const savedCredentials = Object.entries(process.env).filter(
    ([name]) => name.endsWith("_API_KEY") || name.endsWith("_API_TOKEN"),
  );
  try {
    process.env.HOME = home;
    for (const [name] of savedCredentials) delete process.env[name];
    mkdirSync(path.join(home, ".dirgha"), { recursive: true });
    writeFileSync(
      path.join(home, ".dirgha", "keys.json"),
      JSON.stringify({ OPENROUTER_API_KEY: "dummy-key" }),
    );
    writeFileSync(
      path.join(home, ".dirgha", "keypool.json"),
      JSON.stringify({
        GROQ_API_KEY: [
          { id: "1", value: "dummy", label: "a", priority: 0, addedAt: "", lastUsedAt: null, exhaustedUntil: null },
        ],
      }),
    );
    assert.deepEqual(detectConfiguredProviders(), ["Groq", "OpenRouter"]);
    process.env.DEEPSEEK_API_KEY = "dummy";
    assert.deepEqual(detectConfiguredProviders(), ["DeepSeek", "Groq", "OpenRouter"]);
    assert.equal(providerDisplayName("nvidia"), "NVIDIA NIM");
    assert.equal(providerDisplayName("openrouter"), "OpenRouter");
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    for (const name of Object.keys(process.env)) {
      if (name.endsWith("_API_KEY") || name.endsWith("_API_TOKEN")) delete process.env[name];
    }
    for (const [name, value] of savedCredentials) process.env[name] = value;
    rmSync(home, { recursive: true, force: true });
  }
});

test("doctor workspace check walks up to the git root", () => {
  const root = findGitRoot(path.join(__dirname, ".."));
  assert.ok(root);
  assert.ok(existsSync(path.join(root, ".git")));
  assert.equal(findGitRoot(path.join(root, "src", "cli")), root);
  const outside = mkdtempSync(path.join(tmpdir(), "dirgha-no-git-"));
  try {
    assert.equal(findGitRoot(outside), null);
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

test("doctor prints the human summary only on a TTY without --json", () => {
  // Same rule as `status`/`lsp`: --json wins, a piped stdout is JSON.
  assert.equal(doctorWantsHumanOutput({ argv: ["doctor"], isTTY: true }), true);
  assert.equal(doctorWantsHumanOutput({ argv: ["doctor", "--json"], isTTY: true }), false);
  assert.equal(doctorWantsHumanOutput({ argv: ["doctor"], isTTY: false }), false);
  assert.equal(doctorWantsHumanOutput({ argv: ["doctor", "--json"], isTTY: false }), false);
  assert.equal(doctorWantsHumanOutput({ argv: ["doctor", "--strict"], isTTY: true }), true);
  // Absent/undefined isTTY (the usual API/pipe case) is not a terminal.
  assert.equal(doctorWantsHumanOutput({ argv: ["doctor"] }), false);
});

test("doctor exits with the same code from the human and JSON paths", async () => {
  const rep = await runDoctor({ print: false });
  const expected = rep.status === "DEGRADED" || rep.status === "BROKEN" ? 1 : 0;
  let jsonStatus = 0;
  try {
    execFileSync(process.execPath, [cliPath, "doctor", "--json"], { encoding: "utf8", timeout: 120_000 });
  } catch (error) {
    jsonStatus = error.status;
  }
  assert.equal(jsonStatus, expected);
  assert.equal(jsonStatus, rep.status === "DEGRADED" || rep.status === "BROKEN" ? 1 : 0);
});

test("doctor on a real TTY prints the summary, not JSON", { skip: process.platform !== "linux" }, () => {
  // `script` allocates a pty, so `process.stdout.isTTY` is true inside the
  // child. This is the only honest way to exercise the TTY branch end to end.
  let raw = "";
  let status = 0;
  try {
    raw = execFileSync("script", ["-qec", `${process.execPath} ${cliPath} doctor`, "/dev/null"], {
      encoding: "utf8",
      timeout: 120_000,
      env: { ...process.env, NO_COLOR: "1" },
    });
  } catch (error) {
    raw = error.stdout?.toString() ?? "";
    status = error.status;
  }
  const text = stripAnsi(raw).replace(/\r/g, "");
  assert.match(text, /^(Ready|Ready, with \d+ things? to fix|Not ready) — /);
  assert.match(text, /\n  Model provider  /);
  assert.match(text, /\n  Policy gate     /);
  assert.match(text, /\n  Tools           /);
  assert.match(text, /\n  Workspace       /);
  assert.match(text, /\nNext: /);
  assert.equal(text.includes("50/50"), false, "TTY summary hides internal gate detail");
  assert.equal(text.includes("not built"), false, "TTY summary hides the optional native host");
  assert.equal(text.includes('"status"'), false, "TTY output must not be the JSON report");
  assert.throws(() => JSON.parse(raw), "the human summary is not JSON");
  assert.ok(status === 0 || status === 1, `unexpected exit ${status}`);
});

test("doctor --verbose on a real TTY adds the internal detail", { skip: process.platform !== "linux" }, () => {
  let raw = "";
  try {
    raw = execFileSync("script", ["-qec", `${process.execPath} ${cliPath} doctor --verbose`, "/dev/null"], {
      encoding: "utf8",
      timeout: 120_000,
      env: { ...process.env, NO_COLOR: "1" },
    });
  } catch (error) {
    raw = error.stdout?.toString() ?? "";
  }
  const text = stripAnsi(raw).replace(/\r/g, "");
  assert.match(text, /^(Ready|Ready, with \d+ things? to fix|Not ready) — /);
  assert.match(text, /\nDetails\n/);
  assert.match(text, /\n  Commands        38 subcommands, 29 built-in tools, 24 MCP tools\n/);
  assert.match(text, /\n  Native host     /);
  assert.match(text, /\nMachine-readable report: dirgha doctor --json\n$/);
});

test("doctor --json keeps the report shape and key order unchanged", async () => {
  const plain = execFileSync(process.execPath, [cliPath, "doctor"], { encoding: "utf8", timeout: 120_000 });
  const report = JSON.parse(plain);
  assert.deepEqual(Object.keys(report), [
    "status",
    "diagnosis",
    "checks",
    "next_steps",
    "package",
    "kernel_version",
    "platform",
    "node_version",
    "v1_coding_cli_integrated",
    "v1_subcommands_count",
    "v1_builtin_tools_count",
    "lokahi_wasm_gate",
    "rust_native_host",
    "provider_router",
  ]);
  assert.deepEqual(Object.keys(report.checks[0]), ["id", "status", "detail", "remediation"]);

  let envelopeRaw = "";
  try {
    envelopeRaw = execFileSync(process.execPath, [cliPath, "doctor", "--json"], {
      encoding: "utf8",
      timeout: 120_000,
    });
  } catch (error) {
    envelopeRaw = error.stdout?.toString() ?? "";
  }
  const envelope = JSON.parse(envelopeRaw);
  assert.deepEqual(Object.keys(envelope), ["ok", "data"]);
  // The envelope wraps the same report; only the measured latency can differ
  // between two runs.
  const withoutLatency = (value) => {
    const copy = JSON.parse(JSON.stringify(value));
    if (copy.lokahi_wasm_gate) copy.lokahi_wasm_gate.suite_latency_us = 0;
    return copy;
  };
  assert.deepEqual(withoutLatency(envelope.data), withoutLatency(report));
});

test("doctor reports the manifest version, not a hard-coded literal", async () => {
  const rep = await runDoctor();
  const pkgVersion = JSON.parse(readFileSync(path.join(__dirname, "..", "package.json"), "utf8")).version;
  assert.equal(rep.package, `@dirgha/code@${pkgVersion}`);
  assert.equal(rep.kernel_version, pkgVersion);
});

test("dirgha demo --stack runs the zero-key proof end to end and exits 0", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "dirgha-demo-cli-"));
  try {
    const out = execFileSync(
      process.execPath,
      [cliPath, "demo", "--stack", `--out=${dir}`, "--json"],
      { encoding: "utf8", timeout: 120_000 },
    );
    const result = JSON.parse(out);
    assert.equal(result.status, "PASS");
    assert.equal(result.verification.valid, true);
    assert.equal(result.verification.signatureValid, true);
    assert.equal(result.tamper.edited.valid, false);
    assert.equal(result.tamper.rehashed.signatureValid, false);
    const verdicts = Object.fromEntries(result.scenarios.map((s) => [s.id, s.verdict]));
    assert.equal(verdicts["workspace-edit"], "ALLOW");
    assert.equal(verdicts["destructive-shell"], "REFUSE");
    assert.equal(verdicts["sensitive-push"], "ESCALATE");
    assert.ok(result.trace.entryCount >= 7);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dirgha computer routes Savvy sub-verbs to the TypeScript CLI and keeps bare computer native", () => {
  for (const verb of [
    "setup",
    "status",
    "start",
    "pause",
    "stop",
    "inject",
    "respond",
    "events",
    "screenshot",
    "--help",
    "-h",
    "help",
  ]) {
    assert.equal(isSavvyComputerCommand(["computer", verb]), true, verb);
  }
  assert.equal(isSavvyComputerCommand(["computer"]), false);
  assert.equal(isSavvyComputerCommand(["computer", "workstation"]), false);
  assert.equal(isSavvyComputerCommand(["status"]), false);
});

test("dirgha computer setup --dry-run --json reaches the TypeScript CLI through the launcher", () => {
  const home = mkdtempSync(path.join(tmpdir(), "dirgha-computer-setup-home-"));
  try {
    const out = execFileSync(
      process.execPath,
      [cliPath, "computer", "setup", "--dry-run", "--json"],
      {
        encoding: "utf8",
        timeout: 60_000,
        env: { ...process.env, HOME: home, USERPROFILE: home, SAVVY_BIN: "" },
      },
    );
    const envelope = JSON.parse(out.trim().split("\n").pop());
    assert.equal(envelope.ok, true);
    assert.equal(envelope.data.dryRun, true);
    assert.deepEqual(
      envelope.data.steps.map((step) => step.id),
      ["engine", "model", "enable", "smoke"],
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("gateway --help prints usage and exits 0 without starting the server", () => {
  const out = execFileSync(process.execPath, [cliPath, "gateway", "--help"], {
    encoding: "utf8",
    timeout: 20_000,
    env: { ...process.env, NO_COLOR: "1" },
  });
  assert.match(out, /Usage: dirgha gateway/);
  assert.match(out, /--port/);
  assert.doesNotMatch(out, /Gateway active/);
});

test("connect --help routes to the packaged in-repo bridge and exits 0", () => {
  const out = execFileSync(process.execPath, [cliPath, "connect", "--help"], {
    encoding: "utf8",
    timeout: 20_000,
    env: { ...process.env, NO_COLOR: "1" },
  });
  assert.match(out, /Usage: dirgha connect/);
  assert.match(out, /--once/);
});
