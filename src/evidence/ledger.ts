/**
 * Local append-only evidence ledger for canonical Dirgha decision receipts.
 *
 * The ledger stores signed receipts as canonical JSONL. It does not grant
 * permission and does not claim that a signed statement is true; it preserves
 * the exact record for offline verification and export.
 *
 * Every acknowledged append also rewrites a signed checkpoint OUTSIDE the
 * ledger directory (see `evidenceCheckpointPath`): the checkpoint binds the
 * covered count plus head/chain digests, so deleting the last N ledger
 * records is detected as `truncated` by verification instead of silently
 * passing with a shorter, still-valid prefix. A checkpoint write failure
 * after a durable receipt append throws loudly; the receipt is already on
 * disk and the next append (or an explicit `writeCheckpoint`) re-covers it.
 * Ledgers written before checkpoints existed have no checkpoint file and
 * keep verifying exactly as before.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdir, open, readFile, rename } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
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
import {
  createEvidenceCheckpoint,
  signEvidenceCheckpoint,
  type EvidenceCheckpoint,
} from "./checkpoint.js";

export function evidenceLedgerPath(cwd: string = process.cwd(), home: string = homedir()): string {
  const workspaceId = createHash("sha256").update(resolve(cwd), "utf8").digest("hex").slice(0, 16);
  return join(home, ".dirgha", "evidence", `${workspaceId}.jsonl`);
}

/**
 * Default checkpoint path for a ledger: a sibling `*-checkpoints` directory
 * next to the ledger directory, e.g. `~/.dirgha/evidence/<id>.jsonl` is
 * checkpointed at `~/.dirgha/evidence-checkpoints/<id>.checkpoint.json`.
 * The checkpoint deliberately does not live in the ledger directory, so
 * truncating the ledger file does not also erase the checkpoint.
 */
export function evidenceCheckpointPath(ledgerPath: string): string {
  const resolved = resolve(ledgerPath);
  const ledgerDir = dirname(resolved);
  const base = basename(resolved).replace(/\.jsonl$/i, "");
  return join(dirname(ledgerDir), `${basename(ledgerDir)}-checkpoints`, `${base}.checkpoint.json`);
}

export interface EvidenceLedgerOptions {
  /** Explicit checkpoint location; defaults to `evidenceCheckpointPath(path)`. */
  checkpointPath?: string;
}

export class EvidenceLedger {
  readonly path: string;
  readonly checkpointPath: string;

  constructor(path: string, options: EvidenceLedgerOptions = {}) {
    this.path = path;
    this.checkpointPath = options.checkpointPath ?? evidenceCheckpointPath(path);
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
    await this.writeCheckpoint(privateKey, keyId);
    return receipt;
  }

  /**
   * Sign and durably store a checkpoint covering every receipt currently in
   * the ledger. Called on every append; also the explicit close/flush path
   * for ledgers whose files were written before checkpoints existed.
   */
  async writeCheckpoint(
    privateKey: string | Parameters<typeof signEvidenceCheckpoint>[1],
    keyId: string,
  ): Promise<EvidenceCheckpoint> {
    const checkpoint = signEvidenceCheckpoint(
      createEvidenceCheckpoint(await this.read()),
      privateKey,
      keyId,
    );
    await mkdir(dirname(this.checkpointPath), { recursive: true, mode: 0o700 });
    const temporary = `${this.checkpointPath}.tmp-${process.pid}`;
    const handle = await open(temporary, "w", 0o600);
    try {
      await handle.writeFile(`${canonicalizeJcs(checkpoint)}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, this.checkpointPath);
    // Best-effort directory fsync so the rename itself is durable. Some
    // platforms (notably Windows) refuse directory handles; the checkpoint
    // file contents were already synced before the rename.
    try {
      const directory = await open(dirname(this.checkpointPath), "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    } catch {
      // Ignore: directory sync is unsupported here, file sync already ran.
    }
    return checkpoint;
  }

  /** The stored checkpoint, or null when this ledger has none (legacy). */
  async readCheckpoint(): Promise<EvidenceCheckpoint | null> {
    let text: string;
    try {
      text = await readFile(this.checkpointPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    return JSON.parse(text) as EvidenceCheckpoint;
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
    const bundle = createEvidenceBundle(await this.read(), metadata);
    if (metadata.checkpoint === undefined) {
      const checkpoint = await this.readCheckpoint();
      if (checkpoint !== null) {
        bundle.checkpoint = checkpoint;
      }
    }
    return bundle;
  }

  async verify(publicKey: string | Parameters<typeof verifyBundle>[1]) {
    return verifyBundle(await this.export(), publicKey);
  }
}
