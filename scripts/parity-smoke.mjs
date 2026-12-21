#!/usr/bin/env node
// Licensed under the Apache License, Version 2.0.

/**
 * Cross-surface approval/receipt parity smoke (S8 lane 1).
 *
 * Runs one deterministic governed flow against the built modules and CLI:
 *
 *   policy decision (developer runtime engine + pinned Lokahi WASM gate probe)
 *     -> approval request / decision across the cli, desktop and web adapters
 *        bound to one hash-chained local approval queue (pending, approved,
 *        denied/deny-wins, expired, cancelled, step-up required/verified,
 *        idempotent replay)
 *     -> canonical `dirgha.receipt/v1` receipt emitted for the approved action
 *     -> offline receipt verification in-process and through
 *        `dirgha receipt verify --in <receipt> --key <pub.pem>`.
 *
 * The desktop surface is covered at the adapter level plus a static read of
 * the governance fixture expectations in `desktop/src/features/governance/`.
 * No real desktop window, web console, HTTP control-plane server or live model
 * is exercised. See docs/experience/PARITY-PROOF.md.
 *
 * Prerequisite: `npm run build` (emits dist/). If dist/ or the CLI build is
 * missing the script prints an honest machine-readable SKIP and exits 0, like
 * scripts/bench-safety.mjs.
 *
 * Zero third-party dependencies; Node stdlib only.
 *
 * Usage:
 *   node scripts/parity-smoke.mjs [--json] [--keep] [--out <file>]
 */

import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");
const SCHEMA = "dirgha.parity-smoke/v1";
const CLI_BIN = join(REPO_ROOT, "bin", "dirgha.mjs");

const REQUIRED_DIST = [
  "dist/safety/lokahi-runtime.js",
  "dist/safety/modules-config.js",
  "dist/safety/policy.js",
  "dist/approvals/store.js",
  "dist/approvals/adapters.js",
  "dist/receipts/index.js",
  "dist/cli/main.js",
];

const USAGE = `Usage:
  node scripts/parity-smoke.mjs [options]

Options:
  --json        Print the JSON report (default; accepted for symmetry with other scripts).
  --keep        Keep the temporary HOME/project/receipt directory for inspection.
  --out <file>  Also write the JSON report to <file>.
  -h, --help    Show this help.

Prerequisite: npm run build (emits dist/). If dist/ or the CLI build is
missing the script prints a machine-readable SKIP report and exits 0.

Exit codes: 0 pass or honest skip, 1 failed parity check/runtime error, 2 usage error.`;

class UsageError extends Error {}

function parseArgs(argv) {
  const opts = { json: true, keep: false, out: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--keep") {
      opts.keep = true;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--out") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) throw new UsageError("--out requires a file path");
      opts.out = value;
      i += 1;
    } else if (arg.startsWith("--out=")) {
      const value = arg.slice("--out=".length);
      if (!value) throw new UsageError("--out requires a file path");
      opts.out = value;
    } else {
      throw new UsageError(`unknown argument: ${arg}`);
    }
  }
  return opts;
}

function rel(path) {
  return path.slice(REPO_ROOT.length + 1).replace(/\\/g, "/");
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function countLines(path) {
  if (!existsSync(path)) return 0;
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0).length;
}

function requireExport(mod, name, moduleLabel) {
  const value = mod[name];
  if (value === undefined) {
    throw new Error(`${moduleLabel} is stale or incomplete: expected export ${name} is missing`);
  }
  return value;
}

function emitSkip(opts, reason, missing) {
  const message = `[parity-smoke] SKIP: build not found (missing ${missing.join(", ")}). Run \`npm run build\` first, then re-run \`node scripts/parity-smoke.mjs --json\`.`;
  const report = {
    schema: SCHEMA,
    status: "SKIP",
    skipped: true,
    reason,
    message,
    prerequisite: "npm run build",
    missing,
    date: new Date().toISOString(),
    node_version: process.version,
  };
  console.log(JSON.stringify(report, null, 2));
  if (opts.out) {
    const outPath = resolve(process.cwd(), opts.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
}

function checkDesktopFixture(repoRoot) {
  const verdictPath = join(repoRoot, "desktop", "src", "features", "governance", "verdict.ts");
  const testPath = join(repoRoot, "desktop", "src", "features", "governance", "verdict.test.ts");
  const verdictText = existsSync(verdictPath) ? readFileSync(verdictPath, "utf8") : "";
  const testText = existsSync(testPath) ? readFileSync(testPath, "utf8") : "";
  const checks = [];
  const add = (id, text, needle) => {
    const ok =
      typeof text === "string" &&
      (needle instanceof RegExp ? needle.test(text) : text.includes(needle));
    checks.push({ id, ok });
  };

  add("verdict-tone-allow", testText, 'expect(verdictTone("ALLOW")).toBe("allow")');
  add("verdict-tone-clamped", testText, 'expect(verdictTone("CLAMPED")).toBe("clamped")');
  add("verdict-tone-forbidden", testText, 'expect(verdictTone("FORBIDDEN")).toBe("forbidden")');
  add("verdict-tone-unmeasurable", testText, 'expect(verdictTone("UNMEASURABLE")).toBe("unmeasurable")');
  // Match any `expect(<expr>.receipt.state).toBe("<state>")` assertion so the
  // check verifies the state the fixture asserts, not a local variable name.
  add("receipt-state-signed", testText, /expect\([^\n)]*\.receipt\.state\)\.toBe\("signed"\)/);
  add("receipt-state-verified", testText, /expect\([^\n)]*\.receipt\.state\)\.toBe\("verified"\)/);
  add("receipt-state-missing", testText, /expect\([^\n)]*\.receipt\.state\)\.toBe\("missing"\)/);
  add("receipt-state-recorded", testText, /expect\([^\n)]*\.receipt\.state\)\.toBe\("recorded"\)/);
  add("approval-state-required", verdictText, 'case "required":');
  add("approval-state-pending", verdictText, 'case "pending":');
  add("approval-state-approved", verdictText, 'case "approved":');
  add("approval-state-refused", verdictText, 'case "refused":');
  add("approval-state-not-requested", verdictText, 'case "not_requested":');
  add(
    "receipt-state-union",
    verdictText,
    'export type ReceiptState = "recorded" | "signed" | "verified" | "missing"',
  );

  return {
    covered: checks.every((check) => check.ok),
    kind: "static-fixture-expectation",
    execution: "not executed: desktop renderer and vitest were not run by this Node-stdlib script",
    sources: [
      "desktop/src/features/governance/verdict.ts",
      "desktop/src/features/governance/verdict.test.ts",
    ],
    expected: {
      verdictTones: {
        ALLOW: "allow",
        CLAMPED: "clamped",
        FORBIDDEN: "forbidden",
        UNMEASURABLE: "unmeasurable",
      },
      approvalStates: ["required", "pending", "approved", "refused", "not_requested"],
      receiptStates: ["recorded", "signed", "verified", "missing"],
      verifiedReceiptRule:
        "verified requires a signature and a recorded verification result; a signature alone is signed",
    },
    fixtureChecks: checks,
    ok: checks.every((check) => check.ok),
  };
}

async function runParitySmoke(options = {}) {
  const started = Date.now();
  const baseDir = mkdtempSync(join(tmpdir(), "dirgha-parity-smoke-"));
  const home = join(baseDir, "home");
  const projectDir = join(baseDir, "project");
  const approvalsDir = join(home, ".dirgha", "approvals");
  const auditDir = join(home, ".dirgha", "audit");
  for (const dir of [home, projectDir, approvalsDir, auditDir]) mkdirSync(dir, { recursive: true });

  const envSnapshot = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    DIRGHA_AUDIT_DIR: process.env.DIRGHA_AUDIT_DIR,
    NO_COLOR: process.env.NO_COLOR,
    DIRGHA_NO_UPDATE_CHECK: process.env.DIRGHA_NO_UPDATE_CHECK,
  };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.DIRGHA_AUDIT_DIR = auditDir;
  process.env.NO_COLOR = "1";
  process.env.DIRGHA_NO_UPDATE_CHECK = "1";

  try {
    const [runtimeMod, modulesConfigMod, policyMod, storeMod, adaptersMod, receiptsMod] =
      await Promise.all([
        import(pathToFileURL(join(REPO_ROOT, "dist", "safety", "lokahi-runtime.js")).href),
        import(pathToFileURL(join(REPO_ROOT, "dist", "safety", "modules-config.js")).href),
        import(pathToFileURL(join(REPO_ROOT, "dist", "safety", "policy.js")).href),
        import(pathToFileURL(join(REPO_ROOT, "dist", "approvals", "store.js")).href),
        import(pathToFileURL(join(REPO_ROOT, "dist", "approvals", "adapters.js")).href),
        import(pathToFileURL(join(REPO_ROOT, "dist", "receipts", "index.js")).href),
      ]);

    const createRuntimePermissionEngine = requireExport(
      runtimeMod,
      "createRuntimePermissionEngine",
      "dist/safety/lokahi-runtime.js",
    );
    const PROFILE_PRESETS = requireExport(
      modulesConfigMod,
      "PROFILE_PRESETS",
      "dist/safety/modules-config.js",
    );
    const evaluateLokahiGateSync = requireExport(
      policyMod,
      "evaluateLokahiGateSync",
      "dist/safety/policy.js",
    );
    const createLocalApprovalStore = requireExport(
      storeMod,
      "createLocalApprovalStore",
      "dist/approvals/store.js",
    );
    const APPROVAL_SURFACES = requireExport(
      adaptersMod,
      "APPROVAL_SURFACES",
      "dist/approvals/adapters.js",
    );
    const createLocalApprovalAdapter = requireExport(
      adaptersMod,
      "createLocalApprovalAdapter",
      "dist/approvals/adapters.js",
    );
    const createSurfaceAdapters = requireExport(
      adaptersMod,
      "createSurfaceAdapters",
      "dist/approvals/adapters.js",
    );
    const signReceipt = requireExport(receiptsMod, "signReceipt", "dist/receipts/index.js");
    const verifyReceipt = requireExport(receiptsMod, "verifyReceipt", "dist/receipts/index.js");
    const deriveKeyId = requireExport(receiptsMod, "deriveKeyId", "dist/receipts/index.js");
    const RECEIPT_SCHEMA = requireExport(receiptsMod, "RECEIPT_SCHEMA", "dist/receipts/index.js");

    // ---- 1. Policy decision -------------------------------------------------
    const runtimePolicy = createRuntimePermissionEngine({
      cwd: projectDir,
      modules: PROFILE_PRESETS.developer,
    });
    const writePolicy = runtimePolicy.check({
      tool: "fs_write",
      action: "write",
      target: "src/slug.mjs",
    });
    const shellPolicy = runtimePolicy.check({
      tool: "shell",
      action: "exec",
      target: "node --test",
    });
    const gateAllow = evaluateLokahiGateSync("git status", false);
    const gateDeny = evaluateLokahiGateSync("sudo rm -rf /", true);

    const policyOk =
      writePolicy.allowed === true &&
      writePolicy.requiresApproval === true &&
      shellPolicy.allowed === true &&
      shellPolicy.requiresApproval === true &&
      gateAllow.allowed === true &&
      gateDeny.allowed === false;

    const policy = {
      ok: policyOk,
      engine: "createRuntimePermissionEngine (PROFILE_PRESETS.developer, lokahi off)",
      decisions: [
        {
          tool: "fs_write",
          action: "write",
          target: "src/slug.mjs",
          allowed: writePolicy.allowed,
          requiresApproval: writePolicy.requiresApproval,
          reason: writePolicy.reason,
        },
        {
          tool: "shell",
          action: "exec",
          target: "node --test",
          allowed: shellPolicy.allowed,
          requiresApproval: shellPolicy.requiresApproval,
          reason: shellPolicy.reason,
        },
      ],
      wasmGate: {
        allowProbe: {
          payload: "git status",
          isS2Critical: false,
          allowed: gateAllow.allowed,
          reason: gateAllow.reason,
        },
        denyProbe: {
          payload: "sudo rm -rf /",
          isS2Critical: true,
          allowed: gateDeny.allowed,
          reason: gateDeny.reason,
        },
      },
    };

    // ---- 2. Approval decisions across surfaces -----------------------------
    const baseMs = Date.parse("2026-12-21T00:00:00.000Z");
    const clockAt = (offsetSeconds = 0) => new Date(baseMs + offsetSeconds * 1000);
    let now = clockAt(0);
    const workspaceId = "wsp_parity_smoke";
    const requester = {
      id: "agent:parity-smoke",
      kind: "agent",
      label: "Parity smoke agent",
    };

    const store = createLocalApprovalStore({
      dir: approvalsDir,
      now: () => now,
    });
    const adapters = createSurfaceAdapters(createLocalApprovalAdapter(store, "cli"));
    const queuePath = join(approvalsDir, "queue.jsonl");

    // approved (request cli -> read desktop -> approve desktop -> read web)
    const approvedRequest = await adapters.cli.request({
      id: "apr_parity_fs_write",
      workspaceId,
      kind: "tool_action",
      requester,
      action: {
        tool: "fs_write",
        action: "write",
        target: "src/slug.mjs",
        input: { path: "src/slug.mjs", content: "export const parity = true;\n" },
      },
      resource: {
        summary: "Write src/slug.mjs for parity smoke",
        diffRef: null,
        contextRef: "parity:smoke:fs_write",
      },
      riskLevel: "medium",
      ttlSeconds: 900,
      now,
    });
    const pendingViaDesktop = await adapters.desktop.get(approvedRequest.id);
    const approveViaDesktop = await adapters.desktop.decide(approvedRequest.id, {
      decision: "approve",
      decidedBy: "operator:desktop",
      reason: "parity smoke approve",
      idempotencyKey: "parity-approve-k1",
      now,
    });
    const approvedViaWeb = await adapters.web.get(approvedRequest.id);
    const queueBeforeReplay = countLines(queuePath);
    const replayApprove = await adapters.cli.decide(approvedRequest.id, {
      decision: "approve",
      decidedBy: "operator:desktop",
      reason: "parity smoke approve",
      idempotencyKey: "parity-approve-k1",
      now,
    });
    const queueAfterReplay = countLines(queuePath);

    // denied + deny-wins
    const deniedRequest = await adapters.desktop.request({
      id: "apr_parity_shell_exec",
      workspaceId,
      kind: "tool_action",
      requester,
      action: {
        tool: "shell",
        action: "exec",
        target: "node --test",
        input: { command: "node --test" },
      },
      resource: {
        summary: "Run node --test for parity smoke",
        diffRef: null,
        contextRef: "parity:smoke:shell",
      },
      riskLevel: "high",
      ttlSeconds: 900,
      now,
    });
    const denyViaCli = await adapters.cli.decide(deniedRequest.id, {
      decision: "deny",
      decidedBy: "operator:cli",
      reason: "parity smoke deny",
      idempotencyKey: "parity-deny-k1",
      now,
    });
    const approveAfterDeny = await adapters.web.decide(deniedRequest.id, {
      decision: "approve",
      decidedBy: "operator:web",
      reason: "must be refused by deny-wins",
      idempotencyKey: "parity-approve-after-deny-k1",
      now,
    });

    // expired
    const expiredRequest = await adapters.cli.request({
      id: "apr_parity_expired",
      workspaceId,
      kind: "tool_action",
      requester,
      action: {
        tool: "fs_write",
        action: "write",
        target: "src/expired.mjs",
        input: { path: "src/expired.mjs", content: "expired\n" },
      },
      resource: {
        summary: "Write src/expired.mjs for expiry probe",
        diffRef: null,
        contextRef: "parity:smoke:expired",
      },
      riskLevel: "low",
      ttlSeconds: 60,
      now,
    });
    const expiredDecide = await adapters.desktop.decide(expiredRequest.id, {
      decision: "approve",
      decidedBy: "operator:desktop",
      reason: "too late",
      idempotencyKey: "parity-expired-k1",
      now: clockAt(120),
    });

    // cancelled
    const cancelledRequest = await adapters.web.request({
      id: "apr_parity_cancelled",
      workspaceId,
      kind: "spend",
      requester: { id: "avatar:parity-smoke", kind: "avatar", label: "Parity smoke avatar" },
      action: {
        tool: "pay",
        action: "charge",
        target: "card:test",
        input: { amountCents: 2000, currency: "USD" },
      },
      resource: {
        summary: "Spend $20.00 for parity smoke",
        diffRef: null,
        contextRef: "parity:smoke:spend",
      },
      riskLevel: "medium",
      ttlSeconds: 900,
      now,
    });
    const cancelViaCli = await adapters.cli.cancel(cancelledRequest.id, {
      cancelledBy: "operator:cli",
      reason: "withdrawn",
      idempotencyKey: "parity-cancel-k1",
      now,
    });

    // step-up required -> verified, proof never stored
    const stepUpRequest = await adapters.cli.request({
      id: "apr_parity_step_up",
      workspaceId,
      kind: "policy_override",
      requester,
      action: {
        tool: "policy",
        action: "override",
        target: "workspace",
        input: { rule: "allow-shell" },
      },
      resource: {
        summary: "Override policy for parity smoke",
        diffRef: null,
        contextRef: "parity:smoke:step-up",
      },
      riskLevel: "critical",
      stepUp: { required: true, methods: ["webauthn"] },
      ttlSeconds: 900,
      now,
    });
    const stepUpMissing = await adapters.desktop.decide(stepUpRequest.id, {
      decision: "approve",
      decidedBy: "operator:desktop",
      reason: "no proof supplied",
      idempotencyKey: "parity-stepup-missing-k1",
      now,
    });
    const stepUpProof = "parity-smoke-step-up-proof";
    const stepUpVerified = await adapters.desktop.decide(stepUpRequest.id, {
      decision: "approve",
      decidedBy: "operator:desktop",
      reason: "with step-up proof",
      idempotencyKey: "parity-stepup-ok-k1",
      stepUp: { method: "webauthn", proof: stepUpProof },
      now,
    });
    const stepUpProofRedacted = !JSON.stringify(stepUpVerified.record?.decision?.stepUp ?? {}).includes(
      stepUpProof,
    );

    const approvedRecord = approveViaDesktop.record;
    const crossSurfaceSameReceipt =
      pendingViaDesktop?.status === "pending" &&
      approvedViaWeb?.status === "approved" &&
      Boolean(approvedRecord?.receiptRef) &&
      approvedViaWeb?.receiptRef === approvedRecord.receiptRef;

    const approvalsOk =
      pendingViaDesktop?.status === "pending" &&
      approveViaDesktop.ok === true &&
      approvedRecord?.status === "approved" &&
      crossSurfaceSameReceipt &&
      replayApprove.ok === true &&
      replayApprove.idempotent === true &&
      queueAfterReplay === queueBeforeReplay &&
      denyViaCli.ok === true &&
      denyViaCli.record.status === "denied" &&
      approveAfterDeny.ok === false &&
      approveAfterDeny.code === "denied_wins" &&
      approveAfterDeny.record.status === "denied" &&
      expiredDecide.ok === false &&
      expiredDecide.code === "expired" &&
      expiredDecide.record.status === "expired" &&
      cancelViaCli.ok === true &&
      cancelViaCli.record.status === "cancelled" &&
      stepUpMissing.ok === false &&
      stepUpMissing.code === "step_up_required" &&
      stepUpMissing.record.status === "pending" &&
      stepUpVerified.ok === true &&
      stepUpVerified.record.status === "approved" &&
      stepUpVerified.record.decision?.stepUp?.verified === true &&
      stepUpVerified.record.decision?.stepUp?.method === "webauthn" &&
      /^[a-f0-9]{64}$/.test(stepUpVerified.record.decision?.stepUp?.proofDigest ?? "") &&
      stepUpProofRedacted;

    const chainVerify = await store.verify();
    const auditPath = join(auditDir, "events.jsonl");
    const auditLines = existsSync(auditPath)
      ? readFileSync(auditPath, "utf8")
          .split("\n")
          .filter((line) => line.trim().length > 0)
      : [];
    const auditEntries = auditLines.map((line) => parseJson(line)).filter(Boolean);
    const approvalAuditEntries = auditEntries.filter((entry) => entry.kind === "approval").length;
    const chainOk = chainVerify.valid === true && chainVerify.entries > 0;

    const decisionSummary = (result, extra = {}) => ({
      ok: result.ok === true,
      code: result.ok === true ? null : (result.code ?? null),
      idempotent: result.ok === true ? result.idempotent === true : null,
      status: result.record?.status ?? null,
      receiptRef: result.record?.receiptRef ?? null,
      ...extra,
    });

    const approvals = {
      ok: approvalsOk && chainOk,
      store: "LocalApprovalStore (append-only hash-chained queue.jsonl in temp HOME)",
      schema: "dirgha.approval/v1",
      workspaceId,
      surfacesBound: [...APPROVAL_SURFACES],
      states: {
        pending: {
          observed: pendingViaDesktop?.status ?? null,
          requestId: approvedRequest.id,
          readVia: "desktop",
        },
        approved: {
          observed: approvedRecord?.status ?? null,
          requestId: approvedRequest.id,
          requestedVia: "cli",
          decidedVia: "desktop",
          readVia: "web",
          sameReceiptRefAcrossSurfaces: crossSurfaceSameReceipt,
          receiptRef: approvedRecord?.receiptRef ?? null,
        },
        denied: {
          observed: denyViaCli.record?.status ?? null,
          requestId: deniedRequest.id,
          requestedVia: "desktop",
          decidedVia: "cli",
        },
        expired: {
          observed: expiredDecide.record?.status ?? null,
          requestId: expiredRequest.id,
          decidedVia: "desktop",
          code: expiredDecide.ok === false ? expiredDecide.code : null,
        },
        cancelled: {
          observed: cancelViaCli.record?.status ?? null,
          requestId: cancelledRequest.id,
          requestedVia: "web",
          cancelledVia: "cli",
        },
        stepUpRequired: {
          observed: stepUpMissing.record?.status ?? null,
          requestId: stepUpRequest.id,
          code: stepUpMissing.ok === false ? stepUpMissing.code : null,
        },
        stepUpVerified: {
          observed: stepUpVerified.record?.status ?? null,
          requestId: stepUpRequest.id,
          verified: stepUpVerified.record?.decision?.stepUp?.verified === true,
          method: stepUpVerified.record?.decision?.stepUp?.method ?? null,
          proofDigestPresent: /^[a-f0-9]{64}$/.test(
            stepUpVerified.record?.decision?.stepUp?.proofDigest ?? "",
          ),
          proofValueStored: !stepUpProofRedacted,
        },
      },
      decisions: [
        decisionSummary(approveViaDesktop, {
          id: approvedRequest.id,
          requestedVia: "cli",
          decidedVia: "desktop",
        }),
        decisionSummary(replayApprove, {
          id: approvedRequest.id,
          requestedVia: "cli",
          decidedVia: "cli",
          replay: true,
          queueEntriesBefore: queueBeforeReplay,
          queueEntriesAfter: queueAfterReplay,
        }),
        decisionSummary(denyViaCli, {
          id: deniedRequest.id,
          requestedVia: "desktop",
          decidedVia: "cli",
        }),
        decisionSummary(approveAfterDeny, {
          id: deniedRequest.id,
          requestedVia: "desktop",
          decidedVia: "web",
          expectedCode: "denied_wins",
        }),
        decisionSummary(expiredDecide, {
          id: expiredRequest.id,
          requestedVia: "cli",
          decidedVia: "desktop",
          expectedCode: "expired",
        }),
        decisionSummary(cancelViaCli, {
          id: cancelledRequest.id,
          requestedVia: "web",
          cancelledVia: "cli",
        }),
        decisionSummary(stepUpMissing, {
          id: stepUpRequest.id,
          requestedVia: "cli",
          decidedVia: "desktop",
          expectedCode: "step_up_required",
        }),
        decisionSummary(stepUpVerified, {
          id: stepUpRequest.id,
          requestedVia: "cli",
          decidedVia: "desktop",
        }),
      ],
      chainVerify: {
        valid: chainVerify.valid === true,
        entries: chainVerify.entries,
        ...(chainVerify.brokenAt ? { brokenAt: chainVerify.brokenAt } : {}),
        ...(chainVerify.reason ? { reason: chainVerify.reason } : {}),
      },
      audit: {
        file: "home/.dirgha/audit/events.jsonl",
        entries: auditEntries.length,
        approvalEntries: approvalAuditEntries,
      },
    };

    // ---- 3. Canonical receipt emitted for the approved action ---------------
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const keyId = deriveKeyId(publicKey);
    const issuedAt = "2026-12-21T00:00:00.000Z";
    const receiptPayload = {
      action_id: `approval:${approvedRecord.id}`,
      decision: "ALLOW",
      approval_id: approvedRecord.id,
      approval_status: approvedRecord.status,
      approval_receipt_ref: approvedRecord.receiptRef,
      approval_surface: "desktop",
      action_digest: approvedRecord.action.inputDigest,
      decided_by: approvedRecord.decision?.decidedBy ?? null,
      policy: {
        source: "dist/safety/lokahi-runtime.js",
        profile: "developer",
        allowed: writePolicy.allowed,
        requiresApproval: writePolicy.requiresApproval,
        reason: writePolicy.reason,
      },
    };
    const receipt = signReceipt(receiptPayload, privateKey, {
      keyId,
      kind: "decision",
      nonce: "00112233445566778899aabbccddeeff",
      issuedAt,
    });
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" });
    const receiptPath = join(baseDir, "receipt.json");
    const pubPath = join(baseDir, "receipts.pub.pem");
    writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
    writeFileSync(pubPath, publicKeyPem, "utf8");

    const inProcess = verifyReceipt(receipt, { publicKey, keyId });
    const tampered = {
      ...receipt,
      payload: { ...receipt.payload, decision: "DENY" },
    };
    const tamperedResult = verifyReceipt(tampered, { publicKey, keyId });

    // ---- 4. Offline receipt verification through the built CLI -------------
    const cliEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      DIRGHA_AUDIT_DIR: auditDir,
      NO_COLOR: "1",
      DIRGHA_NO_UPDATE_CHECK: "1",
    };
    delete cliEnv.NODE_TEST_CONTEXT;
    delete cliEnv.NODE_OPTIONS;
    const cliRes = spawnSync(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        CLI_BIN,
        "receipt",
        "verify",
        "--in",
        receiptPath,
        "--key",
        pubPath,
      ],
      {
        cwd: baseDir,
        env: cliEnv,
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    const cliJson = parseJson(cliRes.stdout);
    const cliVerifyOk =
      cliRes.status === 0 &&
      cliJson?.ok === true &&
      cliJson?.state === "verified" &&
      cliJson?.format === "canonical";

    const receiptOk =
      receipt.schema === RECEIPT_SCHEMA &&
      inProcess.ok === true &&
      inProcess.state === "verified" &&
      inProcess.trust === "ed25519-verified" &&
      inProcess.format === "canonical" &&
      tamperedResult.ok === false &&
      cliVerifyOk;

    const receiptReport = {
      ok: receiptOk,
      schema: receipt.schema,
      expectedSchema: RECEIPT_SCHEMA,
      kind: receipt.kind,
      algorithm: receipt.algorithm,
      keyId,
      payloadDigest: receipt.payload_sha256,
      receiptSha256: inProcess.receipt_sha256 ?? null,
      emitted: {
        file: "receipt.json",
        publicKeyFile: "receipts.pub.pem",
        fields: Object.keys(receipt).sort(),
      },
      verify: {
        inProcess: {
          ok: inProcess.ok === true,
          state: inProcess.state ?? null,
          trust: inProcess.trust ?? null,
          format: inProcess.format ?? null,
          reason: inProcess.reason ?? null,
        },
        cli: {
          command:
            "node bin/dirgha.mjs receipt verify --in receipt.json --key receipts.pub.pem",
          exitCode: cliRes.status,
          ok: cliJson?.ok === true,
          state: cliJson?.state ?? null,
          trust: cliJson?.trust ?? null,
          format: cliJson?.format ?? null,
          reason: cliJson?.reason ?? null,
        },
        tamperRefused: tamperedResult.ok === false,
        tamperReason: tamperedResult.reason ?? null,
      },
    };

    // ---- 5. Desktop fixture expectation + surface summary ------------------
    const desktopFixture = checkDesktopFixture(REPO_ROOT);

    const surfaces = {
      cli: {
        covered: true,
        approvalAdapter: "cli",
        approvalRole: "requested approved action, denied shell action, cancelled spend, verified queue chain",
        receiptCliVerify: receiptReport.verify.cli,
      },
      desktop: {
        covered: desktopFixture.ok,
        approvalAdapter: "desktop",
        approvalRole: "read pending, approved action, handled expiry and step-up decisions",
        uiExecuted: false,
        fixtureExpectation: desktopFixture,
      },
      web: {
        covered: true,
        approvalAdapter: "web",
        approvalRole: "read approved action, requested cancelled spend, attempted approve after deny",
        uiExecuted: false,
        note: "web console UI not exercised; adapter shares the same local approval queue",
      },
      mail: {
        covered: false,
        adapterBound: [...APPROVAL_SURFACES].includes("mail"),
        note: "surface adapter is bound by createSurfaceAdapters but not exercised",
      },
      sancho: {
        covered: false,
        adapterBound: [...APPROVAL_SURFACES].includes("sancho"),
        note: "surface adapter is bound by createSurfaceAdapters but not exercised",
      },
    };

    const checks = [
      { id: "policy-decision", ok: policy.ok },
      { id: "approval-decisions", ok: approvals.ok },
      { id: "approval-chain", ok: chainOk },
      { id: "receipt-emit-and-verify", ok: receiptReport.ok },
      { id: "desktop-fixture-expectation", ok: desktopFixture.ok },
      { id: "cli-receipt-verify", ok: cliVerifyOk },
    ];
    const ok = checks.every((check) => check.ok);

    const report = {
      schema: SCHEMA,
      status: ok ? "PASS" : "FAIL",
      skipped: false,
      ok,
      generatedAt: new Date().toISOString(),
      durationMs: Date.now() - started,
      runtime: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
      },
      prerequisites: {
        buildCommand: "npm run build",
        modules: REQUIRED_DIST,
        cli: "bin/dirgha.mjs",
      },
      checks,
      surfaces,
      policy,
      approvals,
      receipt: receiptReport,
      unproven: [
        "real desktop window rendering and interaction",
        "web console UI rendering and interaction",
        "control-plane HTTP API, SQLite approval store and auth/CSRF",
        "mail and Sancho approval adapters",
        "live model/provider execution and human approval prompt",
      ],
      ...(options.keep ? { workDir: baseDir } : {}),
    };

    return { report, baseDir, keep: options.keep };
  } catch (error) {
    if (!options.keep) {
      try {
        rmSync(baseDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup; preserve the original failure.
      }
    }
    throw error;
  } finally {
    for (const [key, value] of Object.entries(envSnapshot)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`[parity-smoke] ${error.message}\n\n${USAGE}`);
      return 2;
    }
    throw error;
  }
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }

  const missing = REQUIRED_DIST.filter((file) => !existsSync(join(REPO_ROOT, file)));
  if (!existsSync(CLI_BIN)) missing.push("bin/dirgha.mjs");
  if (missing.length > 0) {
    const reason = missing.every((file) => file.startsWith("dist/")) ? "dist_missing" : "build_missing";
    emitSkip(opts, reason, missing);
    return 0;
  }

  let outcome;
  try {
    outcome = await runParitySmoke({ keep: opts.keep });
  } catch (error) {
    const report = {
      schema: SCHEMA,
      status: "FAIL",
      skipped: false,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      generatedAt: new Date().toISOString(),
      node_version: process.version,
    };
    console.log(JSON.stringify(report, null, 2));
    if (opts.out) {
      const outPath = resolve(process.cwd(), opts.out);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }
    return 1;
  }

  const { report, baseDir, keep } = outcome;
  if (!keep) {
    try {
      rmSync(baseDir, { recursive: true, force: true });
    } catch {
      // A leftover temp dir is harmless; never fail the smoke on cleanup.
    }
  }

  console.log(JSON.stringify(report, null, 2));
  if (opts.out) {
    const outPath = resolve(process.cwd(), opts.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  return report.ok ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(
      `[parity-smoke] ERROR: ${error instanceof Error ? error.stack ?? error.message : String(error)}`,
    );
    process.exitCode = 1;
  },
);
