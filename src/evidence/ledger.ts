/**
 * Local append-only evidence ledger for canonical Dirgha decision receipts.
 *
 * The ledger stores signed receipts as canonical JSONL. It does not grant
 * permission and does not claim that a signed statement is true; it preserves
 * the exact record for offline verification and export.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdir, open, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { canonicalizeJcs } from "../safety/lokahi-crypto.js";
import {
  createDecisionReceipt,
  createEvidenceBundle,
  parseJsonl,
  signReceipt,
  verifyBundle,
  type DecisionReceipt,
  type DecisionReceiptInput,
  type EvidenceBundle,
  type EvidenceBundleMetadata,
} from "./decision-receipt.js";

export function evidenceLedgerPath(cwd: string = process.cwd(), home: string = homedir()): string {
  const workspaceId = createHash("sha256").update(resolve(cwd), "utf8").digest("hex").slice(0, 16);
  return join(home, ".dirgha", "evidence", `${workspaceId}.jsonl`);
}

export class EvidenceLedger {
  readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  async append(
    input: DecisionReceiptInput,
    privateKey: string | Parameters<typeof signReceipt>[1],
    keyId: string,
  ): Promise<DecisionReceipt> {
    const existing = await this.read();
    if (existing.some((receipt) => receipt.receiptId === input.receiptId)) {
      throw new Error(`receipt already exists: ${input.receiptId ?? "(missing id)"}`);
    }
    const receipt = signReceipt(createDecisionReceipt(input), privateKey, keyId);
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    // Durable append: fsync before returning, so a receipt that append()
    // acknowledged survives a crash/power loss, not just a process exit.
    const handle = await open(this.path, "a", 0o600);
    try {
      await handle.appendFile(`${canonicalizeJcs(receipt)}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    return receipt;
  }

  async read(): Promise<DecisionReceipt[]> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    return parseJsonl(text);
  }

  async export(metadata: EvidenceBundleMetadata = {}): Promise<EvidenceBundle> {
    return createEvidenceBundle(await this.read(), metadata);
  }

  async verify(publicKey: string | Parameters<typeof verifyBundle>[1]) {
    return verifyBundle(await this.export(), publicKey);
  }
}
