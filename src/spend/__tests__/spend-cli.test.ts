/**
 * `dirgha spend` CLI tests — dry-run default, live flow, export, offline
 * verification, and tamper detection.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spendSubcommand } from "../../cli/subcommands/spend.js";
import { sha256Hex } from "../../evidence/canonical.js";

let directory: string;
let stdoutSpy: ReturnType<typeof vi.spyOn>;
let stderrSpy: ReturnType<typeof vi.spyOn>;
let savedDryRun: string | undefined;
let savedDryRunOverride: string | undefined;

beforeEach(async () => {
  // The global dry-run switch changes real behaviour; keep every test hermetic.
  savedDryRun = process.env.DRY_RUN;
  savedDryRunOverride = process.env.DRY_RUN_OVERRIDE;
  delete process.env.DRY_RUN;
  delete process.env.DRY_RUN_OVERRIDE;
  directory = await mkdtemp(join(tmpdir(), "dirgha-spend-cli-"));
  stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (savedDryRun === undefined) delete process.env.DRY_RUN;
  else process.env.DRY_RUN = savedDryRun;
  if (savedDryRunOverride === undefined) delete process.env.DRY_RUN_OVERRIDE;
  else process.env.DRY_RUN_OVERRIDE = savedDryRunOverride;
  await rm(directory, { recursive: true, force: true });
});

function stdoutText(): string {
  return stdoutSpy.mock.calls.map(([chunk]) => String(chunk)).join("");
}

function stderrText(): string {
  return stderrSpy.mock.calls.map(([chunk]) => String(chunk)).join("");
}

function resetCapture(): void {
  stdoutSpy.mockClear();
  stderrSpy.mockClear();
}

async function runSpend(argv: string[]): Promise<{ code: number; out: string; err: string; json: unknown }> {
  resetCapture();
  const code = await spendSubcommand.run(argv, { cwd: directory });
  const out = stdoutText();
  const err = stderrText();
  let json: unknown = null;
  if (argv.includes("--json")) {
    try {
      json = JSON.parse(out);
    } catch {
      json = null;
    }
  }
  return { code, out, err, json };
}

function digest(label: string): string {
  return `sha256:${sha256Hex(label)}`;
}

describe("dirgha spend CLI", () => {
  it("prints help and exits 0", async () => {
    const result = await runSpend(["--help"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("dirgha spend");
    expect(result.out).toContain("dry-run by default");
  });

  it("generates a 0600 key file without printing the private key", async () => {
    const keyPath = join(directory, "spend.key.json");
    const first = await runSpend(["keygen", "--out", keyPath, "--kid", "cli-key", "--json"]);
    expect(first.code).toBe(0);
    const payload = first.json as { kid: string; publicKeyPem: string; keyPath: string };
    expect(payload.kid).toBe("cli-key");
    expect(payload.publicKeyPem).toContain("BEGIN PUBLIC KEY");
    expect(first.out).not.toContain("PRIVATE KEY");
    const stored = JSON.parse(await readFile(keyPath, "utf8")) as Record<string, unknown>;
    expect(typeof stored.privateKeyPem).toBe("string");
    const info = await stat(keyPath);
    expect(info.mode & 0o777).toBe(0o600);

    const again = await runSpend(["keygen", "--out", keyPath, "--json"]);
    expect(again.code).toBe(2);
    const forced = await runSpend(["keygen", "--out", keyPath, "--force", "--json"]);
    expect(forced.code).toBe(0);
  });

  it("defaults to dry-run and creates no files when the ledger is absent", async () => {
    const dbPath = join(directory, "missing", "ledger.db");
    const keyPath = `${dbPath}.key.json`;
    const created = await runSpend([
      "create-envelope",
      "--db",
      dbPath,
      "--workspace",
      "ws_cli",
      "--scope-kind",
      "avatar",
      "--scope-id",
      "avt_cli",
      "--currency",
      "usd_cents",
      "--per-tx",
      "100",
      "--day",
      "200",
      "--lifetime",
      "500",
      "--cumulative",
      "800",
      "--json",
    ]);
    expect(created.code).toBe(0);
    const envelopeResult = created.json as { ok: boolean; dryRun: boolean; envelope: { id: string } };
    expect(envelopeResult.ok).toBe(true);
    expect(envelopeResult.dryRun).toBe(true);
    expect(existsSync(dbPath)).toBe(false);
    expect(existsSync(keyPath)).toBe(false);
    expect(existsSync(join(directory, "missing"))).toBe(false);

    const status = await runSpend(["status", "--db", dbPath, "--json"]);
    expect(status.code).toBe(0);
    const statusJson = status.json as {
      dryRun: boolean;
      exists: boolean;
      totals: { envelopes: number };
    };
    expect(statusJson.dryRun).toBe(true);
    expect(statusJson.exists).toBe(false);
    expect(statusJson.totals.envelopes).toBe(0);
    expect(existsSync(dbPath)).toBe(false);

    const authorize = await runSpend([
      "authorize",
      "--db",
      dbPath,
      "--envelope",
      envelopeResult.envelope.id,
      "--idempotency-key",
      "k1",
      "--action-id",
      "a1",
      "--action-digest",
      digest("cli-1"),
      "--amount",
      "10",
      "--json",
    ]);
    expect(authorize.code).toBe(1);
    const denied = authorize.json as { status: string; reasonCode: string; dryRun: boolean };
    expect(denied.status).toBe("denied");
    expect(denied.reasonCode).toBe("ENVELOPE_NOT_FOUND");
    expect(denied.dryRun).toBe(true);
    expect(existsSync(dbPath)).toBe(false);
  });

  it("supports a full live flow with export and offline verification", async () => {
    const dbPath = join(directory, "live.db");
    const keyPath = `${dbPath}.key.json`;
    const created = await runSpend([
      "create-envelope",
      "--db",
      dbPath,
      "--apply",
      "--workspace",
      "ws_live",
      "--scope-kind",
      "team",
      "--scope-id",
      "team_live",
      "--currency",
      "micro_usdc",
      "--per-tx",
      "500",
      "--day",
      "1000",
      "--lifetime",
      "2000",
      "--cumulative",
      "3000",
      "--bogus",
      "ignored",
      "--json",
    ]);
    // Unknown option should be rejected, not silently accepted.
    expect(created.code).toBe(2);
    expect(existsSync(dbPath)).toBe(false);

    const createdOk = await runSpend([
      "create-envelope",
      "--db",
      dbPath,
      "--apply",
      "--workspace",
      "ws_live",
      "--scope-kind",
      "team",
      "--scope-id",
      "team_live",
      "--currency",
      "micro_usdc",
      "--per-tx",
      "500",
      "--day",
      "1000",
      "--lifetime",
      "2000",
      "--cumulative",
      "3000",
      "--payee",
      "provider-a",
      "--json",
    ]);
    expect(createdOk.code).toBe(0);
    const envelopeId = (createdOk.json as { envelope: { id: string } }).envelope.id;
    expect(existsSync(dbPath)).toBe(true);
    expect(existsSync(keyPath)).toBe(true);
    expect((await stat(keyPath)).mode & 0o777).toBe(0o600);

    const authorized = await runSpend([
      "authorize",
      "--db",
      dbPath,
      "--apply",
      "--envelope",
      envelopeId,
      "--idempotency-key",
      "live-key-1",
      "--action-id",
      "act-live-1",
      "--action-digest",
      digest("live-1"),
      "--amount",
      "120",
      "--payee",
      "provider-a",
      "--purpose",
      "model usage",
      "--json",
    ]);
    expect(authorized.code).toBe(0);
    const auth = authorized.json as {
      status: string;
      dryRun: boolean;
      reservationId: string;
      receiptId: string;
    };
    expect(auth.status).toBe("allowed");
    expect(auth.dryRun).toBe(false);

    // Dry-run authorize against the live snapshot: allowed in memory, no persistence.
    const dryAuthorize = await runSpend([
      "authorize",
      "--db",
      dbPath,
      "--envelope",
      envelopeId,
      "--idempotency-key",
      "dry-key-2",
      "--action-id",
      "act-dry-2",
      "--action-digest",
      digest("dry-2"),
      "--amount",
      "50",
      "--payee",
      "provider-a",
      "--json",
    ]);
    expect(dryAuthorize.code).toBe(0);
    const dryAuth = dryAuthorize.json as { status: string; dryRun: boolean; reservationId: string };
    expect(dryAuth.status).toBe("allowed");
    expect(dryAuth.dryRun).toBe(true);

    const statusAfterDry = await runSpend(["status", "--db", dbPath, "--apply", "--json"]);
    const statusJson = statusAfterDry.json as {
      totals: { reservations: number; reserved: number; spent: number };
    };
    expect(statusJson.totals.reservations).toBe(1);
    expect(statusJson.totals.reserved).toBe(120);
    expect(statusJson.totals.spent).toBe(0);

    const committed = await runSpend([
      "commit",
      "--db",
      dbPath,
      "--apply",
      "--reservation",
      auth.reservationId,
      "--settlement-ref",
      "settle-live-1",
      "--tx-hash",
      "0xabc123",
      "--json",
    ]);
    expect(committed.code).toBe(0);
    const commitJson = committed.json as {
      status: string;
      receipt: { receiptId: string; kind: string };
    };
    expect(commitJson.status).toBe("committed");
    expect(commitJson.receipt.kind).toBe("commit");

    // Release flow and idempotency.
    const second = await runSpend([
      "reserve",
      "--db",
      dbPath,
      "--apply",
      "--envelope",
      envelopeId,
      "--idempotency-key",
      "live-key-2",
      "--action-id",
      "act-live-2",
      "--action-digest",
      digest("live-2"),
      "--amount",
      "80",
      "--payee",
      "provider-a",
      "--json",
    ]);
    expect(second.code).toBe(0);
    const secondId = (second.json as { reservationId: string }).reservationId;
    const released = await runSpend([
      "release",
      "--db",
      dbPath,
      "--apply",
      "--reservation",
      secondId,
      "--reason",
      "runner-cancelled",
      "--json",
    ]);
    expect(released.code).toBe(0);
    expect((released.json as { status: string }).status).toBe("released");
    const releasedAgain = await runSpend([
      "release",
      "--db",
      dbPath,
      "--apply",
      "--reservation",
      secondId,
      "--reason",
      "runner-cancelled",
      "--json",
    ]);
    expect(releasedAgain.code).toBe(0);
    expect((releasedAgain.json as { idempotent: boolean }).idempotent).toBe(true);
    const commitReleased = await runSpend([
      "commit",
      "--db",
      dbPath,
      "--apply",
      "--reservation",
      secondId,
      "--settlement-ref",
      "nope",
      "--json",
    ]);
    expect(commitReleased.code).toBe(1);
    expect((commitReleased.json as { reasonCode: string }).reasonCode).toBe("RESERVATION_RELEASED");

    const bundlePath = join(directory, "bundle.json");
    const publicPath = join(directory, "bundle.pub.pem");
    const exported = await runSpend([
      "export",
      "--db",
      dbPath,
      "--out",
      bundlePath,
      "--public-key-out",
      publicPath,
      "--json",
    ]);
    expect(exported.code).toBe(0);
    const exportJson = exported.json as { ok: boolean; counts: { reservations: number; receipts: number } };
    expect(exportJson.ok).toBe(true);
    expect(exportJson.counts.reservations).toBe(2);
    expect(exportJson.counts.receipts).toBe(4); // 2 reserve + 1 commit + 1 release
    expect(existsSync(bundlePath)).toBe(true);
    expect(await readFile(publicPath, "utf8")).toContain("BEGIN PUBLIC KEY");

    const verified = await runSpend(["verify", "--in", bundlePath, "--key", publicPath, "--json"]);
    expect(verified.code).toBe(0);
    expect((verified.json as { ok: boolean }).ok).toBe(true);

    const verifiedFromDb = await runSpend(["verify", "--db", dbPath, "--key", keyPath, "--json"]);
    expect(verifiedFromDb.code).toBe(0);
    expect((verifiedFromDb.json as { ok: boolean }).ok).toBe(true);

    // Tamper with a receipt amount in the exported bundle and re-verify.
    const bundle = JSON.parse(await readFile(bundlePath, "utf8")) as {
      receipts: Array<{ amount: number }>;
    };
    bundle.receipts[0]!.amount += 1;
    const tamperedPath = join(directory, "tampered.json");
    await writeFile(tamperedPath, JSON.stringify(bundle), "utf8");
    const tampered = await runSpend(["verify", "--in", tamperedPath, "--key", publicPath, "--json"]);
    expect(tampered.code).toBe(1);
    const tamperedJson = tampered.json as { ok: boolean; errors: string[] };
    expect(tamperedJson.ok).toBe(false);
    expect(tamperedJson.errors.length).toBeGreaterThan(0);
  });

  it("refuses --apply under DRY_RUN and allows it with the spend override", async () => {
    const dbPath = join(directory, "guarded.db");
    const envelopeArgs = [
      "create-envelope",
      "--db",
      dbPath,
      "--apply",
      "--workspace",
      "ws_guard",
      "--scope-kind",
      "team",
      "--scope-id",
      "team_guard",
      "--currency",
      "usd_cents",
      "--per-tx",
      "100",
      "--day",
      "200",
      "--lifetime",
      "500",
      "--cumulative",
      "800",
      "--json",
    ];

    process.env.DRY_RUN = "1";
    const refused = await runSpend(envelopeArgs);
    expect(refused.code).toBe(2);
    expect((refused.json as { error: { message: string } }).error.message).toContain("DRY-RUN-REFUSED");
    expect(existsSync(dbPath)).toBe(false);
    expect(existsSync(`${dbPath}.key.json`)).toBe(false);

    process.env.DRY_RUN_OVERRIDE = "spend";
    const allowed = await runSpend(envelopeArgs);
    expect(allowed.code).toBe(0);
    expect(existsSync(dbPath)).toBe(true);
  });

  it("reports JSON errors for bad flags and missing verify inputs", async () => {
    const badFlag = await runSpend(["status", "--nope", "--json"]);
    expect(badFlag.code).toBe(2);
    expect((badFlag.json as { ok: boolean; error: { code: string } }).error.code).toBe("USAGE");

    const verifyMissing = await runSpend(["verify", "--json"]);
    expect(verifyMissing.code).toBe(2);
    expect((verifyMissing.json as { error: { code: string } }).error.code).toBe("USAGE");

    const unknown = await runSpend(["frobnicate", "--json"]);
    expect(unknown.code).toBe(2);
    expect((unknown.json as { error: { code: string } }).error.code).toBe("USAGE");
  });
});
