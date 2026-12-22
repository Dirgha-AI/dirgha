/**
 * Child-process worker for Guard decision-log cross-process tests.
 *
 * Usage:
 *   node --import ts-source-register.mjs guard-log-append-child.mjs <logPath> <workerIndex> <recordCount>
 *
 * Appends <recordCount> signed records from a separate OS process and prints
 * one JSON summary line (records with seq/prevHash/hash/receipt) on stdout.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [logPath, indexArg, countArg] = process.argv.slice(2);
if (
  logPath === undefined ||
  indexArg === undefined ||
  countArg === undefined
) {
  throw new Error(
    "usage: guard-log-append-child.mjs <logPath> <workerIndex> <recordCount>",
  );
}
const workerIndex = Number(indexArg);
const recordCount = Number(countArg);
const keyId = process.env.GUARD_CROSSPROC_KEY_ID;
const seedBase64 = process.env.GUARD_CROSSPROC_SEED_B64;
if (!keyId || !seedBase64) {
  throw new Error("GUARD_CROSSPROC_KEY_ID and GUARD_CROSSPROC_SEED_B64 are required");
}

const { createGuard, createGuardDecisionLog } = await import(
  "../../index.ts"
);

const cwd = mkdtempSync(join(tmpdir(), `dirgha-xproc-${workerIndex}-cwd-`));
const homeDir = mkdtempSync(join(tmpdir(), `dirgha-xproc-${workerIndex}-home-`));

const CALLS = [
  { tool: "fs_read", action: "read", target: "src/index.ts" },
  { tool: "shell", action: "exec", target: "echo hi" },
  { tool: "fs_write", action: "write", target: "../escape.txt" },
];

try {
  const guard = createGuard({
    cwd,
    homeDir,
    policyVersion: "crossproc.v1",
  });
  let nonceCounter = 0;
  const log = createGuardDecisionLog({
    path: logPath,
    auditWriter: async () => {},
    receipts: {
      signer: {
        keyId,
        privateKey: Buffer.from(seedBase64, "base64"),
      },
      issuedAt: () => "2026-12-22T00:00:00.000Z",
      nonce: () =>
        `xproc-${workerIndex}-${String(nonceCounter++).padStart(12, "0")}`,
    },
  });

  const records = [];
  for (let i = 0; i < recordCount; i++) {
    const call = CALLS[(workerIndex + i) % CALLS.length];
    const decision = guard.check(call);
    const record = await log.append({
      decision,
      call,
      module: `worker-${workerIndex}`,
      sessionId: `worker-${workerIndex}`,
      callId: `worker-${workerIndex}-call-${i}`,
    });
    records.push({
      seq: record.seq,
      prevHash: record.prevHash,
      hash: record.hash,
      module: record.module,
      callId: record.callId,
      receipt: record.receipt,
    });
  }

  process.stdout.write(
    `${JSON.stringify({ worker: workerIndex, records })}\n`,
  );
} finally {
  rmSync(cwd, { recursive: true, force: true });
  rmSync(homeDir, { recursive: true, force: true });
}
