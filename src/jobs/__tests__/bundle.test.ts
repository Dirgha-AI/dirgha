/**
 * Receipt bundle export tests: deterministic stored ZIP, manifest digests,
 * redacted public view and no key/private-input leakage.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  buildJobReceiptBundle,
  buildStoredZip,
  crc32,
  publicJobProjection,
  readStoredZip,
  validateJobDocument,
  type JobOrderView,
} from "../index.js";
import { sha256Hex } from "../../receipts/index.js";

const vectors = JSON.parse(
  readFileSync(new URL("../vectors/job-v1-vectors.json", import.meta.url), "utf8"),
) as { valid_job: Record<string, unknown> };

function orderView(): JobOrderView {
  const job = validateJobDocument(vectors.valid_job, {
    now: new Date("2026-12-26T12:00:00Z"),
  }).job!;
  return {
    job_id: job.job_id,
    revision: 1,
    terms_digest: `sha256:${"a".repeat(64)}`,
    job,
    job_state: "completed",
    funds_state: "released",
    execution_state: "completed",
    external_state: "simulated_confirmed",
    operation_id: "op_0000000000000001",
    operation_status: "completed",
    receipt_refs: [],
    next_allowed_actions: ["export_receipts"],
    accepted_bid: null,
    accepted_terms_digest: `sha256:${"b".repeat(64)}`,
    milestones: [],
    deliveries: [],
    approvals: [],
    payment_receipt: null,
    dispute: null,
    simulated: true,
    created_at: "2026-12-27T10:00:00Z",
    updated_at: "2026-12-27T12:00:00Z",
  };
}

describe("stored ZIP writer", () => {
  it("round-trips entries and is deterministic", () => {
    const entries = [
      { path: "a.txt", data: Buffer.from("hello\n", "utf8") },
      { path: "dir/b.json", data: Buffer.from('{"ok":true}\n', "utf8") },
    ];
    const zip = buildStoredZip(entries);
    expect(buildStoredZip(entries).equals(zip)).toBe(true);
    const parsed = readStoredZip(zip);
    expect(parsed.map((entry) => entry.path)).toEqual(["a.txt", "dir/b.json"]);
    expect(parsed[0]!.data.toString("utf8")).toBe("hello\n");
    expect(parsed[1]!.data.toString("utf8")).toBe('{"ok":true}\n');
    expect(crc32(Buffer.from("hello\n"))).toBe(0x363a3020);
  });

  it("detects a corrupted entry", () => {
    const zip = buildStoredZip([{ path: "a.txt", data: Buffer.from("hello", "utf8") }]);
    const corrupted = Buffer.from(zip);
    const index = corrupted.indexOf(Buffer.from("hello"));
    corrupted[index] = 0x48;
    expect(() => readStoredZip(corrupted)).toThrow(/zip_crc_mismatch/);
  });
});

describe("job receipt bundle", () => {
  it("contains canonical docs, redacted public view, receipts and a verification manifest", () => {
    const order = orderView();
    const bundle = buildJobReceiptBundle({
      order,
      receipts: [
        {
          receipt_id: "order_job_1",
          kind: "order",
          digest: order.terms_digest,
          job_id: order.job_id,
          state: "completed",
          simulated: true,
        },
      ],
      generatedAt: "2026-12-27T12:10:00Z",
    });
    const entries = readStoredZip(bundle.zip);
    expect(entries.map((entry) => entry.path)).toEqual([
      "job.json",
      "public-view.json",
      "receipts.json",
      "manifest.json",
    ]);
    const byPath = new Map(entries.map((entry) => [entry.path, entry.data]));
    const manifest = JSON.parse(byPath.get("manifest.json")!.toString("utf8"));
    expect(manifest.schema).toBe("dirgha.job-bundle-manifest/v1");
    expect(manifest.keys_included).toBe(false);
    expect(manifest.private_inputs_included).toBe(false);
    expect(manifest.public_view_included).toBe(true);
    expect(manifest.job_id).toBe(order.job_id);
    for (const file of manifest.files) {
      const data = byPath.get(file.path)!;
      expect(file.sha256).toBe(sha256Hex(data));
      expect(file.bytes).toBe(data.length);
    }
    expect(bundle.manifest_digest).toBe(`sha256:${sha256Hex(byPath.get("manifest.json")!)}`);
    const publicView = JSON.parse(byPath.get("public-view.json")!.toString("utf8"));
    expect(publicView).toEqual(publicJobProjection(order.job));
    const receipts = JSON.parse(byPath.get("receipts.json")!.toString("utf8"));
    expect(receipts.schema).toBe("dirgha.job-receipts-bundle/v1");
    expect(receipts.receipts).toHaveLength(1);
    const serialized = entries.map((entry) => entry.data.toString("utf8")).join("\n");
    expect(serialized).not.toContain("private_key");
    expect(serialized).not.toContain("BEGIN PRIVATE KEY");
    expect(byPath.get("public-view.json")!.toString("utf8")).not.toContain(
      order.job.requester.wallet_id,
    );
  });

  it("is deterministic for the same input", () => {
    const order = orderView();
    const a = buildJobReceiptBundle({
      order,
      receipts: [],
      generatedAt: "2026-12-27T12:10:00Z",
    });
    const b = buildJobReceiptBundle({
      order,
      receipts: [],
      generatedAt: "2026-12-27T12:10:00Z",
    });
    expect(a.zip.equals(b.zip)).toBe(true);
    expect(a.manifest_digest).toBe(b.manifest_digest);
  });
});
