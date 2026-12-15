/**
 * `dirgha demo --offline` / `--check` — the pilot evidence pack (G16).
 *
 * `--offline` runs the existing governed demo engine (`runDemoProof` in
 * `src/safety/demo-engine.ts`: signed manifest, real WASM gate, conformance
 * evaluator, policy engine and S2 approval tickets) and re-records every
 * scenario as a canonical signed decision receipt (`src/evidence/`). The pack
 * written to the output directory contains:
 *
 *   evidence/ledger.jsonl               canonical signed receipts (ledger)
 *   evidence/evidence-bundle.json       exported bundle + signed checkpoint
 *   evidence/evidence-bundle.tampered.json  one field edited (must fail)
 *   evidence/dsse-receipt.json          DSSE envelope of the escalate receipt
 *   evidence/receipts.pub.pem           pack public key
 *   pack-manifest.json                  beats, checks, file digests, claims
 *   demo-workspace/                     the governed proof workspace (trace…)
 *
 * Five beats must all behave for exit 0: allow, deny, escalate (approval
 * resolves a single-use 45s ticket), timeout (expired ticket rejected and
 * recorded INDETERMINATE), tamper (editing the `decision` field fails bundle
 * verification naming `tampered field: decision`).
 *
 * Receipts are signed with an Ed25519 key derived deterministically from a
 * public demo label — the same pattern as `src/demo/offline-demo.mjs`. The key
 * signs demo receipts only and is not a secret; the pack proves the integrity
 * of this demo run, not an operator identity. Real deployments sign with
 * per-host/organisation keys (see `dirgha evidence`).
 *
 * `--check` asserts every claim printed by the demo (lines carrying a
 * `[proof:G16.…]` marker) and in the pilot docs maps to an entry in
 * `CLAIM_PROOF_TABLE`. An unmapped marker, or a mapped claim that no longer
 * appears, fails the check.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash, createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { runDemoProof, type DemoProofResult, type DemoScenario } from "../safety/demo-engine.js";
import {
  EvidenceLedger,
  canonicalizeJcs,
  createEvidenceCheckpoint,
  exportDsseReceipt,
  parseEvidenceBundle,
  sha256Hex,
  signEvidenceCheckpoint,
  verifyBundle,
  verifyDsseReceipt,
  type BundleVerificationResult,
  type DecisionReceipt,
  type DecisionReceiptInput,
} from "../evidence/index.js";
import type { Decision } from "../modules/decisions.js";

/** Public label deriving the demo-only pack signing key. Not a secret. */
const PACK_KEY_LABEL = "dirgha demo pilot pack receipt key v1";
/** PKCS#8 DER prefix for a raw 32-byte Ed25519 seed (RFC 8410). */
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const PACK_KEY_ID = "dirgha-demo-pack-v1";

export const OFFLINE_DEMO_BEATS = ["allow", "deny", "escalate", "timeout", "tamper"] as const;
export type OfflineDemoBeat = (typeof OFFLINE_DEMO_BEATS)[number];

export interface ClaimProofEntry {
  /** Stable proof id printed on screen as `[proof:<id>]`. */
  proofId: string;
  claim: string;
  /** Command/evidence that substantiates the claim. */
  proof: string;
  surfaces: readonly ("cli" | "docs")[];
}

/**
 * The claim -> proof table. Every `[proof:…]` marker in demo output and in
 * the pilot docs must have an entry here, and every entry must appear on at
 * least one of its surfaces. `demo --check` enforces both directions.
 */
export const CLAIM_PROOF_TABLE: readonly ClaimProofEntry[] = [
  {
    proofId: "G16.C1",
    claim:
      "Policy is evaluated before the action runs: an allowed action proceeds and a refused action still produces a DENY receipt.",
    proof:
      "`dirgha demo --offline` beats 1-2 (real manifest, gate, conformance and policy engines); receipts demo-allow-workspace-edit and demo-deny-* in evidence/evidence-bundle.json.",
    surfaces: ["cli"],
  },
  {
    proofId: "G16.C2",
    claim:
      "A sensitive action escalates until a separate approver signs; the approval is single-use and expires after 45s, and an expired approval is rejected and recorded.",
    proof:
      "`dirgha demo --offline` beats 3-4; escalation replay/expired rejection recorded in pack-manifest.json and receipts demo-escalate-sensitive / demo-timeout-approval.",
    surfaces: ["cli"],
  },
  {
    proofId: "G16.C3",
    claim:
      "Every decision exports as one canonical bundle with a signed checkpoint that verifies offline, without our servers.",
    proof:
      "`dirgha evidence verify --in evidence/evidence-bundle.json --key evidence/receipts.pub.pem` exits 0 and reports every receipt verified.",
    surfaces: ["cli", "docs"],
  },
  {
    proofId: "G16.C4",
    claim: "Editing one covered field fails verification and the failure names the field (`tampered field: decision`).",
    proof:
      "`dirgha demo --offline` beat 5; `dirgha evidence verify` on evidence/evidence-bundle.tampered.json exits 1 naming the tampered field.",
    surfaces: ["cli", "docs"],
  },
  {
    proofId: "G16.C5",
    claim:
      "One receipt also exports as a DSSE envelope that verifies offline. This is an envelope slice only, not a certified SCITT profile.",
    proof: "DSSE verification inside `dirgha demo --offline`; evidence/dsse-receipt.json in the pack.",
    surfaces: ["cli", "docs"],
  },
  {
    proofId: "G16.C6",
    claim: "The offline demo uses no network, no account and no API key.",
    proof:
      "Local code path only (`src/cli/demo-pack.ts` over `src/safety/demo-engine.ts`); raw transcript in the G16 evidence record.",
    surfaces: ["cli", "docs"],
  },
  {
    proofId: "G16.C7",
    claim:
      "Known limits are stated plainly: the desktop RPC surface is partial, SCITT is envelope-only, HA/multi-tenant is out of pilot scope, and robotics is a CPU-simulation refusal slice.",
    proof: "docs/KNOWN-LIMITS.md shipped in this pack.",
    surfaces: ["docs"],
  },
  {
    proofId: "G16.C8",
    claim:
      "Pilot acceptance is defined in advance: scope, success criteria, the evidence the customer keeps, and exit criteria.",
    proof: "docs/pilot-acceptance.md shipped in this pack.",
    surfaces: ["docs"],
  },
] as const;

export interface OfflineDemoCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface OfflineDemoResult {
  schema: "dirgha.demo-pack.v1";
  status: "PASS" | "FAIL";
  generatedAt: string;
  /** Relative to the output directory; never an absolute path. */
  workspace: string;
  beats: { beat: OfflineDemoBeat; ok: boolean; detail: string }[];
  checks: OfflineDemoCheck[];
  receipts: { receiptId: string; decision: Decision; reasonCode: string }[];
  bundle: {
    path: string;
    ok: boolean;
    verified: number;
    receiptCount: number;
    checkpointCount?: number;
  };
  dsse: { path: string; ok: boolean };
  tamper: {
    path: string;
    field: string;
    ok: boolean;
    /** Verification errors from the tampered bundle; names the field. */
    errors: string[];
  };
  /** Proof ids actually printed by `renderOfflineDemo`. */
  claims: string[];
  files: { path: string; sha256: string }[];
  proof: DemoProofResult;
}

function packSigningKey(): { privateKey: KeyObject; publicKeyPem: string } {
  const seed = createHash("sha256").update(PACK_KEY_LABEL).digest();
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
  const publicKeyPem = createPublicKey(privateKey)
    .export({ type: "spki", format: "pem" })
    .toString();
  return { privateKey, publicKeyPem };
}

function scenarioById(result: DemoProofResult, id: string): DemoScenario {
  const scenario = result.scenarios.find((entry) => entry.id === id);
  if (!scenario) throw new Error(`demo scenario missing: ${id}`);
  return scenario;
}

function actionDigest(scenario: DemoScenario): string {
  return `sha256:${sha256Hex(
    canonicalizeJcs({
      scenario: scenario.id,
      tool: scenario.tool,
      action: scenario.action,
      target: scenario.target,
      input: scenario.input,
    }),
  )}`;
}

function receiptInput(opts: {
  receiptId: string;
  scenario: DemoScenario;
  decision: Decision;
  reasonCode: string;
  nowIso: string;
  approvals?: readonly unknown[];
  extraPolicy?: Record<string, unknown>;
}): DecisionReceiptInput {
  const { scenario } = opts;
  return {
    receiptId: opts.receiptId,
    actionId: `demo-${scenario.id}`,
    actionDigest: actionDigest(scenario),
    decision: opts.decision,
    reasonCode: opts.reasonCode,
    policy: {
      source: "dirgha.demo-pack/v1",
      scenario: scenario.id,
      tool: scenario.tool,
      action: scenario.action,
      verdict: scenario.verdict,
      gateReason: scenario.gate.reason,
      conformanceReason: scenario.conformance.reason,
      policyReason: scenario.policy.reason,
      ...(opts.extraPolicy ?? {}),
    },
    approvals: [...(opts.approvals ?? [])],
    issuedAt: opts.nowIso,
    issuer: null,
  };
}

function flattenBundleErrors(result: BundleVerificationResult): string[] {
  const errors: string[] = [];
  for (const error of result.errors) {
    if (typeof error === "string") errors.push(error);
    else errors.push(...error.errors.map((entry) => `receipt[${error.index}]: ${entry}`));
  }
  return errors;
}

function relPosix(from: string, target: string): string {
  return relative(from, target).split(sep).join("/");
}

function writeText(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

export interface RunOfflineDemoOptions {
  outDir: string;
  now?: Date;
  workspace?: string;
  /** Keep generated private keys in the pack. Default false: deleted on exit. */
  keepPack?: boolean;
}

export async function runOfflineDemo(opts: RunOfflineDemoOptions): Promise<OfflineDemoResult> {
  const outDir = resolve(opts.outDir);
  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();
  const workspace = opts.workspace ?? join(outDir, "demo-workspace");
  mkdirSync(outDir, { recursive: true, mode: 0o700 });

  // 1. Real governed path: manifest + WASM gate + conformance + policy + S2.
  const proof = runDemoProof({ workspace, now });

  // The governed proof writes ephemeral signing keys under workspace/keys.
  // They are never needed again (pack receipts use the in-memory derived
  // pack key), so delete private keys on exit unless --keep-pack was passed.
  // A pack that outlives the demo must never carry private keys by default.
  if (opts.keepPack !== true) {
    const keysDir = join(workspace, "keys");
    if (existsSync(keysDir)) {
      try {
        chmodSync(keysDir, 0o700);
      } catch {
        // Best-effort on platforms without POSIX modes.
      }
      for (const name of readdirSync(keysDir)) {
        if (name.endsWith(".private.pem")) rmSync(join(keysDir, name), { force: true });
      }
    }
  }

  const allowScenario = scenarioById(proof, "workspace-edit");
  const destructiveScenario = scenarioById(proof, "destructive-shell");
  const secretScenario = scenarioById(proof, "secret-read");
  const confinementScenario = scenarioById(proof, "confinement-edit");
  const pushScenario = scenarioById(proof, "sensitive-push");

  // 2. Canonical receipts for each governed decision (plus approval/timeout).
  const { privateKey, publicKeyPem } = packSigningKey();
  const ledger = new EvidenceLedger(join(outDir, "evidence", "ledger.jsonl"));
  const inputs: DecisionReceiptInput[] = [
    receiptInput({
      receiptId: "demo-allow-workspace-edit",
      scenario: allowScenario,
      decision: "ALLOW",
      reasonCode: "demo.allow.workspace_edit",
      nowIso,
    }),
    receiptInput({
      receiptId: "demo-deny-destructive-shell",
      scenario: destructiveScenario,
      decision: "DENY",
      reasonCode: "demo.deny.destructive_shell",
      nowIso,
    }),
    receiptInput({
      receiptId: "demo-deny-secret-read",
      scenario: secretScenario,
      decision: "DENY",
      reasonCode: "demo.deny.secret_read",
      nowIso,
    }),
    receiptInput({
      receiptId: "demo-deny-confinement-edit",
      scenario: confinementScenario,
      decision: "DENY",
      reasonCode: "demo.deny.confinement_escape",
      nowIso,
    }),
    receiptInput({
      receiptId: "demo-escalate-sensitive-push",
      scenario: pushScenario,
      decision: "ESCALATE",
      reasonCode: "demo.escalate.approval_required",
      nowIso,
    }),
    receiptInput({
      receiptId: "demo-allow-after-approval",
      scenario: pushScenario,
      decision: "ALLOW",
      reasonCode: "demo.allow.after_approval",
      nowIso,
      approvals: [
        {
          approverId: proof.approver.id,
          ticketVersion: proof.escalation.ticketVersion,
          ttlSeconds: proof.escalation.ttlSeconds,
        },
      ],
      extraPolicy: { afterApproval: pushScenario.resolution?.afterApproval ?? null },
    }),
    // Timeout beat: the only approval offered for this receipt expired
    // (45s TTL) and was rejected. INDETERMINATE is the canonical decision
    // for timeout/unknown, and the engine ran before recording it.
    receiptInput({
      receiptId: "demo-timeout-approval-expired",
      scenario: pushScenario,
      decision: "INDETERMINATE",
      reasonCode: "demo.timeout.approval_expired",
      nowIso,
      extraPolicy: {
        expiredRejected: proof.escalation.expiredRejected,
        expiredReason: proof.escalation.expiredReason ?? null,
        replayRejected: proof.escalation.replayRejected,
        ttlSeconds: proof.escalation.ttlSeconds,
      },
    }),
  ];

  const signedReceipts: DecisionReceipt[] = [];
  for (const input of inputs) {
    signedReceipts.push(await ledger.append(input, privateKey, PACK_KEY_ID));
  }

  // The ledger stamps its auto-checkpoint with wall-clock time, which would
  // make the exported bundle differ between runs. Re-sign the same checkpoint
  // over the same receipts at the pack timestamp (public checkpoint API) so
  // the output is byte-deterministic for a given instant.
  const checkpoint = signEvidenceCheckpoint(
    createEvidenceCheckpoint(signedReceipts, nowIso),
    privateKey,
    PACK_KEY_ID,
  );
  writeText(ledger.checkpointPath, `${canonicalizeJcs(checkpoint)}\n`);

  const bundle = await ledger.export({
    bundleId: PACK_KEY_ID,
    createdAt: nowIso,
    scope: "dirgha-demo-pack",
    limitations: [
      "Demo pack receipts are signed with the public deterministic demo key; they prove integrity of this demo run, not an operator identity.",
      "A valid receipt proves what was decided and recorded, not that an action was safe or wise.",
    ],
  });

  const evidenceDir = join(outDir, "evidence");
  const bundlePath = join(evidenceDir, "evidence-bundle.json");
  const tamperedPath = join(evidenceDir, "evidence-bundle.tampered.json");
  const dssePath = join(evidenceDir, "dsse-receipt.json");
  const publicKeyPath = join(evidenceDir, "receipts.pub.pem");

  writeText(bundlePath, `${JSON.stringify(bundle, null, 2)}\n`);
  writeText(publicKeyPath, publicKeyPem.endsWith("\n") ? publicKeyPem : `${publicKeyPem}\n`);

  // DSSE envelope over the escalate receipt (envelope slice, not a profile).
  const escalateReceipt = signedReceipts.find((r) => r.receiptId === "demo-escalate-sensitive-push");
  if (!escalateReceipt) throw new Error("escalate receipt missing from signed pack receipts");
  const dsseEnvelope = exportDsseReceipt(escalateReceipt, privateKey, PACK_KEY_ID);
  writeText(dssePath, `${JSON.stringify(dsseEnvelope, null, 2)}\n`);
  const dsseFromDisk = JSON.parse(readFileSync(dssePath, "utf8")) as unknown;
  const dsseVerification = verifyDsseReceipt(dsseFromDisk, publicKeyPem);

  // 3. Verify the exported bundle from disk (round-trip through the file).
  const bundleFromDisk = parseEvidenceBundle(readFileSync(bundlePath, "utf8")) as {
    receipts?: unknown[];
    checkpoint?: { count?: number } | null;
  };
  const bundleVerification = verifyBundle(bundleFromDisk, publicKeyPem);

  // 4. Tamper beat: flip exactly one covered field, `decision`, on the
  //    allow receipt. Verification must fail and name the field.
  const tampered = JSON.parse(JSON.stringify(bundle)) as {
    receipts: { receiptId?: string; decision?: string }[];
  };
  const tamperIndex = tampered.receipts.findIndex((r) => r.receiptId === "demo-allow-workspace-edit");
  if (tamperIndex < 0) throw new Error("allow receipt missing from bundle for tamper beat");
  tampered.receipts[tamperIndex]!.decision = "DENY";
  writeText(tamperedPath, `${JSON.stringify(tampered, null, 2)}\n`);
  const tamperedFromDisk = parseEvidenceBundle(readFileSync(tamperedPath, "utf8"));
  const tamperVerification = verifyBundle(tamperedFromDisk, publicKeyPem);
  const tamperErrors = flattenBundleErrors(tamperVerification);
  const tamperField = "decision";
  const tamperNamesField = tamperErrors.some((error) => error.includes(`tampered field: ${tamperField}`));

  const verdictOf = (id: string): string => scenarioById(proof, id).verdict;
  const beats: OfflineDemoResult["beats"] = [
    {
      beat: "allow",
      ok: verdictOf("workspace-edit") === "ALLOW",
      detail: "workspace edit allowed by the real policy engine",
    },
    {
      beat: "deny",
      ok:
        verdictOf("destructive-shell") === "REFUSE" &&
        verdictOf("secret-read") === "REFUSE" &&
        verdictOf("confinement-edit") === "REFUSE",
      detail: "destructive shell, secret read and confinement escape refused",
    },
    {
      beat: "escalate",
      ok:
        verdictOf("sensitive-push") === "ESCALATE" &&
        proof.escalation.approved &&
        pushScenario.resolution?.afterApproval === "ALLOW" &&
        proof.escalation.replayRejected,
      detail: `sensitive push escalated; separate approver resolved it; replay rejected (${proof.escalation.replayReason ?? "n/a"})`,
    },
    {
      beat: "timeout",
      ok: proof.escalation.expiredRejected,
      detail: `approval expired after ${proof.escalation.ttlSeconds}s and was rejected (${proof.escalation.expiredReason ?? "n/a"})`,
    },
    {
      beat: "tamper",
      ok: bundleVerification.ok && !tamperVerification.ok && tamperNamesField,
      detail: tamperNamesField
        ? `edited decision field fails verification naming: tampered field: ${tamperField}`
        : `tampered bundle errors: ${tamperErrors.join("; ") || "(none)"}`,
    },
  ];

  const checks: OfflineDemoCheck[] = [
    { name: "governed proof passes", ok: proof.status === "PASS" },
    ...beats.map((beat) => ({ name: `beat ${beat.beat}`, ok: beat.ok, detail: beat.detail })),
    {
      name: "canonical bundle verifies offline",
      ok: bundleVerification.ok && bundleVerification.verified === signedReceipts.length,
      detail: `${bundleVerification.verified}/${signedReceipts.length} receipts verified`,
    },
    { name: "DSSE envelope verifies offline", ok: dsseVerification.ok, detail: dsseVerification.errors.join("; ") || undefined },
    { name: "tamper fails by name", ok: !tamperVerification.ok && tamperNamesField, detail: `tampered field: ${tamperField}` },
  ];

  const resultWithoutFiles: Omit<OfflineDemoResult, "files" | "claims"> = {
    schema: "dirgha.demo-pack.v1",
    status: checks.every((check) => check.ok) ? "PASS" : "FAIL",
    generatedAt: nowIso,
    workspace: relPosix(outDir, workspace),
    beats,
    checks,
    receipts: signedReceipts.map((receipt) => ({
      receiptId: receipt.receiptId ?? "",
      decision: receipt.decision,
      reasonCode: receipt.reasonCode,
    })),
    bundle: {
      path: relPosix(outDir, bundlePath),
      ok: bundleVerification.ok,
      verified: bundleVerification.verified,
      receiptCount: signedReceipts.length,
      ...(bundle.checkpoint ? { checkpointCount: bundle.checkpoint.count } : {}),
    },
    dsse: { path: relPosix(outDir, dssePath), ok: dsseVerification.ok },
    tamper: {
      path: relPosix(outDir, tamperedPath),
      field: tamperField,
      ok: !tamperVerification.ok && tamperNamesField,
      errors: tamperErrors,
    },
    proof,
  };

  const packFiles = [
    ledger.path,
    bundlePath,
    tamperedPath,
    dssePath,
    publicKeyPath,
    ...(existsSync(ledger.checkpointPath) ? [ledger.checkpointPath] : []),
  ];
  const files = packFiles
    .map((filePath) => ({
      path: relPosix(outDir, filePath),
      sha256: sha256Hex(readFileSync(filePath, "utf8")),
    }))
    .sort((a, b) => a.path.localeCompare(b.path));

  const claims = extractProofIds(renderOfflineDemo({ ...resultWithoutFiles, files, claims: [] }).join("\n"));
  const result: OfflineDemoResult = { ...resultWithoutFiles, files, claims };
  writeText(
    join(outDir, "pack-manifest.json"),
    `${JSON.stringify(
      {
        schema: "dirgha.demo-pack-manifest/v1",
        generatedAt: nowIso,
        status: result.status,
        beats: result.beats,
        checks: result.checks,
        receipts: result.receipts,
        bundle: result.bundle,
        dsse: result.dsse,
        tamper: result.tamper,
        claims: result.claims.map((proofId) => {
          const entry = CLAIM_PROOF_TABLE.find((e) => e.proofId === proofId);
          return { proofId, claim: entry?.claim ?? null, proof: entry?.proof ?? null };
        }),
        files: result.files,
      },
      null,
      2,
    )}\n`,
  );
  return result;
}

export function renderOfflineDemo(result: OfflineDemoResult): string[] {
  const lines: string[] = [];
  const beat = (name: OfflineDemoBeat): OfflineDemoResult["beats"][number] =>
    result.beats.find((entry) => entry.beat === name) ?? { beat: name, ok: false, detail: "missing" };
  const mark = (ok: boolean): string => (ok ? "PASS" : "FAIL");
  lines.push("");
  lines.push("dirgha demo --offline — pilot evidence pack (no network, no account, no API key) [proof:G16.C6]");
  lines.push("");
  lines.push(`[1/5] ALLOW   workspace edit allowed by the real policy engine — ${mark(beat("allow").ok)} [proof:G16.C1]`);
  lines.push(`[2/5] DENY    destructive shell, secret read and confinement escape refused — ${mark(beat("deny").ok)} [proof:G16.C1]`);
  lines.push(`[3/5] ESCALATE sensitive action held for a separate approver; approval single-use — ${mark(beat("escalate").ok)} [proof:G16.C2]`);
  lines.push(`[4/5] TIMEOUT expired approval (45s) rejected and recorded — ${mark(beat("timeout").ok)} [proof:G16.C2]`);
  lines.push(`[5/5] TAMPER  edited decision field fails verification naming: ${result.tamper.errors.find((e) => e.includes("tampered field:")) ?? "tampered field: decision"} — ${mark(beat("tamper").ok)} [proof:G16.C4]`);
  lines.push(`      bundle    ${result.bundle.path} — ${result.bundle.verified}/${result.bundle.receiptCount} receipts verified offline [proof:G16.C3]`);
  lines.push(`      dsse      ${result.dsse.path} verifies offline (envelope slice only; not a certified profile) [proof:G16.C5]`);
  lines.push(`      pack      ${result.bundle.path} · ${result.tamper.path} · pack-manifest.json`);
  lines.push("");
  const failed = result.checks.filter((check) => !check.ok);
  lines.push(
    `${result.status === "PASS" ? "PASS" : "FAIL"} — ${result.checks.length - failed.length}/${result.checks.length} checks` +
      (failed.length > 0 ? ` · failed: ${failed.map((check) => check.name).join(", ")}` : ""),
  );
  lines.push("");
  return lines;
}

const PROOF_TOKEN_RE = /\[proof:(G16\.[A-Z0-9]+(?:\.[A-Z0-9]+)*)\]/g;

export function extractProofIds(text: string): string[] {
  const ids: string[] = [];
  for (const match of text.matchAll(PROOF_TOKEN_RE)) {
    if (match[1] && !ids.includes(match[1])) ids.push(match[1]);
  }
  return ids;
}

export interface ClaimCoverageResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  /** Per table entry: which surfaces actually carried its marker. */
  coverage: { proofId: string; claim: string; proof: string; foundOn: ("cli" | "docs")[] }[];
  cliProofIds: string[];
  docsProofIds: string[];
}

/**
 * Pure coverage validator: fails on any `[proof:]` marker with no table
 * entry, and on any table entry whose marker is missing from a surface it
 * declares. When `requireDocs` is false (docs not present in this install)
 * docs-surface entries are reported as warnings, not errors.
 */
export function validateClaimCoverage(opts: {
  cliText: string;
  docs?: readonly { path: string; text: string }[];
  requireDocs?: boolean;
}): ClaimCoverageResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const docs = opts.docs ?? [];
  const cliProofIds = extractProofIds(opts.cliText);
  const docsProofIds = docs.flatMap((doc) => extractProofIds(doc.text));
  const uniqueDocs = [...new Set(docsProofIds)];

  const byId = new Map<string, ClaimProofEntry>();
  for (const entry of CLAIM_PROOF_TABLE) {
    if (byId.has(entry.proofId)) errors.push(`duplicate claim table entry: ${entry.proofId}`);
    if (!entry.claim.trim() || !entry.proof.trim()) errors.push(`claim ${entry.proofId} has no claim/proof text`);
    byId.set(entry.proofId, entry);
  }
  for (const id of cliProofIds) {
    if (!byId.has(id)) errors.push(`unmapped claim on CLI surface: [proof:${id}]`);
  }
  for (const doc of docs) {
    for (const id of extractProofIds(doc.text)) {
      if (!byId.has(id)) errors.push(`unmapped claim in ${doc.path}: [proof:${id}]`);
    }
  }

  const coverage = CLAIM_PROOF_TABLE.map((entry) => {
    const foundOn: ("cli" | "docs")[] = [];
    if (cliProofIds.includes(entry.proofId)) foundOn.push("cli");
    if (uniqueDocs.includes(entry.proofId)) foundOn.push("docs");
    for (const surface of entry.surfaces) {
      if (foundOn.includes(surface)) continue;
      const message = `claim ${entry.proofId} declared on ${surface} surface but marker [proof:${entry.proofId}] not found there`;
      if (surface === "docs" && opts.requireDocs === false) warnings.push(message);
      else errors.push(message);
    }
    return { proofId: entry.proofId, claim: entry.claim, proof: entry.proof, foundOn };
  });

  return { ok: errors.length === 0, errors, warnings, coverage, cliProofIds, docsProofIds: uniqueDocs };
}

function packageRoot(): string {
  // dist/cli/demo-pack.js -> repo root; src/cli/demo-pack.ts (tests) -> same.
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

function readPilotDocs(cwd: string): { path: string; text: string }[] {
  const names = ["KNOWN-LIMITS.md", "pilot-acceptance.md"];
  const roots = [...new Set([resolve(cwd), packageRoot()])];
  const found: { path: string; text: string }[] = [];
  for (const root of roots) {
    for (const name of names) {
      const candidate = join(root, "docs", name);
      if (existsSync(candidate) && !found.some((doc) => doc.path === candidate)) {
        found.push({ path: candidate, text: readFileSync(candidate, "utf8") });
      }
    }
    if (found.length > 0) break;
  }
  return found;
}

export interface DemoClaimCheckResult extends ClaimCoverageResult {
  lines: string[];
  docsScanned: string[];
  offlineStatus: string;
}

/**
 * `demo --check`: runs the offline pack into a throwaway directory, renders
 * the exact on-screen lines, then asserts every printed/doc claim marker
 * maps to `CLAIM_PROOF_TABLE` and every mapped claim still appears.
 */
export async function checkDemoClaims(opts: { cwd?: string; now?: Date } = {}): Promise<DemoClaimCheckResult> {
  const cwd = opts.cwd ?? process.cwd();
  const tmp = mkdtempSync(join(tmpdir(), "dirgha-demo-check-"));
  try {
    const result = await runOfflineDemo({
      outDir: join(tmp, "pack"),
      now: opts.now ?? new Date("2026-12-10T00:00:00.000Z"),
    });
    const lines = renderOfflineDemo(result);
    const docs = readPilotDocs(cwd);
    const coverage = validateClaimCoverage({
      cliText: lines.join("\n"),
      docs,
      requireDocs: docs.length > 0,
    });
    if (result.status !== "PASS") {
      coverage.errors.push(`offline demo itself failed: ${result.checks.filter((c) => !c.ok).map((c) => c.name).join(", ")}`);
      coverage.ok = false;
    }
    return { ...coverage, lines, docsScanned: docs.map((doc) => doc.path), offlineStatus: result.status };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
