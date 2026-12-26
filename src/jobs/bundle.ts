/**
 * jobs/bundle.ts — offline receipt bundle export (ZIP, stored entries).
 *
 * The bundle contains the canonical job document, the redacted public view,
 * the joined receipt references and the signed execution/verification
 * receipts, plus a verification manifest with per-file SHA-256 digests. It
 * never includes private keys or private inputs.
 *
 * The ZIP writer is dependency-free (stored entries, UTF-8 names, fixed DOS
 * timestamp so the same input produces the same bytes).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { canonicalizeJcs, sha256Hex } from "../evidence/canonical.js";
import { publicJobProjection } from "./projections.js";
import type { JobOrderView, ReceiptRef } from "./service.js";

export const JOB_BUNDLE_SCHEMA = "dirgha.job-bundle/v1" as const;
export const JOB_BUNDLE_MANIFEST_SCHEMA = "dirgha.job-bundle-manifest/v1" as const;
export const JOB_RECEIPTS_BUNDLE_SCHEMA = "dirgha.job-receipts-bundle/v1" as const;

export interface BundleFile {
  path: string;
  data: Buffer;
}

export interface BundleManifestFile {
  path: string;
  sha256: string;
  bytes: number;
}

export interface BundleManifest {
  schema: typeof JOB_BUNDLE_MANIFEST_SCHEMA;
  job_id: string;
  terms_digest: string;
  generated_at: string;
  files: BundleManifestFile[];
  public_view_included: boolean;
  private_inputs_included: false;
  keys_included: false;
  verification: {
    command: string;
    notes: string[];
  };
}

export interface JobReceiptBundle {
  zip: Buffer;
  manifest: BundleManifest;
  manifest_digest: string;
  files: BundleFile[];
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

export function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Fixed DOS timestamp: 2026-01-01 00:00:00. */
const DOS_TIME = 0;
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;

/** Build a stored (uncompressed) ZIP archive with deterministic bytes. */
export function buildStoredZip(entries: readonly BundleFile[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.path, "utf8");
    const data = entry.data;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralDirectory, eocd]);
}

/** Parse a stored ZIP archive produced by `buildStoredZip`. */
export function readStoredZip(zip: Buffer): BundleFile[] {
  let eocdOffset = -1;
  for (let index = zip.length - 22; index >= 0; index -= 1) {
    if (zip.readUInt32LE(index) === 0x06054b50) {
      eocdOffset = index;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error("zip_eocd_missing");
  const count = zip.readUInt16LE(eocdOffset + 10);
  let cursor = zip.readUInt32LE(eocdOffset + 16);
  const entries: BundleFile[] = [];
  for (let index = 0; index < count; index += 1) {
    if (zip.readUInt32LE(cursor) !== 0x02014b50) throw new Error("zip_central_header_invalid");
    const method = zip.readUInt16LE(cursor + 10);
    if (method !== 0) throw new Error("zip_entry_not_stored");
    const crc = zip.readUInt32LE(cursor + 16);
    const size = zip.readUInt32LE(cursor + 24);
    const nameLength = zip.readUInt16LE(cursor + 28);
    const extraLength = zip.readUInt16LE(cursor + 30);
    const commentLength = zip.readUInt16LE(cursor + 32);
    const localOffset = zip.readUInt32LE(cursor + 42);
    const name = zip.subarray(cursor + 46, cursor + 46 + nameLength).toString("utf8");
    if (zip.readUInt32LE(localOffset) !== 0x04034b50) throw new Error("zip_local_header_invalid");
    const localNameLength = zip.readUInt16LE(localOffset + 26);
    const localExtraLength = zip.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const data = Buffer.from(zip.subarray(dataStart, dataStart + size));
    if (crc32(data) !== crc) throw new Error(`zip_crc_mismatch:${name}`);
    entries.push({ path: name, data });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

export interface BuildJobReceiptBundleInput {
  order: JobOrderView;
  receipts: readonly ReceiptRef[];
  generatedAt?: string;
}

export function buildJobReceiptBundle(input: BuildJobReceiptBundleInput): JobReceiptBundle {
  const { order } = input;
  const generatedAt = input.generatedAt ?? new Date().toISOString();
  const jobBytes = Buffer.from(canonicalizeJcs(order.job as unknown as Record<string, unknown>), "utf8");
  const publicView = publicJobProjection(order.job);
  const publicBytes = Buffer.from(`${JSON.stringify(publicView, null, 2)}\n`, "utf8");
  const receiptsDocument = {
    schema: JOB_RECEIPTS_BUNDLE_SCHEMA,
    job_id: order.job_id,
    terms_digest: order.terms_digest,
    accepted_terms_digest: order.accepted_terms_digest,
    job_state: order.job_state,
    funds_state: order.funds_state,
    execution_state: order.execution_state,
    external_state: order.external_state,
    receipts: input.receipts,
    execution_receipts: order.deliveries.map((delivery) => delivery.execution_receipt),
    verification_receipts: order.milestones
      .map((milestone) => milestone.verification_receipt)
      .filter((receipt): receipt is NonNullable<typeof receipt> => Boolean(receipt)),
    payment_receipts: order.milestones
      .map((milestone) => milestone.payment_receipt)
      .filter((receipt): receipt is NonNullable<typeof receipt> => Boolean(receipt)),
    approvals: order.approvals,
    dispute: order.dispute,
  };
  const receiptsBytes = Buffer.from(`${JSON.stringify(receiptsDocument, null, 2)}\n`, "utf8");

  const contentFiles: BundleFile[] = [
    { path: "job.json", data: jobBytes },
    { path: "public-view.json", data: publicBytes },
    { path: "receipts.json", data: receiptsBytes },
  ];
  const manifest: BundleManifest = {
    schema: JOB_BUNDLE_MANIFEST_SCHEMA,
    job_id: order.job_id,
    terms_digest: order.terms_digest,
    generated_at: generatedAt,
    files: contentFiles.map((file) => ({
      path: file.path,
      sha256: sha256Hex(file.data),
      bytes: file.data.length,
    })),
    public_view_included: true,
    private_inputs_included: false,
    keys_included: false,
    verification: {
      command: "dirgha receipt verify --in <receipt.json> --trust-store <trust.json>",
      notes: [
        "Execution receipts are signed by the worker's Dirgha key; payment receipts are issued by the Abundance service/rail.",
        "A job is paid only when the order funds_state is released and the external rail state is confirmed.",
        "No private keys or private input files are included in this bundle.",
      ],
    },
  };
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  const files: BundleFile[] = [...contentFiles, { path: "manifest.json", data: manifestBytes }];
  return {
    zip: buildStoredZip(files),
    manifest,
    manifest_digest: `sha256:${sha256Hex(manifestBytes)}`,
    files,
  };
}
