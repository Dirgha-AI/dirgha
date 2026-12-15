/**
 * Teleop provenance verifier (robotics M1, lab slice).
 *
 * A video-only bundle can never return `autonomous`: pixels are not evidence.
 * Verdicts come only from signed capture provenance — an Ed25519-signed
 * manifest that binds a hash-chained telemetry stream — and missing
 * provenance defaults to `indeterminate` with an explicit `notChecked` list.
 *
 * Integrate-first (factory POLICY.md §product mapping / research §0): this
 * module adds no dependency and invents no cryptography. It reuses the
 * maintained in-repo receipt primitives of `lokahi-crypto.ts` (RFC 8785 JCS
 * canonicalisation + SHA-256 + Ed25519 sign/verify over canonical JSON,
 * Node `node:crypto` only) and the hash-chain convention of
 * `lokahi-trace.ts` (`GENESIS` seed, per-entry canonical hash, signed head).
 * The differentiator built here is only the bundle format, the verdict
 * rules, and the signed report. SCITT (RFC 9943) receipts and C2PA media
 * binding are the recorded future layers (research §0/§3); they are not
 * faked in M1 — see `docs/teleop-bundles.md`.
 *
 * Honesty constraint inherited from the research: a signature proves who
 * signed what and that it has not changed since — it never proves the
 * signed assertion was true. Report wording therefore says "signed mode",
 * not "the robot was autonomous".
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import {
  canonicalizeJcs,
  sha256Hex,
  signManifestEd25519,
  verifyManifestEd25519,
} from "./lokahi-crypto.js";

export const TELEOP_MANIFEST_SCHEMA_VERSION = "dirgha.teleop-manifest.v1" as const;
export const TELEOP_REPORT_SCHEMA_VERSION = "dirgha.teleop-report.v1" as const;
/** Hash-chain seed for row 0, matching `lokahi-trace.ts`. */
export const TELEOP_GENESIS_PREV_HASH = "GENESIS" as const;

export type CaptureMode = "autonomous" | "teleoperated" | "simulated";
export type TeleopVerdict = CaptureMode | "indeterminate";
export type TeleopVerification = "verified" | "failed" | "insufficient_provenance";
export type TeleopExitCode = 0 | 1 | 2 | 3;

const CAPTURE_MODES: readonly CaptureMode[] = ["autonomous", "teleoperated", "simulated"];
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
/** Pseudonymous ids only: no paths, hostnames, URLs or secrets can fit this charset. */
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface TeleopManifest {
  schemaVersion: typeof TELEOP_MANIFEST_SCHEMA_VERSION;
  bundleId: string;
  deviceId: string;
  toolId: string;
  captureModeClaim: CaptureMode;
  createdBy: string;
  probeChallengeId: string | null;
  probeResponseWindowMs: number | null;
  telemetrySha256: string | null;
  videoSha256: string | null;
}

export interface TelemetryProbe {
  challengeId: string;
  outcome: "responded" | "failed" | "not_applicable";
  responseMs: number | null;
}

export interface TelemetryRowInput {
  tMonotonicMs: number;
  mode: CaptureMode;
  joints?: number[] | null;
  inputs?: Record<string, number | string | boolean> | null;
  probe?: TelemetryProbe | null;
}

export interface TelemetryRow {
  seq: number;
  tMonotonicMs: number;
  mode: CaptureMode;
  joints: number[] | null;
  inputs: Record<string, number | string | boolean> | null;
  probe: TelemetryProbe | null;
  prevHash: string;
  hash: string;
}

export interface TeleopSignatureFile {
  signature: string;
  signature_algorithm: "RFC8785-Ed25519";
  /** Signature algorithm identifier, inside the signed manifest bytes. Absent on legacy `.sig` files. */
  alg?: string;
  signer_key_fingerprint: string;
}

export interface TeleopCheck {
  name: string;
  /** `null` means not checked (evidence absent), never a silent pass. */
  ok: boolean | null;
  detail: string;
}

export interface TeleopReport {
  schemaVersion: typeof TELEOP_REPORT_SCHEMA_VERSION;
  bundleId: string | null;
  verdict: TeleopVerdict;
  verification: TeleopVerification;
  captureModeClaim: CaptureMode | null;
  signedMode: CaptureMode | null;
  checks: TeleopCheck[];
  notChecked: string[];
  digests: {
    manifestSha256: string | null;
    telemetrySha256: string | null;
    videoSha256: string | null;
    chainHead: string | null;
    reportSha256: string;
  };
  signerKeyFingerprint: string | null;
  signature_algorithm?: "RFC8785-Ed25519";
  /** Signature algorithm identifier, inside the signed report bytes. Absent on legacy reports. */
  alg?: "ed25519";
  signer_key_fingerprint?: string;
  signature?: string;
}

export interface TeleopVerifyOutcome {
  exitCode: TeleopExitCode;
  report: TeleopReport | null;
  /** Named reason, present when `exitCode === 2` (usage / malformed bundle). */
  error?: string;
}

export interface VerifyTeleopOptions {
  /** Trusted capture-device public key (PEM). Without it no verdict beyond `indeterminate` is reachable. */
  trustedPublicKeyPem?: string;
  /** Verifier's own Ed25519 private key (PEM) to sign the report. */
  reportPrivateKeyPem?: string;
}

/** Structural bundle problem -> exit 2. Semantic tamper -> verification failure (exit 1). */
export class MalformedBundleError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

function malformed(reason: string): never {
  throw new MalformedBundleError(reason);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) malformed(`unknown_field:${where}:${key}`);
  }
}

function assertId(value: unknown, field: string): string {
  if (typeof value !== "string" || !ID_RE.test(value)) {
    malformed(`invalid_${field}:must_be_pseudonymous_id`);
  }
  return value;
}

function assertSha256OrNull(value: unknown, field: string): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || !SHA256_HEX_RE.test(value)) {
    malformed(`invalid_${field}:must_be_sha256_hex_or_null`);
  }
  return value;
}

/** CRC-32 (IEEE) over a buffer. Exported for zip tooling/tests; integrity verdicts never rest on it. */
export function zipCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i] as number;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** SHA-256 over the RFC 8785 canonical form of one telemetry row (hash field excluded). */
export function computeTelemetryRowHash(
  row: Omit<TelemetryRow, "hash">,
): string {
  return sha256Hex(
    canonicalizeJcs({
      seq: row.seq,
      tMonotonicMs: row.tMonotonicMs,
      mode: row.mode,
      joints: row.joints ?? null,
      inputs: row.inputs ?? null,
      probe: row.probe ?? null,
      prevHash: row.prevHash,
    }),
  );
}

/**
 * Chain unsigned capture rows: assign `seq`, link `prevHash` from `GENESIS`,
 * and hash each row over its canonical form. This is the capture-side half
 * of the format; the verifier recomputes exactly the same hashes.
 */
export function chainTelemetryRows(inputs: readonly TelemetryRowInput[]): TelemetryRow[] {
  const rows: TelemetryRow[] = [];
  let prevHash: string = TELEOP_GENESIS_PREV_HASH;
  for (const input of inputs) {
    const unsigned: Omit<TelemetryRow, "hash"> = {
      seq: rows.length + 1,
      tMonotonicMs: input.tMonotonicMs,
      mode: input.mode,
      joints: input.joints ?? null,
      inputs: input.inputs ?? null,
      probe: input.probe ?? null,
      prevHash,
    };
    const row: TelemetryRow = { ...unsigned, hash: computeTelemetryRowHash(unsigned) };
    rows.push(row);
    prevHash = row.hash;
  }
  return rows;
}

/**
 * Sign a manifest for `manifest.sig`. The signature is Ed25519 over the
 * RFC 8785 canonical manifest (the existing receipt primitive); the
 * signature fields live in `manifest.sig`, not inside `manifest.json`.
 */
export function signTeleopManifest(
  manifest: TeleopManifest,
  privateKeyPem: string,
): { manifest: TeleopManifest; signatureFile: TeleopSignatureFile } {
  const { signedManifest } = signManifestEd25519(
    manifest as unknown as Record<string, unknown>,
    privateKeyPem,
  );
  const signatureFile: TeleopSignatureFile = {
    signature: signedManifest.signature,
    signature_algorithm: signedManifest.signature_algorithm,
    alg: signedManifest.alg,
    signer_key_fingerprint: signedManifest.signer_key_fingerprint,
  };
  return { manifest, signatureFile };
}

const MANIFEST_FIELDS = [
  "schemaVersion",
  "bundleId",
  "deviceId",
  "toolId",
  "captureModeClaim",
  "createdBy",
  "probeChallengeId",
  "probeResponseWindowMs",
  "telemetrySha256",
  "videoSha256",
] as const;

export function validateTeleopManifest(raw: unknown): TeleopManifest {
  if (!isRecord(raw)) malformed("manifest_not_an_object");
  assertAllowedKeys(raw, MANIFEST_FIELDS, "manifest");
  for (const field of MANIFEST_FIELDS) {
    if (!(field in raw)) malformed(`manifest_missing_field:${field}`);
  }
  if (raw.schemaVersion !== TELEOP_MANIFEST_SCHEMA_VERSION) {
    malformed(`unsupported_manifest_schema:${String(raw.schemaVersion)}`);
  }
  if (typeof raw.captureModeClaim !== "string" || !(CAPTURE_MODES as readonly string[]).includes(raw.captureModeClaim)) {
    malformed("invalid_captureModeClaim:must_be_autonomous|teleoperated|simulated");
  }
  const probeChallengeId =
    raw.probeChallengeId === null ? null : assertId(raw.probeChallengeId, "probeChallengeId");
  let probeResponseWindowMs: number | null = null;
  if (raw.probeResponseWindowMs !== null) {
    if (
      typeof raw.probeResponseWindowMs !== "number" ||
      !Number.isFinite(raw.probeResponseWindowMs) ||
      raw.probeResponseWindowMs <= 0
    ) {
      malformed("invalid_probeResponseWindowMs:must_be_positive_number_or_null");
    }
    probeResponseWindowMs = raw.probeResponseWindowMs;
  }
  if ((probeChallengeId === null) !== (probeResponseWindowMs === null)) {
    malformed("probe_challenge_and_window_must_be_set_together");
  }
  return {
    schemaVersion: TELEOP_MANIFEST_SCHEMA_VERSION,
    bundleId: assertId(raw.bundleId, "bundleId"),
    deviceId: assertId(raw.deviceId, "deviceId"),
    toolId: assertId(raw.toolId, "toolId"),
    captureModeClaim: raw.captureModeClaim as CaptureMode,
    createdBy: assertId(raw.createdBy, "createdBy"),
    probeChallengeId,
    probeResponseWindowMs,
    telemetrySha256: assertSha256OrNull(raw.telemetrySha256, "telemetrySha256"),
    videoSha256: assertSha256OrNull(raw.videoSha256, "videoSha256"),
  };
}

const ROW_FIELDS = ["seq", "tMonotonicMs", "mode", "joints", "inputs", "probe", "prevHash", "hash"] as const;
const PROBE_FIELDS = ["challengeId", "outcome", "responseMs"] as const;

function parseProbe(raw: unknown, where: string): TelemetryProbe | null {
  if (raw === null || raw === undefined) return null;
  if (!isRecord(raw)) malformed(`invalid_probe_at_${where}:must_be_object_or_null`);
  assertAllowedKeys(raw, PROBE_FIELDS, where);
  const challengeId = assertId(raw.challengeId, "probe.challengeId");
  if (raw.outcome !== "responded" && raw.outcome !== "failed" && raw.outcome !== "not_applicable") {
    malformed(`invalid_probe_outcome_at_${where}`);
  }
  let responseMs: number | null = null;
  if (raw.responseMs !== null && raw.responseMs !== undefined) {
    if (typeof raw.responseMs !== "number" || !Number.isFinite(raw.responseMs) || raw.responseMs < 0) {
      malformed(`invalid_probe_responseMs_at_${where}`);
    }
    responseMs = raw.responseMs;
  }
  return { challengeId, outcome: raw.outcome, responseMs };
}

function parseTelemetryRow(raw: unknown, index: number): TelemetryRow {
  const where = `telemetry_row_${index + 1}`;
  if (!isRecord(raw)) malformed(`${where}_not_an_object`);
  assertAllowedKeys(raw, ROW_FIELDS, where);
  for (const field of ["seq", "tMonotonicMs", "mode", "prevHash", "hash"] as const) {
    if (!(field in raw)) malformed(`${where}_missing_field:${field}`);
  }
  if (typeof raw.seq !== "number" || !Number.isInteger(raw.seq) || raw.seq < 1) {
    malformed(`invalid_seq_at_${where}`);
  }
  if (typeof raw.tMonotonicMs !== "number" || !Number.isFinite(raw.tMonotonicMs) || raw.tMonotonicMs < 0) {
    malformed(`invalid_tMonotonicMs_at_${where}`);
  }
  if (typeof raw.mode !== "string" || !(CAPTURE_MODES as readonly string[]).includes(raw.mode)) {
    malformed(`invalid_mode_at_${where}`);
  }
  let joints: number[] | null = null;
  if (raw.joints !== null && raw.joints !== undefined) {
    if (
      !Array.isArray(raw.joints) ||
      raw.joints.length > 64 ||
      !raw.joints.every((v) => typeof v === "number" && Number.isFinite(v))
    ) {
      malformed(`invalid_joints_at_${where}`);
    }
    joints = raw.joints as number[];
  }
  let inputs: Record<string, number | string | boolean> | null = null;
  if (raw.inputs !== null && raw.inputs !== undefined) {
    if (!isRecord(raw.inputs)) malformed(`invalid_inputs_at_${where}`);
    inputs = {};
    for (const [key, value] of Object.entries(raw.inputs)) {
      if (typeof value !== "number" && typeof value !== "string" && typeof value !== "boolean") {
        malformed(`invalid_inputs_value_at_${where}:${key}`);
      }
      if (typeof value === "number" && !Number.isFinite(value)) {
        malformed(`invalid_inputs_value_at_${where}:${key}`);
      }
      inputs[key] = value;
    }
  }
  if (typeof raw.prevHash !== "string" || (raw.prevHash !== TELEOP_GENESIS_PREV_HASH && !SHA256_HEX_RE.test(raw.prevHash))) {
    malformed(`invalid_prevHash_at_${where}`);
  }
  if (typeof raw.hash !== "string" || !SHA256_HEX_RE.test(raw.hash)) {
    malformed(`invalid_hash_at_${where}`);
  }
  return {
    seq: raw.seq,
    tMonotonicMs: raw.tMonotonicMs,
    mode: raw.mode as CaptureMode,
    joints,
    inputs,
    probe: parseProbe(raw.probe, where),
    prevHash: raw.prevHash,
    hash: raw.hash,
  };
}

function parseTelemetry(text: string): TelemetryRow[] {
  const rows: TelemetryRow[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    if (line.trim().length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      malformed(`telemetry_line_${i + 1}_not_json`);
    }
    rows.push(parseTelemetryRow(parsed, rows.length));
  }
  return rows;
}

function parseSignatureFile(text: string): TeleopSignatureFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    malformed("manifest_sig_not_json");
  }
  if (!isRecord(parsed)) malformed("manifest_sig_not_an_object");
  assertAllowedKeys(parsed, ["signature", "signature_algorithm", "alg", "signer_key_fingerprint"], "manifest.sig");
  if (
    typeof parsed.signature !== "string" ||
    parsed.signature_algorithm !== "RFC8785-Ed25519" ||
    (parsed.alg !== undefined && typeof parsed.alg !== "string") ||
    typeof parsed.signer_key_fingerprint !== "string"
  ) {
    malformed("manifest_sig_malformed");
  }
  return parsed as unknown as TeleopSignatureFile;
}

const BUNDLE_FILES = ["manifest.json", "telemetry.jsonl", "video.mp4", "manifest.sig"] as const;
type BundleFileName = (typeof BUNDLE_FILES)[number];

function readZipEntries(buf: Buffer): Map<string, Buffer> {
  let eocd = -1;
  const scanFrom = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= scanFrom; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) malformed("zip_end_of_central_directory_not_found");
  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const entries = new Map<string, Buffer>();
  for (let n = 0; n < count; n++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) {
      malformed("zip_central_directory_corrupt");
    }
    const flags = buf.readUInt16LE(offset + 8);
    const method = buf.readUInt16LE(offset + 10);
    const expectedCrc = buf.readUInt32LE(offset + 16);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const uncompressedSize = buf.readUInt32LE(offset + 24);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    if (flags & 0x0001) malformed("zip_encrypted_entries_unsupported");
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
      malformed("zip64_unsupported");
    }
    const name = buf.toString("utf8", offset + 46, offset + 46 + nameLen);
    if (
      name.startsWith("/") ||
      name.startsWith("\\") ||
      /^[A-Za-z]:/.test(name) ||
      name.split(/[\\/]/).includes("..")
    ) {
      malformed(`zip_entry_unsafe_name:${name}`);
    }
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      malformed("zip_local_header_corrupt");
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compressed = buf.subarray(dataStart, dataStart + compressedSize);
    if (compressed.length !== compressedSize) malformed("zip_entry_truncated");
    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(compressed);
    } else if (method === 8) {
      try {
        data = inflateRawSync(compressed);
      } catch {
        malformed(`zip_entry_inflate_failed:${name}`);
      }
    } else {
      malformed(`zip_method_unsupported:${name}:${method}`);
    }
    if (data.length !== uncompressedSize) malformed(`zip_entry_size_mismatch:${name}`);
    if (zipCrc32(data) !== expectedCrc) malformed(`zip_entry_crc_mismatch:${name}`);
    if ((BUNDLE_FILES as readonly string[]).includes(name)) {
      if (entries.has(name)) malformed(`zip_duplicate_entry:${name}`);
      entries.set(name, data);
    }
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function readBundleEntries(bundlePath: string): Map<string, Buffer> {
  let stat;
  try {
    stat = statSync(bundlePath);
  } catch {
    malformed(`bundle_not_found:${bundlePath}`);
  }
  if (stat.isDirectory()) {
    let names: string[];
    try {
      names = readdirSync(bundlePath);
    } catch {
      malformed("bundle_directory_unreadable");
    }
    const entries = new Map<string, Buffer>();
    for (const name of BUNDLE_FILES) {
      if (!names.includes(name)) continue;
      const candidate = join(bundlePath, name);
      if (!statSync(candidate).isFile()) malformed(`bundle_entry_not_a_file:${name}`);
      entries.set(name, readFileSync(candidate));
    }
    return entries;
  }
  if (stat.isFile()) {
    const buf = readFileSync(bundlePath);
    if (buf.length < 4 || buf.readUInt32LE(0) !== 0x04034b50) {
      malformed("bundle_file_is_not_a_zip");
    }
    return readZipEntries(buf);
  }
  malformed("bundle_is_neither_directory_nor_file");
}

function getEntry(entries: Map<string, Buffer>, name: BundleFileName): Buffer | null {
  return entries.get(name) ?? null;
}

function buildReport(
  core: Omit<TeleopReport, "digests" | "signature_algorithm" | "alg" | "signer_key_fingerprint" | "signature"> & {
    digests: Omit<TeleopReport["digests"], "reportSha256">;
  },
  reportPrivateKeyPem?: string,
): TeleopReport {
  const reportSha256 = sha256Hex(canonicalizeJcs(core));
  const unsigned: TeleopReport = { ...core, digests: { ...core.digests, reportSha256 } };
  if (!reportPrivateKeyPem) return unsigned;
  const { signedManifest } = signManifestEd25519(
    unsigned as unknown as Record<string, unknown>,
    reportPrivateKeyPem,
  );
  return signedManifest as unknown as TeleopReport;
}

/**
 * Verify one teleop bundle offline. Never touches the network, never reads
 * a clock, never analyses video pixels: the verdict rests only on the
 * signature, the hash chain, the bound digests, and the probe rows.
 */
export function verifyTeleopBundle(bundlePath: string, opts: VerifyTeleopOptions = {}): TeleopVerifyOutcome {
  let entries: Map<string, Buffer>;
  try {
    entries = readBundleEntries(bundlePath);
  } catch (err) {
    if (err instanceof MalformedBundleError) return { exitCode: 2, report: null, error: err.reason };
    throw err;
  }

  const manifestBuf = getEntry(entries, "manifest.json");
  const telemetryBuf = getEntry(entries, "telemetry.jsonl");
  const videoBuf = getEntry(entries, "video.mp4");
  const sigBuf = getEntry(entries, "manifest.sig");

  const telemetrySha256 = telemetryBuf ? sha256Hex(telemetryBuf) : null;
  const videoSha256 = videoBuf ? sha256Hex(videoBuf) : null;

  try {
    // No manifest at all: a bare web-style bundle. Honest answer is
    // indeterminate (exit 3), never a verdict from pixels.
    if (!manifestBuf) {
      if (!telemetryBuf && !videoBuf && !sigBuf) {
        return { exitCode: 2, report: null, error: "empty_bundle:no_manifest_telemetry_or_video" };
      }
      if (telemetryBuf) parseTelemetry(telemetryBuf.toString("utf8"));
      const notChecked = ["manifest", "capture_signature"];
      if (!telemetryBuf) notChecked.push("telemetry");
      notChecked.push("probe");
      const report = buildReport(
        {
          schemaVersion: TELEOP_REPORT_SCHEMA_VERSION,
          bundleId: null,
          verdict: "indeterminate",
          verification: "insufficient_provenance",
          captureModeClaim: null,
          signedMode: null,
          checks: [
            { name: "manifest", ok: null, detail: "manifest_missing" },
            { name: "manifest_signature", ok: null, detail: "capture_signature_missing" },
            {
              name: "telemetry_presence",
              ok: telemetryBuf ? false : null,
              detail: telemetryBuf ? "telemetry_present_but_unbound_without_manifest" : "telemetry_missing",
            },
            { name: "probe", ok: null, detail: "probe_missing_without_signed_telemetry" },
            {
              name: "video_digest",
              ok: videoBuf ? null : null,
              detail: videoBuf ? "video_present_but_unbound_and_never_analysed" : "video_absent",
            },
          ],
          notChecked,
          digests: { manifestSha256: null, telemetrySha256, videoSha256, chainHead: null },
          signerKeyFingerprint: null,
        },
        opts.reportPrivateKeyPem,
      );
      return { exitCode: 3, report };
    }

    let manifestRaw: unknown;
    try {
      manifestRaw = JSON.parse(manifestBuf.toString("utf8"));
    } catch {
      malformed("manifest_not_json");
    }
    const manifest = validateTeleopManifest(manifestRaw);
    const manifestSha256 = sha256Hex(canonicalizeJcs(manifest));

    const checks: TeleopCheck[] = [
      { name: "manifest_schema", ok: true, detail: "manifest_schema_valid" },
    ];
    const notChecked: string[] = [];
    const hardFailures: string[] = [];

    // ---- telemetry presence, digest binding, and chain ----
    let rows: TelemetryRow[] | null = null;
    let chainHead: string | null = null;
    if (!telemetryBuf) {
      checks.push({ name: "telemetry_presence", ok: null, detail: "telemetry_missing" });
      notChecked.push("telemetry");
      if (manifest.telemetrySha256 !== null) {
        hardFailures.push("telemetry_missing_but_bound_in_signed_manifest");
        checks.push({
          name: "telemetry_digest",
          ok: false,
          detail: "telemetry_missing_but_bound_in_signed_manifest",
        });
      }
    } else {
      rows = parseTelemetry(telemetryBuf.toString("utf8"));
      checks.push({
        name: "telemetry_presence",
        ok: rows.length > 0,
        detail: rows.length > 0 ? `telemetry_rows_${rows.length}` : "telemetry_empty",
      });
      if (rows.length === 0) notChecked.push("telemetry");

      if (manifest.telemetrySha256 === null) {
        checks.push({ name: "telemetry_digest", ok: null, detail: "telemetry_not_bound_in_manifest" });
        notChecked.push("telemetry_binding");
      } else if (manifest.telemetrySha256 !== telemetrySha256) {
        hardFailures.push("telemetry_digest_mismatch");
        checks.push({ name: "telemetry_digest", ok: false, detail: "telemetry_digest_mismatch" });
      } else {
        checks.push({ name: "telemetry_digest", ok: true, detail: "telemetry_digest_matches_manifest" });
      }

      // Chain: seq contiguity, prevHash linkage, per-row hash, monotonic time.
      let chainDetail = "chain_intact";
      let prevHash: string = TELEOP_GENESIS_PREV_HASH;
      let prevT = -Infinity;
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i] as TelemetryRow;
        if (row.seq !== i + 1) {
          chainDetail = `chain_broken_at_seq_${row.seq}`;
          break;
        }
        if (row.prevHash !== prevHash) {
          chainDetail = `chain_broken_at_seq_${row.seq}`;
          break;
        }
        if (computeTelemetryRowHash(row) !== row.hash) {
          chainDetail = `chain_broken_at_seq_${row.seq}`;
          break;
        }
        if (row.tMonotonicMs < prevT) {
          chainDetail = `monotonic_timestamp_decreased_at_seq_${row.seq}`;
          break;
        }
        prevHash = row.hash;
        prevT = row.tMonotonicMs;
      }
      chainHead = rows.length > 0 ? (rows[rows.length - 1] as TelemetryRow).hash : null;
      if (chainDetail === "chain_intact" && rows.length > 0) {
        checks.push({ name: "telemetry_chain", ok: true, detail: chainDetail });
      } else if (rows.length === 0) {
        checks.push({ name: "telemetry_chain", ok: null, detail: "telemetry_empty" });
      } else {
        hardFailures.push(chainDetail);
        checks.push({ name: "telemetry_chain", ok: false, detail: chainDetail });
      }
    }

    // ---- video binding (hashed, never analysed for a verdict in M1) ----
    if (!videoBuf) {
      if (manifest.videoSha256 !== null) {
        hardFailures.push("video_missing_but_bound_in_signed_manifest");
        checks.push({
          name: "video_digest",
          ok: false,
          detail: "video_missing_but_bound_in_signed_manifest",
        });
      } else {
        checks.push({ name: "video_digest", ok: null, detail: "video_absent" });
      }
    } else if (manifest.videoSha256 === null) {
      checks.push({ name: "video_digest", ok: null, detail: "video_present_but_not_bound_in_manifest" });
      notChecked.push("video_binding");
    } else if (manifest.videoSha256 !== videoSha256) {
      hardFailures.push("video_digest_mismatch");
      checks.push({ name: "video_digest", ok: false, detail: "video_digest_mismatch" });
    } else {
      checks.push({ name: "video_digest", ok: true, detail: "video_digest_matches_manifest" });
    }

    // ---- capture signature over the canonical manifest ----
    let signatureValid = false;
    let signerFingerprint: string | null = null;
    if (!sigBuf) {
      checks.push({ name: "manifest_signature", ok: null, detail: "capture_signature_missing" });
      notChecked.push("capture_signature");
    } else {
      const signatureFile = parseSignatureFile(sigBuf.toString("utf8"));
      signerFingerprint = signatureFile.signer_key_fingerprint;
      if (!opts.trustedPublicKeyPem) {
        checks.push({
          name: "manifest_signature",
          ok: null,
          detail: "trusted_capture_public_key_not_supplied",
        });
        notChecked.push("trusted_capture_public_key");
      } else {
        const signedObject = {
          ...(manifest as unknown as Record<string, unknown>),
          ...signatureFile,
        };
        const verification = verifyManifestEd25519(signedObject, opts.trustedPublicKeyPem);
        if (verification.valid) {
          signatureValid = true;
          signerFingerprint = verification.signerKeyFingerprint ?? signerFingerprint;
          checks.push({ name: "manifest_signature", ok: true, detail: "manifest_signature_valid" });
        } else {
          hardFailures.push(`manifest_signature_invalid:${verification.reason ?? "verification_failed"}`);
          checks.push({
            name: "manifest_signature",
            ok: false,
            detail: `manifest_signature_invalid:${verification.reason ?? "verification_failed"}`,
          });
        }
      }
    }

    // ---- mode consistency and probe (evidence inside the signed data) ----
    let uniformMode: CaptureMode | null = null;
    let modeConsistent = false;
    let probePasses = false;
    let probeDetail = "probe_missing";
    if (rows && rows.length > 0) {
      const modes = new Set(rows.map((r) => r.mode));
      if (modes.size === 1) {
        uniformMode = [...modes][0] as CaptureMode;
        modeConsistent = uniformMode === manifest.captureModeClaim;
        checks.push({
          name: "mode_consistency",
          ok: modeConsistent,
          detail: modeConsistent
            ? `signed_rows_match_claim:${uniformMode}`
            : `signed_rows_${uniformMode}_differ_from_claim_${manifest.captureModeClaim}`,
        });
        if (!modeConsistent) notChecked.push("mode_consistency");
      } else {
        checks.push({
          name: "mode_consistency",
          ok: false,
          detail: "mixed_modes_in_telemetry:M1_verdicts_whole_bundles_only",
        });
        notChecked.push("mode_consistency");
      }

      const probeRows = rows.filter((r) => r.probe !== null);
      if (manifest.probeChallengeId === null) {
        probeDetail = probeRows.length > 0 ? "probe_rows_without_committed_challenge" : "probe_missing";
      } else {
        const passing = probeRows.filter(
          (r) =>
            r.probe?.challengeId === manifest.probeChallengeId &&
            r.probe.outcome === "responded" &&
            r.probe.responseMs !== null &&
            manifest.probeResponseWindowMs !== null &&
            r.probe.responseMs <= manifest.probeResponseWindowMs,
        );
        probePasses = passing.length > 0;
        probeDetail = probePasses
          ? `probe_responded_within_window:${passing.length}_row(s)`
          : probeRows.length > 0
            ? "probe_rows_present_but_none_passed"
            : "probe_missing";
      }
    } else {
      checks.push({ name: "mode_consistency", ok: null, detail: "no_telemetry_rows" });
    }
    checks.push({
      name: "probe",
      ok: rows && rows.length > 0 && manifest.probeChallengeId !== null ? probePasses : null,
      detail: probeDetail,
    });
    if (!probePasses) notChecked.push("probe");

    // ---- verdict ----
    const integrityOk = hardFailures.length === 0;
    const signedDataOk =
      integrityOk &&
      signatureValid &&
      rows !== null &&
      rows.length > 0 &&
      manifest.telemetrySha256 !== null &&
      manifest.telemetrySha256 === telemetrySha256 &&
      modeConsistent &&
      uniformMode !== null;

    let verdict: TeleopVerdict = "indeterminate";
    let verification: TeleopVerification;
    let exitCode: TeleopExitCode;
    if (!integrityOk) {
      verification = "failed";
      exitCode = 1;
    } else if (!signedDataOk) {
      verification = "insufficient_provenance";
      exitCode = 3;
    } else if (uniformMode === "autonomous" && !probePasses) {
      // Autonomous is the one verdict a probe must earn (research §2/§5):
      // without a passing signed probe row the honest answer stays indeterminate.
      verification = "insufficient_provenance";
      exitCode = 3;
    } else {
      verdict = uniformMode as CaptureMode;
      verification = "verified";
      exitCode = 0;
    }

    const report = buildReport(
      {
        schemaVersion: TELEOP_REPORT_SCHEMA_VERSION,
        bundleId: manifest.bundleId,
        verdict,
        verification,
        captureModeClaim: manifest.captureModeClaim,
        signedMode: signedDataOk ? uniformMode : null,
        checks,
        notChecked: exitCode === 0 ? [...new Set(notChecked.filter((n) => n !== "probe"))] : [...new Set(notChecked)],
        digests: { manifestSha256, telemetrySha256, videoSha256, chainHead },
        signerKeyFingerprint: signerFingerprint,
      },
      opts.reportPrivateKeyPem,
    );
    return { exitCode, report };
  } catch (err) {
    if (err instanceof MalformedBundleError) return { exitCode: 2, report: null, error: err.reason };
    throw err;
  }
}
