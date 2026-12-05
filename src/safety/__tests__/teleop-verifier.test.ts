/**
 * Synthetic corpus for the teleop provenance verifier (robotics M1).
 *
 * Every bundle here is SYNTHETIC: invented telemetry rows, invented video
 * bytes, keys generated in-test. The corpus exists to prove the verdict
 * rules — above all that a video-only / unsigned bundle can never return
 * `autonomous` — not to model any real robot.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  chainTelemetryRows,
  signTeleopManifest,
  verifyTeleopBundle,
  zipCrc32,
  type CaptureMode,
  type TeleopManifest,
  type TelemetryRowInput,
} from "../teleop-verifier.js";
import { teleopSubcommand } from "../../cli/subcommands/teleop.js";
import {
  generateEd25519Keypair,
  sha256Hex,
  verifyManifestEd25519,
  type Ed25519Keypair,
} from "../lokahi-crypto.js";

const VIDEO_BYTES = Buffer.from("SYNTHETIC-VIDEO-BYTES-not-real-footage", "utf8");
const CHALLENGE_ID = "probe-challenge-1";
const WINDOW_MS = 500;

const tempDirs: string[] = [];
function tempDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `dirgha-teleop-test-${label}-`));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function syntheticRows(mode: CaptureMode, probe: "pass" | "fail" | "absent"): TelemetryRowInput[] {
  const mkProbe = (outcome: "responded" | "failed") => ({
    challengeId: CHALLENGE_ID,
    outcome,
    responseMs: outcome === "responded" ? 120 : null,
  });
  if (mode === "simulated") {
    return [0, 1, 2].map((i) => ({
      tMonotonicMs: i * 100,
      mode,
      joints: [0.1 * i, -0.05 * i],
    }));
  }
  if (mode === "teleoperated") {
    return [0, 1, 2].map((i) => ({
      tMonotonicMs: i * 100,
      mode,
      joints: [0.2 * i, 0.1 * i],
      inputs: { leaderJoint0: 0.2 * i },
      probe: i === 2 && probe !== "absent" ? mkProbe(probe === "pass" ? "responded" : "failed") : null,
    }));
  }
  return [0, 1, 2].map((i) => ({
    tMonotonicMs: i * 100,
    mode,
    joints: [0.3 * i, -0.1 * i],
    probe: i === 2 && probe !== "absent" ? mkProbe(probe === "pass" ? "responded" : "failed") : null,
  }));
}

interface BundleOptions {
  mode: CaptureMode;
  claim?: CaptureMode;
  probe?: "pass" | "fail" | "absent";
  /** `rows` chained telemetry, `empty` zero-byte telemetry, `absent` no file. */
  telemetry?: "rows" | "empty" | "absent";
  signed?: boolean;
  video?: boolean;
  /** Rename `captureModeClaim` in the written manifest (forgery variation). */
  renameClaimField?: boolean;
}

function buildSyntheticBundle(
  dir: string,
  keys: Ed25519Keypair,
  opts: BundleOptions,
): { pubkeyPem: string } {
  mkdirSync(dir, { recursive: true });
  const telemetryKind = opts.telemetry ?? "rows";
  const probeKind = opts.probe ?? (opts.mode === "simulated" ? "absent" : "pass");
  const hasProbeChallenge = !(opts.mode === "simulated" && probeKind === "absent");

  let telemetryText: string | null = null;
  if (telemetryKind === "rows") {
    const rows = chainTelemetryRows(syntheticRows(opts.mode, probeKind));
    telemetryText = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  } else if (telemetryKind === "empty") {
    telemetryText = "";
  }

  const manifest: TeleopManifest = {
    schemaVersion: "dirgha.teleop-manifest.v1",
    bundleId: "synthetic-bundle-1",
    deviceId: "synthetic-device-1",
    toolId: "synthetic-tool-1",
    captureModeClaim: opts.claim ?? opts.mode,
    createdBy: "synthetic-capture-1",
    probeChallengeId: hasProbeChallenge ? CHALLENGE_ID : null,
    probeResponseWindowMs: hasProbeChallenge ? WINDOW_MS : null,
    telemetrySha256: telemetryText === null ? null : sha256Hex(Buffer.from(telemetryText, "utf8")),
    videoSha256: opts.video === false ? null : sha256Hex(VIDEO_BYTES),
  };

  const manifestOnDisk: Record<string, unknown> = { ...manifest };
  if (opts.renameClaimField) {
    manifestOnDisk.modeClaim = manifestOnDisk.captureModeClaim;
    delete manifestOnDisk.captureModeClaim;
  }
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifestOnDisk, null, 2) + "\n", "utf8");
  if (telemetryText !== null) {
    writeFileSync(join(dir, "telemetry.jsonl"), telemetryText, "utf8");
  }
  if (opts.video !== false) {
    writeFileSync(join(dir, "video.mp4"), VIDEO_BYTES);
  }
  if (opts.signed !== false) {
    const { signatureFile } = signTeleopManifest(manifest, keys.privateKeyPem);
    writeFileSync(join(dir, "manifest.sig"), JSON.stringify(signatureFile, null, 2) + "\n", "utf8");
  }
  return { pubkeyPem: keys.publicKeyPem };
}

/** Minimal stored-entry zip writer for synthetic fixtures (CRC from the verifier module). */
function buildStoredZip(entries: [string, Buffer][]): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const crc = zipCrc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    localChunks.push(local, nameBuf, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centralChunks.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const centralSize = centralChunks.reduce((n, c) => n + c.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localChunks, ...centralChunks, eocd]);
}

function checkByName(report: ReturnType<typeof verifyTeleopBundle>["report"], name: string) {
  return report?.checks.find((c) => c.name === name);
}

describe("teleop provenance verifier — synthetic corpus", () => {
  it("(a) signed simulated telemetry -> verdict simulated", () => {
    const keys = generateEd25519Keypair();
    const dir = join(tempDir("sim"), "bundle");
    buildSyntheticBundle(dir, keys, { mode: "simulated" });
    const outcome = verifyTeleopBundle(dir, { trustedPublicKeyPem: keys.publicKeyPem });
    expect(outcome.exitCode).toBe(0);
    expect(outcome.report?.verdict).toBe("simulated");
    expect(outcome.report?.verification).toBe("verified");
    expect(outcome.report?.signedMode).toBe("simulated");
    expect(checkByName(outcome.report, "manifest_signature")?.ok).toBe(true);
    expect(checkByName(outcome.report, "telemetry_chain")?.ok).toBe(true);
  });

  it("(b) signed teleoperated telemetry + probe rows -> teleoperated via signed data only", () => {
    const keys = generateEd25519Keypair();
    const dir = join(tempDir("teleop"), "bundle");
    buildSyntheticBundle(dir, keys, { mode: "teleoperated", probe: "pass" });

    const outcome = verifyTeleopBundle(dir, { trustedPublicKeyPem: keys.publicKeyPem });
    expect(outcome.exitCode).toBe(0);
    expect(outcome.report?.verdict).toBe("teleoperated");
    expect(checkByName(outcome.report, "probe")?.ok).toBe(true);
    expect(checkByName(outcome.report, "mode_consistency")?.ok).toBe(true);

    // Same bytes, no trusted capture key: the verdict must collapse to
    // indeterminate — it was never coming from the pixels.
    const untrusted = verifyTeleopBundle(dir, {});
    expect(untrusted.exitCode).toBe(3);
    expect(untrusted.report?.verdict).toBe("indeterminate");
    expect(untrusted.report?.notChecked).toContain("trusted_capture_public_key");
  });

  it("(d) signed autonomous telemetry reaches autonomous only with signature + chain + probe", () => {
    const keys = generateEd25519Keypair();
    const dir = join(tempDir("auto"), "bundle");
    buildSyntheticBundle(dir, keys, { mode: "autonomous", probe: "pass" });
    const outcome = verifyTeleopBundle(dir, { trustedPublicKeyPem: keys.publicKeyPem });
    expect(outcome.exitCode).toBe(0);
    expect(outcome.report?.verdict).toBe("autonomous");

    // Probe absent: signed mode is autonomous, verdict stays indeterminate.
    const dirNoProbe = join(tempDir("autonoprobe"), "bundle");
    buildSyntheticBundle(dirNoProbe, keys, { mode: "autonomous", probe: "absent" });
    const noProbe = verifyTeleopBundle(dirNoProbe, { trustedPublicKeyPem: keys.publicKeyPem });
    expect(noProbe.exitCode).toBe(3);
    expect(noProbe.report?.verdict).toBe("indeterminate");
    expect(noProbe.report?.signedMode).toBe("autonomous");
    expect(noProbe.report?.notChecked).toContain("probe");

    // Probe row present but failed: still indeterminate.
    const dirFailed = join(tempDir("autofail"), "bundle");
    buildSyntheticBundle(dirFailed, keys, { mode: "autonomous", probe: "fail" });
    const failedProbe = verifyTeleopBundle(dirFailed, { trustedPublicKeyPem: keys.publicKeyPem });
    expect(failedProbe.exitCode).toBe(3);
    expect(failedProbe.report?.verdict).toBe("indeterminate");
  });

  it("(c) unsigned web-style bundle -> indeterminate, and never autonomous under any variation", () => {
    const keys = generateEd25519Keypair();
    const base = tempDir("unsigned");

    // Video-only style: manifest claims autonomous, no telemetry, no signature.
    const videoOnly = join(base, "video-only");
    buildSyntheticBundle(videoOnly, keys, {
      mode: "autonomous",
      telemetry: "absent",
      signed: false,
    });
    const o1 = verifyTeleopBundle(videoOnly, { trustedPublicKeyPem: keys.publicKeyPem });
    expect(o1.exitCode).toBe(3);
    expect(o1.report?.verdict).toBe("indeterminate");
    expect(o1.report?.verdict).not.toBe("autonomous");
    expect(o1.report?.notChecked).toContain("telemetry");
    expect(o1.report?.notChecked).toContain("probe");
    expect(o1.report?.notChecked).toContain("capture_signature");

    // Variation 1: renamed claim field -> malformed (exit 2), still never autonomous.
    const renamed = join(base, "renamed");
    buildSyntheticBundle(renamed, keys, { mode: "autonomous", renameClaimField: true });
    const o2 = verifyTeleopBundle(renamed, { trustedPublicKeyPem: keys.publicKeyPem });
    expect(o2.exitCode).toBe(2);
    expect(o2.report).toBeNull();

    // Variation 2: forged autonomous mode claim + correctly chained telemetry,
    // but no signature -> indeterminate.
    const forged = join(base, "forged");
    buildSyntheticBundle(forged, keys, { mode: "autonomous", probe: "pass", signed: false });
    const o3 = verifyTeleopBundle(forged, { trustedPublicKeyPem: keys.publicKeyPem });
    expect(o3.exitCode).toBe(3);
    expect(o3.report?.verdict).toBe("indeterminate");
    expect(o3.report?.verdict).not.toBe("autonomous");
    expect(checkByName(o3.report, "telemetry_chain")?.ok).toBe(true);
    expect(checkByName(o3.report, "manifest_signature")?.ok).toBeNull();

    // Variation 3: valid signature over an empty telemetry stream -> indeterminate.
    const empty = join(base, "empty");
    buildSyntheticBundle(empty, keys, { mode: "autonomous", telemetry: "empty" });
    const o4 = verifyTeleopBundle(empty, { trustedPublicKeyPem: keys.publicKeyPem });
    expect(o4.exitCode).toBe(3);
    expect(o4.report?.verdict).toBe("indeterminate");
    expect(o4.report?.verdict).not.toBe("autonomous");

    // Variation 4: bare video file, no manifest at all -> indeterminate.
    const bare = join(base, "bare");
    mkdirSync(bare, { recursive: true });
    writeFileSync(join(bare, "video.mp4"), VIDEO_BYTES);
    const o5 = verifyTeleopBundle(bare, { trustedPublicKeyPem: keys.publicKeyPem });
    expect(o5.exitCode).toBe(3);
    expect(o5.report?.verdict).toBe("indeterminate");
    expect(o5.report?.verdict).not.toBe("autonomous");
    expect(o5.report?.notChecked).toContain("manifest");
  });

  it("signed claim that disagrees with signed rows -> indeterminate, never the claimed mode", () => {
    const keys = generateEd25519Keypair();
    const dir = join(tempDir("mismatch"), "bundle");
    buildSyntheticBundle(dir, keys, { mode: "autonomous", claim: "teleoperated", probe: "pass" });
    const outcome = verifyTeleopBundle(dir, { trustedPublicKeyPem: keys.publicKeyPem });
    expect(outcome.exitCode).toBe(3);
    expect(outcome.report?.verdict).toBe("indeterminate");
    expect(outcome.report?.notChecked).toContain("mode_consistency");
  });

  it("signed bundle under the wrong trusted key -> verification failure (exit 1)", () => {
    const keys = generateEd25519Keypair();
    const other = generateEd25519Keypair();
    const dir = join(tempDir("wrongkey"), "bundle");
    buildSyntheticBundle(dir, keys, { mode: "teleoperated", probe: "pass" });
    const outcome = verifyTeleopBundle(dir, { trustedPublicKeyPem: other.publicKeyPem });
    expect(outcome.exitCode).toBe(1);
    expect(outcome.report?.verdict).toBe("indeterminate");
    expect(checkByName(outcome.report, "manifest_signature")?.ok).toBe(false);
  });
});

describe("teleop provenance verifier — tamper tests (synthetic)", () => {
  function teleopBundle(label: string): { dir: string; keys: Ed25519Keypair } {
    const keys = generateEd25519Keypair();
    const dir = join(tempDir(label), "bundle");
    buildSyntheticBundle(dir, keys, { mode: "teleoperated", probe: "pass" });
    return { dir, keys };
  }

  it("one byte flipped in telemetry -> FAIL with named reason", () => {
    const { dir, keys } = teleopBundle("tampertelemetry");
    const path = join(dir, "telemetry.jsonl");
    const text = readFileSync(path, "utf8");
    const idx = text.indexOf("0.2");
    expect(idx).toBeGreaterThanOrEqual(0);
    const flipped = text.slice(0, idx) + "0.9" + text.slice(idx + 3);
    writeFileSync(path, flipped, "utf8");
    const outcome = verifyTeleopBundle(dir, { trustedPublicKeyPem: keys.publicKeyPem });
    expect(outcome.exitCode).toBe(1);
    expect(outcome.report?.verification).toBe("failed");
    const failed = outcome.report?.checks.filter((c) => c.ok === false).map((c) => c.name) ?? [];
    expect(failed).toContain("telemetry_digest");
  });

  it("one byte flipped in manifest -> signature FAIL", () => {
    const { dir, keys } = teleopBundle("tampermanifest");
    const path = join(dir, "manifest.json");
    const text = readFileSync(path, "utf8");
    const flipped = text.replace("synthetic-device-1", "synthetic-device-9");
    expect(flipped).not.toBe(text);
    writeFileSync(path, flipped, "utf8");
    const outcome = verifyTeleopBundle(dir, { trustedPublicKeyPem: keys.publicKeyPem });
    expect(outcome.exitCode).toBe(1);
    expect(checkByName(outcome.report, "manifest_signature")?.detail).toContain("manifest_signature_invalid");
  });

  it("one byte flipped in video -> video digest FAIL, never a mode verdict", () => {
    const { dir, keys } = teleopBundle("tampervideo");
    const path = join(dir, "video.mp4");
    const bytes = Buffer.from(readFileSync(path));
    bytes[0] = bytes[0] === 0x53 ? 0x54 : 0x53;
    writeFileSync(path, bytes);
    const outcome = verifyTeleopBundle(dir, { trustedPublicKeyPem: keys.publicKeyPem });
    expect(outcome.exitCode).toBe(1);
    expect(checkByName(outcome.report, "video_digest")?.detail).toBe("video_digest_mismatch");
    expect(outcome.report?.verdict).toBe("indeterminate");
  });

  it("re-hash without re-signing -> chain passes, signature FAIL", () => {
    const { dir, keys } = teleopBundle("rehash");
    // Rewrite telemetry with different joints, honestly re-chain it, and
    // update the manifest digest — but keep the old signature.
    const rows = chainTelemetryRows([
      { tMonotonicMs: 0, mode: "teleoperated", joints: [9, 9], inputs: { leaderJoint0: 9 } },
      {
        tMonotonicMs: 100,
        mode: "teleoperated",
        joints: [9, 9],
        inputs: { leaderJoint0: 9 },
        probe: { challengeId: CHALLENGE_ID, outcome: "responded", responseMs: 120 },
      },
    ]);
    const telemetryText = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
    writeFileSync(join(dir, "telemetry.jsonl"), telemetryText, "utf8");
    const manifestPath = join(dir, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    manifest.telemetrySha256 = sha256Hex(Buffer.from(telemetryText, "utf8"));
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");

    const outcome = verifyTeleopBundle(dir, { trustedPublicKeyPem: keys.publicKeyPem });
    expect(outcome.exitCode).toBe(1);
    expect(checkByName(outcome.report, "telemetry_chain")?.ok).toBe(true);
    expect(checkByName(outcome.report, "telemetry_digest")?.ok).toBe(true);
    expect(checkByName(outcome.report, "manifest_signature")?.ok).toBe(false);
  });
});

describe("teleop provenance verifier — determinism, offline, zip", () => {
  it("identical input -> identical report digest across two runs; report signature verifies", () => {
    const keys = generateEd25519Keypair();
    const reportKeys = generateEd25519Keypair();
    const dir = join(tempDir("deterministic"), "bundle");
    buildSyntheticBundle(dir, keys, { mode: "autonomous", probe: "pass" });
    const opts = {
      trustedPublicKeyPem: keys.publicKeyPem,
      reportPrivateKeyPem: reportKeys.privateKeyPem,
    };
    const first = verifyTeleopBundle(dir, opts);
    const second = verifyTeleopBundle(dir, opts);
    expect(first.exitCode).toBe(0);
    expect(first.report).toEqual(second.report);
    expect(first.report?.digests.reportSha256).toBe(second.report?.digests.reportSha256);
    expect(first.report?.signature).toBeTruthy();
    const verified = verifyManifestEd25519(
      first.report as unknown as Record<string, unknown>,
      reportKeys.publicKeyPem,
    );
    expect(verified.valid).toBe(true);
  });

  it("makes no network calls: fetch is poisoned and verification still succeeds", () => {
    const keys = generateEd25519Keypair();
    const dir = join(tempDir("offline"), "bundle");
    buildSyntheticBundle(dir, keys, { mode: "teleoperated", probe: "pass" });
    const fetchSpy = vi.fn(() => {
      throw new Error("network forbidden in teleop verify");
    });
    vi.stubGlobal("fetch", fetchSpy);
    const outcome = verifyTeleopBundle(dir, { trustedPublicKeyPem: keys.publicKeyPem });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(outcome.exitCode).toBe(0);
    expect(outcome.report?.verdict).toBe("teleoperated");
  });

  it("zip bundle verifies identically to the directory bundle", () => {
    const keys = generateEd25519Keypair();
    const dir = join(tempDir("zip"), "bundle");
    buildSyntheticBundle(dir, keys, { mode: "autonomous", probe: "pass" });
    const zipPath = join(tempDir("zipout"), "bundle.zip");
    const entries: [string, Buffer][] = ["manifest.json", "telemetry.jsonl", "video.mp4", "manifest.sig"].map(
      (name) => [name, readFileSync(join(dir, name))],
    );
    writeFileSync(zipPath, buildStoredZip(entries));

    const fromDir = verifyTeleopBundle(dir, { trustedPublicKeyPem: keys.publicKeyPem });
    const fromZip = verifyTeleopBundle(zipPath, { trustedPublicKeyPem: keys.publicKeyPem });
    expect(fromZip.exitCode).toBe(0);
    expect(fromZip.report).toEqual(fromDir.report);
  });

  it("missing bundle path -> exit 2 with named reason", () => {
    const outcome = verifyTeleopBundle(join(tempDir("missing"), "does-not-exist"));
    expect(outcome.exitCode).toBe(2);
    expect(outcome.error).toContain("bundle_not_found");
    expect(outcome.report).toBeNull();
  });
});

describe("dirgha teleop verify CLI (synthetic)", () => {
  async function runCli(args: string[], cwd: string): Promise<{ code: number; out: string; err: string }> {
    let out = "";
    let err = "";
    const origOut = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((chunk: unknown) => {
      out += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => {
      err += String(chunk);
      return true;
    }) as typeof process.stderr.write;
    try {
      const code = await teleopSubcommand.run(args, { cwd });
      return { code, out, err };
    } finally {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
    }
  }

  it("prints one signed JSON report and exits 0 for a verified teleoperated bundle", async () => {
    const keys = generateEd25519Keypair();
    const reportKeys = generateEd25519Keypair();
    const root = tempDir("cliok");
    const dir = join(root, "bundle");
    buildSyntheticBundle(dir, keys, { mode: "teleoperated", probe: "pass" });
    const pubPath = join(root, "capture.pub");
    const reportKeyPath = join(root, "report.key");
    writeFileSync(pubPath, keys.publicKeyPem, "utf8");
    writeFileSync(reportKeyPath, reportKeys.privateKeyPem, "utf8");

    const { code, out } = await runCli(
      ["verify", dir, `--pubkey=${pubPath}`, `--report-key=${reportKeyPath}`],
      root,
    );
    expect(code).toBe(0);
    const report = JSON.parse(out) as { verdict: string; signature?: string };
    expect(report.verdict).toBe("teleoperated");
    expect(report.signature).toBeTruthy();
  });

  it("exits 3 for unsigned video-only bundles and 2 for usage errors", async () => {
    const keys = generateEd25519Keypair();
    const root = tempDir("cliunsigned");
    const dir = join(root, "bundle");
    buildSyntheticBundle(dir, keys, { mode: "autonomous", telemetry: "absent", signed: false });
    const pubPath = join(root, "capture.pub");
    writeFileSync(pubPath, keys.publicKeyPem, "utf8");

    const unsigned = await runCli(["verify", dir, `--pubkey=${pubPath}`], root);
    expect(unsigned.code).toBe(3);
    expect((JSON.parse(unsigned.out) as { verdict: string }).verdict).toBe("indeterminate");

    const usage = await runCli(["verify"], root);
    expect(usage.code).toBe(2);

    const unknown = await runCli(["frobnicate", dir], root);
    expect(unknown.code).toBe(2);
  });
});
