/**
 * Minimal reader for npm package tarballs (gzip + ustar).
 *
 * Dependencies stay at zero so plugin install works anywhere the CLI
 * runs. Only regular files are returned; directory entries, links and
 * pax/GNU metadata headers are skipped. Paths are normalised to the
 * package root (`package/index.mjs` → `index.mjs`) and any traversal
 * is rejected before the caller sees the file list.
 */

import { gunzipSync } from "node:zlib";

export interface TarballFile {
  path: string;
  data: Buffer;
}

export interface ExtractLimits {
  maxFiles?: number;
  maxBytes?: number;
  maxFileBytes?: number;
}

export class TarballError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TarballError";
  }
}

function readField(header: Buffer, start: number, length: number): string {
  const slice = header.subarray(start, start + length);
  const end = slice.indexOf(0);
  return (end === -1 ? slice : slice.subarray(0, end)).toString("utf8").trim();
}

function normalisePath(raw: string): string {
  const parts = raw.replace(/\\/g, "/").split("/").filter((p) => p.length > 0 && p !== ".");
  if (parts.some((p) => p === "..")) {
    throw new TarballError(`tarball entry escapes the package root: ${raw}`);
  }
  const withoutRoot = parts.length > 1 && parts[0] === "package" ? parts.slice(1) : parts;
  if (withoutRoot.length === 0) {
    throw new TarballError(`tarball entry has no file name: ${raw}`);
  }
  return withoutRoot.join("/");
}

export function extractTarball(gz: Buffer, limits: ExtractLimits = {}): TarballFile[] {
  const maxFiles = limits.maxFiles ?? 2000;
  const maxBytes = limits.maxBytes ?? 32 * 1024 * 1024;
  const maxFileBytes = limits.maxFileBytes ?? 8 * 1024 * 1024;

  let tar: Buffer;
  try {
    tar = gunzipSync(gz);
  } catch (err) {
    throw new TarballError(
      `not a gzip tarball: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const files: TarballFile[] = [];
  let total = 0;
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;

    const name = readField(header, 0, 100);
    const prefix = readField(header, 345, 155);
    const sizeField = readField(header, 124, 12);
    const size = sizeField.length > 0 ? Number.parseInt(sizeField, 8) : 0;
    const type = String.fromCharCode(header[156] ?? 0);
    offset += 512;
    if (!Number.isFinite(size) || size < 0) {
      throw new TarballError(`tarball entry "${name}" has an invalid size`);
    }
    const end = offset + size;
    if (end > tar.length) {
      throw new TarballError(`tarball entry "${name}" is truncated`);
    }
    const data = tar.subarray(offset, end);
    offset += Math.ceil(size / 512) * 512;

    const isFile = type === "0" || type === "\0" || type === "";
    if (!isFile) continue;

    const path = normalisePath(prefix.length > 0 ? `${prefix}/${name}` : name);
    if (data.length > maxFileBytes) {
      throw new TarballError(
        `tarball entry "${path}" is ${data.length} bytes (limit ${maxFileBytes})`,
      );
    }
    total += data.length;
    if (total > maxBytes) {
      throw new TarballError(`tarball exceeds the ${maxBytes} byte limit`);
    }
    files.push({ path, data: Buffer.from(data) });
    if (files.length > maxFiles) {
      throw new TarballError(`tarball has more than ${maxFiles} files`);
    }
  }
  if (files.length === 0) {
    throw new TarballError("tarball contains no files");
  }
  return files;
}
