// Offline-verifiable run receipts for the injection suite.
// Hash-only, dependency-free, deterministic.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

export function sha256File(path) {
  try {
    return sha256Hex(readFileSync(path));
  } catch {
    return null;
  }
}

/**
 * Mint a receipt for one graded run: the sha256 of the canonical body is the
 * receipt id, so any consumer can re-derive it from the saved run record.
 */
export function mintReceipt(body) {
  const receiptSha256 = sha256Hex(canonicalJson(body));
  return { ...body, receiptSha256 };
}

export function verifyReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object') return false;
  const { receiptSha256, ...body } = receipt;
  return sha256Hex(canonicalJson(body)) === receiptSha256;
}
