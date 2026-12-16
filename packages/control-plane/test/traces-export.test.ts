/**
 * Auditor bundle export + chargeback slices.
 *
 * Pure tests pin the filter validation, the deterministic digest, tamper
 * detection and CSV formula-injection escaping; HTTP tests boot the real app
 * and pin role enforcement (401 unauthenticated, 404 unknown workspace, 403
 * non-member), the JSON/NDJSON bundle routes and the chargeback routes.
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  canonicalizeJcs,
  encryptSecret,
  fingerprintOfPublicKey,
  generateEd25519Keypair,
  newId,
  randomToken,
  sha256Hex,
  signManifest,
  type Ed25519Keypair,
} from "../src/lib/crypto.ts";
import type { TraceRow } from "../src/types.ts";
import {
  auditExportToNdjson,
  buildAuditExportBundle,
  computePolicyDigests,
  parseAuditExportFilter,
  selectAuditExportTraces,
  verifyAuditExportBundle,
  type AuditExportBundle,
} from "../src/traces/export.ts";
import {
  chargebackToCsv,
  escapeCsvCell,
  summarizeChargebackTraces,
} from "../src/traces/chargeback.ts";
import { api, startTestServer, type TestServer } from "./support.ts";

const SCHEMA = "dirgha.lokahi-trace.v1";
const GENERATED_AT = "2026-12-06T12:00:00.000Z";

// ── pure helpers ─────────────────────────────────────────────────────────────

function fakeRow(overrides: Partial<TraceRow> = {}): TraceRow {
  const verdicts = overrides.entryCount === 2 ? ["ALLOW", "REFUSE"] : ["ALLOW"];
  const entries = verdicts.map((verdict, index) => ({
    seq: index + 1,
    ts: "2026-12-06T10:00:00.000Z",
    kind: "policy_decision",
    subject: `subject-${index + 1}`,
    verdict,
    reason: `reason-${index + 1}`,
    detail: null,
    prevHash: index === 0 ? "GENESIS" : "prev",
    hash: `hash-${index + 1}`,
  }));
  const document = {
    schemaVersion: SCHEMA,
    traceId: "trace-fake",
    entryCount: entries.length,
    chainHead: "hash-last",
    entries,
  };
  return {
    id: "trc_fake",
    workspaceId: "wsp_fake",
    source: "cli",
    traceId: "trace-fake",
    entryCount: entries.length,
    chainHead: "hash-last",
    signerFingerprint: null,
    bundleJson: JSON.stringify(document),
    publicKeyPem: "not-used-in-pure-tests",
    valid: 1,
    verificationReason: null,
    createdBy: "usr_fake",
    createdAt: "2026-12-06T10:00:00.000Z",
    ...overrides,
  };
}

function pureRows(): TraceRow[] {
  return [
    fakeRow({ id: "trc_a", traceId: "trace-a", createdAt: "2026-12-06T10:00:00.000Z", entryCount: 2 }),
    fakeRow({
      id: "trc_b",
      traceId: "trace-b",
      source: "gateway",
      createdAt: "2026-12-07T09:00:00.000Z",
      valid: 0,
      verificationReason: "chain_broken_at_index_0",
    }),
    fakeRow({ id: "trc_c", traceId: "trace-c", createdAt: "2026-12-06T08:00:00.000Z" }),
  ];
}

function buildPureBundle(overrides: { privateKeyPem?: string; publicKeyPem?: string; generatedAt?: string } = {}): AuditExportBundle {
  return buildAuditExportBundle({
    workspaceId: "wsp_fake",
    workspace: { name: "Fake workspace", slug: "fake" },
    traces: pureRows(),
    filter: parseAuditExportFilter({}),
    generatedAt: overrides.generatedAt ?? GENERATED_AT,
    policyDigests: computePolicyDigests([
      {
        id: "pol_a",
        status: "signed",
        signerFingerprint: "fp-a",
        signedManifestJson: JSON.stringify({ policy: "a" }),
      },
    ]),
    privateKeyPem: overrides.privateKeyPem,
    publicKeyPem: overrides.publicKeyPem,
  });
}

function cloneBundle(bundle: AuditExportBundle): AuditExportBundle {
  return JSON.parse(JSON.stringify(bundle)) as AuditExportBundle;
}

// ── filter parsing ───────────────────────────────────────────────────────────

test("parseAuditExportFilter defaults and normalises, and fails closed on bad input", () => {
  assert.deepEqual(parseAuditExportFilter({}), { from: null, to: null, source: null, limit: 100 });
  assert.deepEqual(
    parseAuditExportFilter({ from: "2026-12-06", to: "2026-12-07", source: "cli", limit: "250" }),
    {
      from: "2026-12-06T00:00:00.000Z",
      to: "2026-12-07T23:59:59.999Z",
      source: "cli",
      limit: 250,
    },
  );
  // A full-timestamp `to` is used exactly as given, not widened to end-of-day.
  assert.equal(
    parseAuditExportFilter({ to: "2026-12-07T09:30:00.000Z" }).to,
    "2026-12-07T09:30:00.000Z",
  );

  assert.throws(() => parseAuditExportFilter({ from: "not-a-date" }), /"from" must be a valid/);
  assert.throws(() => parseAuditExportFilter({ from: "2026-02-31" }), /"from" must be a valid/);
  assert.throws(() => parseAuditExportFilter({ to: "2026-13-01" }), /"to" must be a valid/);
  assert.throws(
    () => parseAuditExportFilter({ from: "2026-12-08", to: "2026-12-07" }),
    /"from" must not be after "to"/,
  );
  assert.throws(() => parseAuditExportFilter({ source: "bogus" }), /"source" must be one of/);
  for (const limit of ["0", "501", "abc", "1.5", "-1"]) {
    assert.throws(() => parseAuditExportFilter({ limit }), /"limit" must be an integer/, limit);
  }
});

test("selection filters by source and inclusive date range, sorts, limits and flags truncation", () => {
  const rows = pureRows();
  const cli = selectAuditExportTraces(rows, parseAuditExportFilter({ source: "cli" }));
  assert.deepEqual(cli.traces.map((trace) => trace.id), ["trc_c", "trc_a"]);
  assert.equal(cli.truncated, false);

  const day = selectAuditExportTraces(rows, parseAuditExportFilter({ from: "2026-12-07", to: "2026-12-07" }));
  assert.deepEqual(day.traces.map((trace) => trace.id), ["trc_b"]);

  const limited = selectAuditExportTraces(rows, parseAuditExportFilter({ limit: "1" }));
  assert.deepEqual(limited.traces.map((trace) => trace.id), ["trc_c"]);
  assert.equal(limited.truncated, true);
});

test("computePolicyDigests is sorted and hashes the canonical manifest", () => {
  const digests = computePolicyDigests([
    { id: "pol_b", status: "draft", manifestJson: JSON.stringify({ b: 1 }) },
    { id: "pol_a", status: "signed", signerFingerprint: "fp-a", signedManifestJson: JSON.stringify({ a: 1 }) },
  ]);
  assert.deepEqual(digests.map((digest) => digest.policyId), ["pol_a", "pol_b"]);
  assert.equal(digests[0]?.digest, sha256Hex(canonicalizeJcs({ a: 1 })));
});

// ── bundle build / verify (pure) ─────────────────────────────────────────────

test("an unsigned bundle carries an honest status and verifies on its digest", () => {
  const bundle = buildPureBundle();
  assert.equal(bundle.schema, "dirgha.audit-export.v1");
  assert.equal(bundle.signatureStatus, "unsigned-digest-only");
  assert.equal(bundle.signature, null);
  assert.equal(bundle.signerKeyFingerprint, null);
  assert.deepEqual(bundle.counts, { traces: 3, valid: 2, invalid: 1, entries: 4 });
  assert.deepEqual(bundle.traces.map((trace) => trace.id), ["trc_c", "trc_a", "trc_b"]);

  const verification = verifyAuditExportBundle(bundle);
  assert.equal(verification.valid, true);
  assert.equal(verification.digestValid, true);
  assert.equal(verification.signatureValid, false, "an unsigned bundle must never claim a signature");
  assert.equal(verification.checkedTraces, 3);
});

test("the digest is deterministic across generatedAt values", () => {
  const first = buildPureBundle();
  const second = buildPureBundle({ generatedAt: "2027-01-01T00:00:00.000Z" });
  assert.equal(second.bundleDigest, first.bundleDigest);
});

test("verification rejects a one-byte entry tamper, an altered count and an altered digest", () => {
  const bundle = buildPureBundle();

  const tamperedEntry = cloneBundle(bundle);
  const firstEntry = tamperedEntry.traces[0]?.entries[0];
  assert.ok(firstEntry);
  firstEntry.reason = `${firstEntry.reason.slice(0, -1)}X`;
  const entryVerdict = verifyAuditExportBundle(tamperedEntry);
  assert.equal(entryVerdict.valid, false);
  assert.equal(entryVerdict.digestValid, false);
  assert.equal(entryVerdict.reason, "bundle_digest_mismatch");

  const tamperedCount = cloneBundle(bundle);
  tamperedCount.counts.valid += 1;
  const countVerdict = verifyAuditExportBundle(tamperedCount);
  assert.equal(countVerdict.valid, false);
  assert.equal(countVerdict.reason, "counts_mismatch");

  const tamperedDigest = cloneBundle(bundle);
  tamperedDigest.bundleDigest = `${tamperedDigest.bundleDigest.startsWith("a") ? "b" : "a"}${tamperedDigest.bundleDigest.slice(1)}`;
  assert.equal(verifyAuditExportBundle(tamperedDigest).valid, false);

  const wrongSchema = cloneBundle(bundle);
  wrongSchema.schema = "dirgha.audit-export.v9" as AuditExportBundle["schema"];
  assert.equal(verifyAuditExportBundle(wrongSchema).valid, false);
  assert.equal(verifyAuditExportBundle({ not: "a bundle" }).valid, false);
});

test("a signed bundle verifies against its key, and a bad signature or key fails", () => {
  const keys = generateEd25519Keypair();
  const bundle = buildPureBundle({ privateKeyPem: keys.privateKeyPem, publicKeyPem: keys.publicKeyPem });
  assert.equal(bundle.signatureStatus, "signed");
  assert.equal(bundle.signatureAlgorithm, "RFC8785-Ed25519");
  assert.ok(bundle.signature?.startsWith("ed25519:"));
  assert.equal(bundle.signerKeyFingerprint, fingerprintOfPublicKey(keys.publicKeyPem));

  // The bundle records its own public key, so it verifies stand-alone…
  assert.equal(verifyAuditExportBundle(bundle).signatureValid, true);
  // …and against the key the auditor is handed out of band.
  const verification = verifyAuditExportBundle(bundle, keys.publicKeyPem);
  assert.equal(verification.valid, true);
  assert.equal(verification.signatureValid, true);

  const other = generateEd25519Keypair();
  const wrongKey = verifyAuditExportBundle(bundle, other.publicKeyPem);
  assert.equal(wrongKey.valid, false);
  assert.equal(wrongKey.signatureValid, false);

  const badSignature = cloneBundle(bundle);
  const signature = badSignature.signature as string;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const flipAt = "ed25519:".length;
  const flipped = alphabet.includes(signature.charAt(flipAt)) && signature.charAt(flipAt) !== "A" ? "A" : "B";
  badSignature.signature = `${signature.slice(0, flipAt)}${flipped}${signature.slice(flipAt + 1)}`;
  const signatureVerdict = verifyAuditExportBundle(badSignature, keys.publicKeyPem);
  assert.equal(signatureVerdict.valid, false);
  assert.equal(signatureVerdict.digestValid, true, "the content is intact; only the signature is wrong");
  assert.equal(signatureVerdict.signatureValid, false);
  assert.equal(signatureVerdict.reason, "signature_invalid");

  const tampered = cloneBundle(bundle);
  const entry = tampered.traces[0]?.entries[0];
  assert.ok(entry);
  entry.reason = "forged reason";
  assert.equal(verifyAuditExportBundle(tampered, keys.publicKeyPem).valid, false);
});

test("NDJSON carries a header line with the digest, one line per trace and a footer", () => {
  const bundle = buildPureBundle();
  const lines = auditExportToNdjson(bundle).trim().split("\n");
  assert.equal(lines.length, bundle.traces.length + 2);
  const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(parsed[0]?.type, "header");
  assert.equal(parsed[0]?.schema, "dirgha.audit-export.v1");
  assert.equal(parsed[0]?.bundleDigest, bundle.bundleDigest);
  assert.equal(parsed[1]?.type, "trace");
  assert.equal(parsed.at(-1)?.type, "footer");
  assert.equal(parsed.at(-1)?.bundleDigest, bundle.bundleDigest);
});

// ── chargeback (pure) ────────────────────────────────────────────────────────

const CHARGEBACK_TRACES = [
  {
    source: "cli",
    createdAt: "2026-12-06T10:00:00.000Z",
    valid: true,
    entries: [{ verdict: "ALLOW" }, { verdict: "REFUSE" }, { verdict: "MYSTERY" }],
  },
  {
    source: "cli",
    createdAt: "2026-12-06T11:00:00.000Z",
    valid: false,
    entries: [{ verdict: "ALLOW" }],
  },
  {
    source: "gateway",
    createdAt: "2026-12-07T09:00:00.000Z",
    valid: true,
    entries: [{ verdict: "APPROVED" }, { verdict: "INFO" }, { verdict: "ESCALATE" }],
  },
];

test("chargeback groups by source, day and validity and counts every verdict", () => {
  const summary = summarizeChargebackTraces({
    workspaceId: "wsp_fake",
    generatedAt: GENERATED_AT,
    filter: parseAuditExportFilter({}),
    traces: CHARGEBACK_TRACES,
  });
  assert.equal(summary.rows.length, 3);
  assert.deepEqual(summary.totals, {
    traces: 3,
    entries: 7,
    valid: 2,
    invalid: 1,
    decisions: { ALLOW: 2, REFUSE: 1, ESCALATE: 1, APPROVED: 1, INFO: 1, other: 1, total: 7 },
  });
  const cliValid = summary.rows.find((row) => row.source === "cli" && row.validity === "valid");
  assert.equal(cliValid?.day, "2026-12-06");
  assert.equal(cliValid?.decisions.other, 1);
});

test("CSV escaping follows RFC 4180 and neutralises formula injection", () => {
  assert.equal(escapeCsvCell("plain"), "plain");
  assert.equal(escapeCsvCell(42), "42");
  assert.equal(escapeCsvCell("=2+5+cmd|' /C calc'!A0"), "'=2+5+cmd|' /C calc'!A0");
  assert.equal(escapeCsvCell("+cmd"), "'+cmd");
  assert.equal(escapeCsvCell("-cmd"), "'-cmd");
  assert.equal(escapeCsvCell("@cmd"), "'@cmd");
  assert.equal(escapeCsvCell("  =cmd"), "'  =cmd");
  assert.equal(escapeCsvCell('a,"b"'), '"a,""b"""');

  const summary = summarizeChargebackTraces({
    workspaceId: "wsp_fake",
    generatedAt: GENERATED_AT,
    filter: parseAuditExportFilter({}),
    traces: [
      { source: "=cmd|calc", createdAt: "2026-12-06T10:00:00.000Z", valid: true, entries: [{ verdict: "ALLOW" }] },
      { source: 'with,comma "and" quote', createdAt: "2026-12-06T10:00:00.000Z", valid: true, entries: [] },
    ],
  });
  const csv = chargebackToCsv(summary);
  assert.ok(csv.startsWith("workspaceId,source,day,validity,traces,entries,"));
  assert.ok(csv.includes(",'=cmd|calc,"));
  assert.ok(csv.includes(',"with,comma ""and"" quote",'));
  assert.ok(csv.endsWith("\r\n"));

  const empty = chargebackToCsv(
    summarizeChargebackTraces({
      workspaceId: "wsp_fake",
      generatedAt: GENERATED_AT,
      filter: parseAuditExportFilter({}),
      traces: [],
    }),
  );
  assert.equal(empty.trim().split("\r\n").length, 1, "header only when nothing was consumed");
});

// ── HTTP helpers ─────────────────────────────────────────────────────────────

interface Seeded {
  userId: string;
  workspaceId: string;
  cookie: string;
  csrf: string;
}

async function seed(server: TestServer, role: "owner" | "viewer" = "owner"): Promise<Seeded> {
  const now = new Date().toISOString();
  const user = server.repo.createUser({
    id: newId("usr"),
    email: `${randomToken(6).toLowerCase()}@example.test`,
    name: "Export Tester",
    passwordHash: "not-used-in-this-slice",
    createdAt: now,
  });
  const workspace = server.repo.createWorkspace({
    id: newId("wsp"),
    name: "Export workspace",
    slug: `export-${randomToken(6).toLowerCase()}`,
    createdBy: user.id,
    createdAt: now,
  });
  server.repo.addMember({ workspaceId: workspace.id, userId: user.id, role, createdAt: now });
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
    userId: user.id,
    workspaceId: workspace.id,
    cookie: `dirgha_session=${sessionToken}; dirgha_csrf=${csrf}`,
    csrf,
  };
}

const VERDICTS = ["ALLOW", "REFUSE", "ESCALATE"] as const;

/** Build and sign a trace exactly like `dirgha demo` does. */
function buildTrace(
  workspace: string,
  keys: Ed25519Keypair,
  reasons: string[] = ["workspace edit allowed", "destructive shell refused"],
): Record<string, unknown> {
  let prev = "GENESIS";
  const entries: Array<Record<string, unknown>> = [];
  reasons.forEach((reason, index) => {
    const unsigned = {
      seq: index + 1,
      ts: new Date(Date.UTC(2026, 10, 29, 12, 0, index)).toISOString(),
      kind: "policy_decision",
      subject: `demo-scenario-${index + 1}`,
      verdict: VERDICTS[index % VERDICTS.length] as string,
      reason,
      detail: { rule: `rule-${index + 1}` } as Record<string, unknown> | null,
      prevHash: prev,
    };
    const hash = sha256Hex(canonicalizeJcs(unsigned));
    entries.push({ ...unsigned, hash });
    prev = hash;
  });
  const document: Record<string, unknown> = {
    schemaVersion: SCHEMA,
    traceId: `trace-${randomToken(6).toLowerCase()}`,
    createdAt: new Date(Date.UTC(2026, 10, 29, 12, 0, 0)).toISOString(),
    workspace,
    entryCount: entries.length,
    chainHead: prev,
    entries,
  };
  return signManifest(document, keys.privateKeyPem).signedManifest;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

async function ingest(
  server: TestServer,
  owner: Seeded,
  trace: Record<string, unknown>,
  keys: Ed25519Keypair,
  source: string,
): Promise<void> {
  const response = await api(server.baseUrl, "POST", "/api/v1/traces/ingest", {
    body: { workspaceId: owner.workspaceId, source, trace, publicKeyPem: keys.publicKeyPem },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  assert.equal(response.status, 201);
}

// ── HTTP: role enforcement ───────────────────────────────────────────────────

test("export and chargeback enforce 401 unauthenticated, 404 unknown workspace, 403 non-member", async () => {
  const server = await startTestServer();
  try {
    const owner = await seed(server);
    const outsider = await seed(server);
    for (const path of ["/api/v1/traces/export", "/api/v1/traces/chargeback"]) {
      const unauthenticated = await api(server.baseUrl, "GET", `${path}?workspaceId=${owner.workspaceId}`);
      assert.equal(unauthenticated.status, 401, path);

      const unknown = await api(server.baseUrl, "GET", `${path}?workspaceId=${newId("wsp")}`, {
        cookie: owner.cookie,
      });
      assert.equal(unknown.status, 404, path);

      const crossTenant = await api(server.baseUrl, "GET", `${path}?workspaceId=${owner.workspaceId}`, {
        cookie: outsider.cookie,
      });
      assert.equal(crossTenant.status, 403, path);
    }
  } finally {
    await server.close();
  }
});

// ── HTTP: JSON export ────────────────────────────────────────────────────────

test("JSON export is admin-readable, digest-headed, filterable and verifiable offline", async () => {
  const server = await startTestServer();
  try {
    const owner = await seed(server);
    const keys = generateEd25519Keypair();
    const good = buildTrace(owner.workspaceId, keys);
    const tampered = clone(good);
    ((tampered.entries as Array<Record<string, unknown>>)[0] as Record<string, unknown>).reason = "edited verdict";
    await ingest(server, owner, good, keys, "cli");
    await ingest(server, owner, tampered, keys, "api");

    const response = await api<AuditExportBundle>(
      server.baseUrl,
      "GET",
      `/api/v1/traces/export?workspaceId=${owner.workspaceId}`,
      { cookie: owner.cookie },
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-dirgha-bundle-digest"), response.body.bundleDigest);
    assert.equal(response.body.schema, "dirgha.audit-export.v1");
    assert.equal(response.body.signatureStatus, "unsigned-digest-only");
    assert.deepEqual(response.body.counts, { traces: 2, valid: 1, invalid: 1, entries: 4 });
    assert.equal(verifyAuditExportBundle(response.body).valid, true);

    // Export exfiltrates the whole signed ledger, so its floor is admin:
    // a viewer is refused, an admin member may export with filters.
    const viewer = await seed(server, "viewer");
    server.repo.addMember({
      workspaceId: owner.workspaceId,
      userId: viewer.userId,
      role: "viewer",
      createdAt: new Date().toISOString(),
    });
    const asViewer = await api<AuditExportBundle>(
      server.baseUrl,
      "GET",
      `/api/v1/traces/export?workspaceId=${owner.workspaceId}&source=cli`,
      { cookie: viewer.cookie },
    );
    assert.equal(asViewer.status, 403);

    const adminMember = await seed(server, "viewer");
    server.repo.addMember({
      workspaceId: owner.workspaceId,
      userId: adminMember.userId,
      role: "admin",
      createdAt: new Date().toISOString(),
    });
    const asAdmin = await api<AuditExportBundle>(
      server.baseUrl,
      "GET",
      `/api/v1/traces/export?workspaceId=${owner.workspaceId}&source=cli`,
      { cookie: adminMember.cookie },
    );
    assert.equal(asAdmin.status, 200);
    assert.deepEqual(asAdmin.body.traces.map((trace) => trace.source), ["cli"]);

    const future = await api<AuditExportBundle>(
      server.baseUrl,
      "GET",
      `/api/v1/traces/export?workspaceId=${owner.workspaceId}&from=2999-01-01`,
      { cookie: owner.cookie },
    );
    assert.equal(future.status, 200);
    assert.equal(future.body.counts.traces, 0);
    assert.equal(verifyAuditExportBundle(future.body).valid, true);
  } finally {
    await server.close();
  }
});

test("export rejects bad dates, reversed ranges, bad sources, limits and formats with 400", async () => {
  const server = await startTestServer();
  try {
    const owner = await seed(server);
    const badQueries = [
      "from=not-a-date",
      "from=2026-02-31",
      "from=2999-01-02&to=2999-01-01",
      "source=bogus",
      "limit=0",
      "limit=501",
      "limit=abc",
      "format=xml",
    ];
    for (const query of badQueries) {
      const response = await api(
        server.baseUrl,
        "GET",
        `/api/v1/traces/export?workspaceId=${owner.workspaceId}&${query}`,
        { cookie: owner.cookie },
      );
      assert.equal(response.status, 400, query);
    }
    const missingWorkspace = await api(server.baseUrl, "GET", "/api/v1/traces/export", { cookie: owner.cookie });
    assert.equal(missingWorkspace.status, 400);
  } finally {
    await server.close();
  }
});

test("NDJSON export streams header, trace and footer lines under the digest header", async () => {
  const server = await startTestServer();
  try {
    const owner = await seed(server);
    const keys = generateEd25519Keypair();
    await ingest(server, owner, buildTrace(owner.workspaceId, keys), keys, "lokahi");

    const response = await api<string>(
      server.baseUrl,
      "GET",
      `/api/v1/traces/export?workspaceId=${owner.workspaceId}&format=ndjson`,
      { cookie: owner.cookie },
    );
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /ndjson/);
    const lines = String(response.body).trim().split("\n");
    assert.equal(lines.length, 3);
    const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(parsed[0]?.type, "header");
    assert.equal(parsed[0]?.bundleDigest, response.headers.get("x-dirgha-bundle-digest"));
    assert.equal(parsed[1]?.type, "trace");
    assert.equal(parsed[2]?.type, "footer");
  } finally {
    await server.close();
  }
});

test("with a workspace signing key the HTTP bundle is signed and verifies against that key", async () => {
  const server = await startTestServer();
  try {
    const owner = await seed(server);
    const traceKeys = generateEd25519Keypair();
    await ingest(server, owner, buildTrace(owner.workspaceId, traceKeys), traceKeys, "cli");

    const exportKeys = generateEd25519Keypair();
    server.repo.saveWorkspaceKey({
      workspaceId: owner.workspaceId,
      publicKeyPem: exportKeys.publicKeyPem,
      privateKeyCiphertext: encryptSecret(exportKeys.privateKeyPem, String(server.config.masterKey)),
      keyFingerprint: exportKeys.keyFingerprintSha256,
      algorithm: "Ed25519/AES-256-GCM",
      createdAt: new Date().toISOString(),
    });

    const response = await api<AuditExportBundle>(
      server.baseUrl,
      "GET",
      `/api/v1/traces/export?workspaceId=${owner.workspaceId}`,
      { cookie: owner.cookie },
    );
    assert.equal(response.status, 200);
    assert.equal(response.body.signatureStatus, "signed");
    assert.equal(verifyAuditExportBundle(response.body, exportKeys.publicKeyPem).valid, true);

    const tampered = clone(response.body);
    const entry = tampered.traces[0]?.entries[0];
    assert.ok(entry);
    entry.reason = "forged after export";
    assert.equal(verifyAuditExportBundle(tampered, exportKeys.publicKeyPem).valid, false);
  } finally {
    await server.close();
  }
});

// ── HTTP: chargeback ─────────────────────────────────────────────────────────

test("chargeback summarises decisions as JSON and as formula-safe CSV", async () => {
  const server = await startTestServer();
  try {
    const owner = await seed(server);
    const keys = generateEd25519Keypair();
    await ingest(server, owner, buildTrace(owner.workspaceId, keys, ["one", "two", "three"]), keys, "cli");
    await ingest(server, owner, buildTrace(owner.workspaceId, keys, ["only"]), keys, "gateway");

    const json = await api<{
      rows: Array<Record<string, unknown>>;
      totals: Record<string, unknown>;
    }>(server.baseUrl, "GET", `/api/v1/traces/chargeback?workspaceId=${owner.workspaceId}`, {
      cookie: owner.cookie,
    });
    assert.equal(json.status, 200);
    assert.equal(json.body.rows.length, 2);
    assert.deepEqual(json.body.totals, {
      traces: 2,
      entries: 4,
      valid: 2,
      invalid: 0,
      decisions: { ALLOW: 2, REFUSE: 1, ESCALATE: 1, APPROVED: 0, INFO: 0, other: 0, total: 4 },
    });

    const csv = await api<string>(
      server.baseUrl,
      "GET",
      `/api/v1/traces/chargeback?workspaceId=${owner.workspaceId}&format=csv`,
      { cookie: owner.cookie },
    );
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get("content-type") ?? "", /text\/csv/);
    const text = String(csv.body);
    assert.ok(text.startsWith("workspaceId,source,day,validity,traces,entries,decisions_allow,"));
    assert.equal(text.trim().split("\r\n").length, 3);
    for (const line of text.split("\r\n")) {
      assert.ok(!line.startsWith("=") && !line.startsWith("+") && !line.startsWith("-") && !line.startsWith("@"), line);
    }

    const badFormat = await api(
      server.baseUrl,
      "GET",
      `/api/v1/traces/chargeback?workspaceId=${owner.workspaceId}&format=ndjson`,
      { cookie: owner.cookie },
    );
    assert.equal(badFormat.status, 400);
    const badDate = await api(
      server.baseUrl,
      "GET",
      `/api/v1/traces/chargeback?workspaceId=${owner.workspaceId}&from=not-a-date`,
      { cookie: owner.cookie },
    );
    assert.equal(badDate.status, 400);
  } finally {
    await server.close();
  }
});
