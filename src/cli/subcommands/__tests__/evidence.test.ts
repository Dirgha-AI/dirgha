/**
 * Offline tests for the evidence CLI command.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evidenceSubcommand } from "../evidence.js";
import {
  EvidenceLedger,
  createDecisionReceipt,
  createEvidenceBundle,
  evidenceLedgerPath,
  exportJsonl,
  parseJsonl,
  signReceipt,
  verifyBundle,
  type DecisionReceiptInput,
} from "../../../evidence/index.js";
import { canonicalizeJcs, generateEd25519Keypair } from "../../../safety/lokahi-crypto.js";
import { verifyEvidenceBundle } from "../../../../packages/control-plane/src/evidence/verify.js";
import {
  generateEd25519Keypair as generateControlPlaneKeypair,
  newId,
  randomToken,
  sha256Hex,
} from "../../../../packages/control-plane/src/lib/crypto.js";
import { api, startTestServer } from "../../../../packages/control-plane/test/support.js";

const ISSUED_AT = "2026-12-08T00:00:00.000Z";
const ACTION_DIGEST = `sha256:${"a".repeat(64)}`;

let directory: string;
let stdout: ReturnType<typeof vi.spyOn>;
let stderr: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "dirgha-evidence-cli-"));
  stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

function input(overrides: Partial<DecisionReceiptInput> = {}): DecisionReceiptInput {
  return {
    receiptId: "dr_test_1",
    actionId: "action-1",
    actionDigest: ACTION_DIGEST,
    decision: "ALLOW",
    reasonCode: "test_allow",
    policy: { pack: "test/1" },
    issuedAt: ISSUED_AT,
    ...overrides,
  };
}

function stdoutText(): string {
  return stdout.mock.calls.map(([chunk]) => String(chunk)).join("");
}

function stderrText(): string {
  return stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
}

async function ledger(): Promise<EvidenceLedger> {
  return new EvidenceLedger(evidenceLedgerPath(directory));
}

async function publicKeyPath(publicKeyPem = generateEd25519Keypair().publicKeyPem): Promise<string> {
  const path = join(directory, "public.pem");
  await writeFile(path, publicKeyPem, "utf8");
  return path;
}

async function seedControlPlane(server: Awaited<ReturnType<typeof startTestServer>>) {
  const now = new Date().toISOString();
  const user = server.repo.createUser({
    id: newId("usr"),
    email: `${randomToken(6).toLowerCase()}@example.test`,
    name: "Evidence Tester",
    passwordHash: "not-used-in-this-slice",
    createdAt: now,
  });
  const workspace = server.repo.createWorkspace({
    id: newId("wsp"),
    name: "Evidence workspace",
    slug: `evidence-${randomToken(6).toLowerCase()}`,
    createdBy: user.id,
    createdAt: now,
  });
  server.repo.addMember({ workspaceId: workspace.id, userId: user.id, role: "owner", createdAt: now });
  const sessionToken = randomToken(24);
  const csrf = randomToken(16);
  server.repo.createSession({
    id: newId("sess"),
    userId: user.id,
    tokenHash: sha256Hex(sessionToken),
    csrfHash: sha256Hex(csrf),
    createdAt: now,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  return {
    workspaceId: workspace.id,
    cookie: `dirgha_session=${sessionToken}; dirgha_csrf=${csrf}`,
    csrf,
  };
}

describe("dirgha evidence command", () => {
  it("registers the evidence verb", () => {
    expect(evidenceSubcommand.name).toBe("evidence");
  });

  it("shows help without touching the ledger", async () => {
    expect(await evidenceSubcommand.run(["--help"], { cwd: directory })).toBe(0);
  });

  it("requires a trusted key for verification", async () => {
    expect(await evidenceSubcommand.run(["verify"], { cwd: directory })).toBe(2);
  });

  it("rejects unknown commands and options", async () => {
    expect(await evidenceSubcommand.run(["unknown"], { cwd: directory })).toBe(2);
    expect(await evidenceSubcommand.run(["export", "--bogus"], { cwd: directory })).toBe(2);
  });

  it("exports canonical JSONL that round-trips to the same receipts", async () => {
    const local = await ledger();
    const keys = generateEd25519Keypair();
    const receipt = await local.append(input(), keys.privateKeyPem, "evidence-key");

    expect(await evidenceSubcommand.run(["export", "--format", "jsonl"], { cwd: directory })).toBe(0);
    const text = stdoutText();
    expect(text).toBe(`${exportJsonl(createEvidenceBundle([receipt]))}`);
    expect(text.endsWith("\n")).toBe(true);
    expect(parseJsonl(text)).toEqual([receipt]);
    expect(text.trim().split("\n")).toEqual([canonicalizeJcs(receipt)]);
  });

  it("exports JSONL to a file and verifies it through the Control Plane", async () => {
    const local = await ledger();
    const keys = generateEd25519Keypair();
    await local.append(input(), keys.privateKeyPem, "evidence-key");
    const output = join(directory, "evidence.jsonl");

    expect(await evidenceSubcommand.run(
      ["export", "--format", "jsonl", "--out", output],
      { cwd: directory },
    )).toBe(0);
    const receipts = parseJsonl(await readFile(output, "utf8"));
    const bundle = createEvidenceBundle(receipts);
    expect(verifyEvidenceBundle(bundle, keys.publicKeyPem)).toEqual(
      verifyBundle(bundle, keys.publicKeyPem),
    );
    expect(verifyEvidenceBundle(bundle, keys.publicKeyPem).ok).toBe(true);
  });

  it("verifies JSON and JSONL bundle files with the canonical verifier", async () => {
    const keys = generateEd25519Keypair();
    const receipt = signReceipt(createDecisionReceipt(input()), keys.privateKeyPem, "evidence-key");
    const bundle = createEvidenceBundle([receipt]);
    const key = await publicKeyPath(keys.publicKeyPem);
    const jsonPath = join(directory, "bundle.json");
    const jsonlPath = join(directory, "bundle.jsonl");
    await writeFile(jsonPath, JSON.stringify(bundle), "utf8");
    await writeFile(jsonlPath, exportJsonl(bundle), "utf8");

    for (const [path, format] of [[jsonPath, "json"], [jsonlPath, "jsonl"]] as const) {
      expect(await evidenceSubcommand.run(
        ["verify", "--in", path!, "--format", format, "--key", key],
        { cwd: directory },
      )).toBe(0);
      expect(JSON.parse(stdoutText())).toEqual(verifyBundle(bundle, keys.publicKeyPem));
      stdout.mockClear();
    }
  });

  it.each([
    ["wrong schema", (bundle: Record<string, unknown>) => { bundle.schema = "other/1"; }, "unsupported evidence bundle"],
    ["missing signature", (bundle: Record<string, unknown>) => {
      (bundle.receipts as Array<Record<string, unknown>>)[0]!.signature = null;
    }, "missing or unsupported signature"],
    ["tampered receipt", (bundle: Record<string, unknown>) => {
      (bundle.receipts as Array<Record<string, unknown>>)[0]!.decision = "DENY";
    }, "signature verification failed"],
  ])("fails a %s bundle file", async (_label, mutate, message) => {
    const keys = generateEd25519Keypair();
    const receipt = signReceipt(createDecisionReceipt(input()), keys.privateKeyPem, "evidence-key");
    const bundle = createEvidenceBundle([receipt]);
    mutate(bundle as unknown as Record<string, unknown>);
    const path = join(directory, "bundle.json");
    const key = await publicKeyPath(keys.publicKeyPem);
    await writeFile(path, JSON.stringify(bundle), "utf8");

    expect(await evidenceSubcommand.run(["verify", "--in", path, "--key", key], { cwd: directory })).toBe(1);
    const result = JSON.parse(stdoutText()) as { ok: boolean; errors: Array<{ errors: string[] } | string> };
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result.errors)).toContain(message);
  });

  it("fails a bundle signed by the wrong key", async () => {
    const keys = generateEd25519Keypair();
    const wrongKey = generateEd25519Keypair();
    const receipt = signReceipt(createDecisionReceipt(input()), keys.privateKeyPem, "evidence-key");
    const path = join(directory, "bundle.json");
    await writeFile(path, JSON.stringify(createEvidenceBundle([receipt])), "utf8");
    const key = await publicKeyPath();
    // Replace the key file so the CLI trusts the wrong public key.
    await writeFile(key, wrongKey.publicKeyPem, "utf8");

    expect(await evidenceSubcommand.run(["verify", "--in", path, "--key", key], { cwd: directory })).toBe(1);
    const result = JSON.parse(stdoutText()) as { ok: boolean };
    expect(result.ok).toBe(false);
  });

  it("verifies a bundle accepted and returned by the Control Plane", async () => {
    const server = await startTestServer();
    try {
      const { workspaceId, cookie, csrf } = await seedControlPlane(server);
      const keys = generateControlPlaneKeypair();
      server.repo.saveWorkspaceKey({
        workspaceId,
        publicKeyPem: keys.publicKeyPem,
        privateKeyCiphertext: "test-only-placeholder",
        keyFingerprint: keys.keyFingerprintSha256,
        algorithm: "ed25519",
        createdAt: new Date().toISOString(),
      });
      const receipt = signReceipt(createDecisionReceipt(input()), keys.privateKeyPem, "evidence-key");
      const bundle = createEvidenceBundle([receipt]);
      const ingested = await api<{
        bundle: { document: Record<string, unknown> };
        verification: { ok: boolean; verified: number };
      }>(server.baseUrl, "POST", "/api/v1/evidence/bundles/ingest", {
        body: { workspaceId, bundle }, cookie, csrf,
      });
      expect(ingested.status).toBe(201);
      expect(ingested.body.verification).toEqual({ ok: true, verified: 1, errors: [] });

      const path = join(directory, "control-plane-bundle.json");
      const key = await publicKeyPath(keys.publicKeyPem);
      stdout.mockClear();
      stderr.mockClear();
      await writeFile(path, JSON.stringify(ingested.body.bundle.document), "utf8");
      expect(await evidenceSubcommand.run(
        ["verify", "--in", path, "--key", key],
        { cwd: directory },
      )).toBe(0);
      expect(JSON.parse(stdoutText())).toEqual({ ok: true, verified: 1, errors: [] });
    } finally {
      await server.close();
    }
  });

  it("rejects malformed JSON bundle files", async () => {
    const path = join(directory, "bundle.json");
    const key = await publicKeyPath();
    await writeFile(path, '{"schema":', "utf8");

    expect(await evidenceSubcommand.run(["verify", "--in", path, "--key", key], { cwd: directory })).toBe(1);
    expect(stdoutText()).toBe("");
    expect(stderrText()).toContain("EVIDENCE_ERROR: malformed evidence JSON");
  });

  it("rejects JSONL format without an input file", async () => {
    const key = await publicKeyPath();
    expect(await evidenceSubcommand.run(
      ["verify", "--format", "jsonl", "--key", key],
      { cwd: directory },
    )).toBe(2);
    expect(stderrText()).toContain("--format jsonl requires --in <bundle.jsonl>");
  });
});
