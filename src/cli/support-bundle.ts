/**
 * Support bundle collection for `dirgha support bundle` (G13, lane L8).
 *
 * Collects, from standard locations only:
 *   - versions.json      CLI version (repo package.json), Node version, platform
 *   - lock.json          stack lock summary (dirgha stack lockfile), falling
 *                        back to the CLI's own package-lock.json summary
 *   - policies.json      policy ids from the default policy ruleset
 *   - receipt-headers.json
 *                        the last N receipt records from the local evidence
 *                        ledger, reduced to their header fields (every field
 *                        except `signature` and `fieldDigests`)
 *   - redacted-logs.txt redacted text of `*.log` / `*.txt` files under
 *                        `<home>/.dirgha/logs/` and `<cwd>/.dirgha/logs/`
 *   - manifest.json     bundle manifest listing the files and counts
 *
 * Redaction rules for logs (conservative, over-redacting is preferred):
 *   - the home directory path is replaced with `~`
 *   - secret-shaped tokens (sk-…, phc_…, 32+ char runs) become [REDACTED]
 *
 * The bundle is written as a zip of stored (uncompressed) entries using a
 * dependency-free zip writer (`writeStoredZip`), so no new dependency is
 * introduced.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { evidenceLedgerPath } from "../evidence/ledger.js";
import { parseJsonl } from "../evidence/decision-receipt.js";
import { findStackFiles, loadLockfile } from "../stack/io.js";
import { DEFAULT_RULES } from "../safety/policy.js";
import type { DecisionReceipt } from "../evidence/decision-receipt.js";
import type { PolicyRule } from "../safety/policy.js";

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(MODULE_DIR, "..", "..");

const CRC_TABLE: number[] = (() => {
  const table: number[] = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** Redact secret-shaped tokens and home paths in a log line. */
export function redactText(text: string): string {
  let out = redactHomePath(text);
  out = out.replace(
    /(sk-[A-Za-z0-9_-]{12,}|phc_[A-Za-z0-9_-]{20,}|[A-Za-z0-9_-]{32,})/g,
    "[REDACTED]",
  );
  return out;
}

function redactHomePath(s: string): string {
  const home = homedir();
  return s.split(home).join("~");
}

function readCliVersion(): string {
  try {
    const raw = readFileSync(join(REPO_ROOT, "package.json"), "utf8");
    const pkg = JSON.parse(raw) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
}

interface VersionReport {
  cli: string;
  node: string;
  platform: string;
}

function versionReport(): VersionReport {
  return { cli: readCliVersion(), node: process.version, platform: process.platform };
}

interface LockSummary {
  found: boolean;
  source?: string;
  schema?: string;
  profile?: string;
  createdAt?: string;
  modules?: Array<{ name: string; version: string; apiVersion: number }>;
  name?: string;
  version?: string;
  packages?: number;
  error?: string;
}

async function lockSummary(cwd: string): Promise<LockSummary> {
  const stack = await findStackFiles(cwd);
  if (stack.lockPath) {
    try {
      const lock = await loadLockfile(stack.lockPath);
      return {
        found: true,
        source: stack.lockPath,
        schema: lock.schema,
        profile: lock.profile,
        createdAt: lock.createdAt,
        modules: lock.modules.map((m) => ({
          name: m.name,
          version: m.version,
          apiVersion: m.apiVersion,
        })),
      };
    } catch (error) {
      return { found: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  // No stack lock in cwd: fall back to the CLI's own package-lock.json.
  const lockPath = join(REPO_ROOT, "package-lock.json");
  if (existsSync(lockPath)) {
    try {
      const raw = JSON.parse(readFileSync(lockPath, "utf8")) as {
        name?: string;
        version?: string;
        packages?: Record<string, unknown>;
      };
      return {
        found: true,
        source: lockPath,
        name: raw.name,
        version: raw.version,
        packages: raw.packages ? Object.keys(raw.packages).length : undefined,
      };
    } catch (error) {
      return { found: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  return { found: false };
}

interface PolicyRow {
  id: string;
  effect: string;
  reason: string;
}

function policyReport(): PolicyRow[] {
  return DEFAULT_RULES.map((rule: PolicyRule) => ({
    id: rule.id,
    effect: rule.effect,
    reason: rule.reason,
  }));
}

function receiptHeaderOf(receipt: DecisionReceipt): Record<string, unknown> {
  const header: Record<string, unknown> = {};
  for (const key of Object.keys(receipt)) {
    if (key === "signature" || key === "fieldDigests") continue;
    header[key] = (receipt as unknown as Record<string, unknown>)[key];
  }
  return header;
}

async function receiptHeaderReport(
  cwd: string,
  count: number,
): Promise<Array<Record<string, unknown>>> {
  const ledgerPath = evidenceLedgerPath(cwd);
  if (!existsSync(ledgerPath)) return [];
  let text: string;
  try {
    text = readFileSync(ledgerPath, "utf8");
  } catch {
    return [];
  }
  let receipts: DecisionReceipt[];
  try {
    receipts = parseJsonl(text);
  } catch {
    return [];
  }
  const last = receipts.slice(-Math.max(0, count));
  return last.map(receiptHeaderOf);
}

interface RedactedLogs {
  text: string;
  fileCount: number;
}

function redactedLogs(cwd: string): RedactedLogs {
  const home = homedir();
  const dirs = [join(home, ".dirgha", "logs"), join(cwd, ".dirgha", "logs")];
  const parts: string[] = [];
  let fileCount = 0;
  for (const dir of dirs) {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) continue;
    for (const entry of readdirSync(dir)) {
      if (!/\.(log|txt)$/i.test(entry)) continue;
      const path = join(dir, entry);
      if (!statSync(path).isFile()) continue;
      let text: string;
      try {
        text = readFileSync(path, "utf8");
      } catch {
        continue;
      }
      fileCount += 1;
      parts.push(`### ${entry}\n${redactText(text)}`);
    }
  }
  return { text: parts.length > 0 ? parts.join("\n") : "no logs found", fileCount };
}

function jsonText(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export interface SupportBundleFiles {
  [name: string]: string;
}

/**
 * Collect the support bundle files (entry name -> utf8 content).
 * `receiptCount` bounds how many of the last evidence ledger receipts
 * are reduced to their header fields.
 */
export async function collectSupportBundle(
  cwd: string,
  receiptCount: number,
): Promise<SupportBundleFiles> {
  const versions = versionReport();
  const lock = await lockSummary(cwd);
  const policies = policyReport();
  const receiptHeaders = await receiptHeaderReport(cwd, receiptCount);
  const logs = redactedLogs(cwd);

  const files: SupportBundleFiles = {};
  files["versions.json"] = jsonText(versions);
  files["lock.json"] = jsonText(lock);
  files["policies.json"] = jsonText(policies);
  files["receipt-headers.json"] = jsonText(receiptHeaders);
  files["redacted-logs.txt"] = logs.text;

  const names = Object.keys(files);
  const manifest = {
    schema: "dirgha.support-bundle/1",
    generatedAt: new Date().toISOString(),
    cwd,
    files: names,
    counts: { receipts: receiptHeaders.length, logsFiles: logs.fileCount },
  };
  files["manifest.json"] = jsonText(manifest);
  return files;
}

/**
 * Write entries as a zip of stored (uncompressed) entries.
 * `entries` is an array of [name, content] pairs.
 */
export function writeStoredZip(entries: Array<[string, string]>): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const dataBuf = Buffer.from(data, "utf8");
    const crc = crc32(dataBuf);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    localChunks.push(local, nameBuf, dataBuf);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centralChunks.push(central, nameBuf);
    offset += 30 + nameBuf.length + dataBuf.length;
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
