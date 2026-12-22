import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  formatGatewayListenError,
  nativeBuildRemediation,
  isSourceCheckout,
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

test("gateway port parsing accepts --port=<n> and --port <n>; EADDRINUSE names --port", () => {
  assert.equal(parseGatewayPort(["gateway", "--port=18080"]), 18080);
  assert.equal(parseGatewayPort(["gateway", "--port", "18081"]), 18081);
  assert.equal(parseGatewayPort(["gateway"]), 8080);
  assert.equal(parseGatewayPort(["gateway", "--port=not-a-port"]), 8080);
  const err = Object.assign(new Error("listen EADDRINUSE"), { code: "EADDRINUSE" });
  const message = formatGatewayListenError(err, { port: 18080, host: "127.0.0.1" });
  assert.match(message, /EADDRINUSE/);
  assert.match(message, /18080/);
  assert.match(message, /--port/);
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
      execFileSync(process.execPath, [cliPath, "gateway", "--engine", "native", "--port", "0"], {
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
    [cliPath, "gateway", "--engine", "native", "--port", "0"],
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

// A fixed report so the human summary is compared byte-for-byte without a
// probe, a clock or a host path. Mirrors the shipped shape: one FAIL with
// remediation, one PASS with `remediation: null`, one OPTIONAL.
const DOCTOR_FIXTURE = {
  status: "DEGRADED",
  diagnosis: "TypeScript CLI is not built (run: npm run build); the core CLI check failed.",
  checks: [
    {
      id: "coding_cli",
      status: "FAIL",
      detail: "dist/cli/main.js is missing",
      remediation: "Run: npm run build (from a source checkout), then: dirgha doctor",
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
    "Fix the FAIL check above, then re-run: dirgha doctor",
    "Run the offline proof with no build step: dirgha demo",
  ],
};

const DOCTOR_FIXTURE_TEXT = `Dirgha doctor

  STATUS     DEGRADED
  DIAGNOSIS  TypeScript CLI is not built (run: npm run build); the core CLI check failed.

  CHECKS
    FAIL      coding_cli        dist/cli/main.js is missing
                                fix: Run: npm run build (from a source checkout), then: dirgha doctor
    PASS      lokahi_wasm_gate  50/50 red-team PASS, C ABI verified
    OPTIONAL  rust_native_host  optional, not built; native-only verbs refuse to run
                                fix: Run: npm run build:native (requires Rust: https://rustup.rs)

  NEXT STEPS
    1. Fix the FAIL check above, then re-run: dirgha doctor
    2. Run the offline proof with no build step: dirgha demo

  Machine-readable report: dirgha doctor --json
`;

const stripAnsi = (text) => text.replace(/\u001b\[[0-9;]*m/g, "");

test("doctor human summary shows the verdict, every check, remediation and next steps", () => {
  assert.equal(renderDoctorReport(DOCTOR_FIXTURE), DOCTOR_FIXTURE_TEXT);

  // Colour is opt-in and only wraps status tokens; stripping it gives the
  // same bytes, so a NO_COLOR / piped reader sees no escape codes.
  const colored = renderDoctorReport(DOCTOR_FIXTURE, { color: true });
  assert.match(colored, /\u001b\[3[123]m/);
  assert.equal(stripAnsi(colored), DOCTOR_FIXTURE_TEXT);

  // Every check id, status and detail is present; a remediation is labelled
  // `fix:` and a PASS check carries none.
  for (const check of DOCTOR_FIXTURE.checks) {
    assert.ok(DOCTOR_FIXTURE_TEXT.includes(check.id));
    assert.ok(DOCTOR_FIXTURE_TEXT.includes(check.status));
    assert.ok(DOCTOR_FIXTURE_TEXT.includes(check.detail));
  }
  assert.equal(DOCTOR_FIXTURE_TEXT.match(/fix:/g).length, 2);
  assert.equal(DOCTOR_FIXTURE_TEXT.includes("fix: undefined"), false);
  // A next step appears once, in order, numbered from 1.
  assert.ok(DOCTOR_FIXTURE_TEXT.indexOf("1. Fix the FAIL check") < DOCTOR_FIXTURE_TEXT.indexOf("2. Run the offline proof"));
  // Deterministic: no timing, no host name.
  assert.doesNotMatch(DOCTOR_FIXTURE_TEXT, /latency|µs|\d+\.\d{3}\s*ms/);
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
  assert.match(text, /^Dirgha doctor\n/);
  assert.match(text, /\n  STATUS     (HEALTHY|READY|DEGRADED)\n/);
  assert.match(text, /\n  CHECKS\n/);
  assert.match(text, /\n  NEXT STEPS\n/);
  assert.equal(text.includes('"status"'), false, "TTY output must not be the JSON report");
  assert.throws(() => JSON.parse(raw), "the human summary is not JSON");
  assert.ok(status === 0 || status === 1, `unexpected exit ${status}`);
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
