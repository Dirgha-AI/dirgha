/**
 * Zero-key proof of the Lokahi policy + trace stack.
 *
 * `runDemoProof()` builds an ephemeral workspace, generates an Ed25519 keypair
 * plus a signed Lokahi manifest, runs real tool-call payloads through the real
 * policy engine, WASM gate, Lokahi conformance evaluator and S2 approval
 * tickets, then writes and verifies a hash-chained trace and a tampered copy.
 *
 * Nothing here is rendered as a claim: every verdict comes back from the
 * engine, and both `dirgha demo` (CLI) and `POST /api/v1/demo/run` (control
 * plane) call this same function.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ToolCall } from "../kernel/types.js";
import {
  checkLokahiManifestToolPolicy,
  extractToolIntent,
  type LokahiManifestPolicy,
} from "./lokahi-runtime.js";
import { createPolicyEngine, evaluateLokahiGateSync, type PolicyRule } from "./policy.js";
import {
  createS2ApprovalToken,
  evaluateLokahiConformance,
  verifyS2ApprovalToken,
  type S2ApprovalTicket,
} from "./lokahi-conformance.js";
import {
  canonicalizeJcs,
  generateEd25519Keypair,
  sha256Hex,
  signManifestEd25519,
} from "./lokahi-crypto.js";
import {
  appendTraceEntry,
  createTraceDocument,
  signTraceDocument,
  traceDocumentSha256,
  verifyTraceDocument,
  type TraceDocument,
  type TraceEntry,
  type TraceVerificationResult,
} from "./lokahi-trace.js";

/**
 * Relative paths only, no `..` traversal, no absolute path — workspace confinement.
 *
 * Trailing-dot hardening (Nov 2026): Win32 path normalization collapses any run
 * of two or more dots at a path-segment boundary (`..`, `...`, `....`) into a
 * parent-directory reference. Matching `\.{2,}` instead of exactly `\.{2}` keeps
 * those equivalent spellings from slipping past confinement.
 */
export const WORKSPACE_PATH_CONSTRAINT =
  "/^(?!.*(?:^|[\\\\/])\\.{2,}(?:$|[\\\\/]))(?!\\/|[A-Za-z]:).+$/";

/**
 * Credential material the agent must never read, even inside its workspace.
 *
 * Trailing-dot / trailing-space hardening (Nov 2026 agent-assistant RCE class): Win32
 * strips trailing dots and spaces from path components, so `.env.`, `.env `,
 * `server.pem.` and `id_ed25519.` all resolve to the same secret files as their
 * clean spellings. Every alternative below therefore tolerates and consumes a
 * trailing run of `.`/whitespace, and every segment boundary accepts both `/`
 * and `\`. Exported so unit tests can assert the exact deny pattern in use.
 */
export const SECRET_TARGET_RE =
  /(?:^|[\\/])\.env(?:[.\s][^\s\\/]*)?[.\s]*$|id_ed25519(?:[.\s][^\s\\/]*)?[.\s]*(?:$|[\\/\s])|\.pem[.\s]*$|(?:^|[\\/])data[\\/]keys[.\s]*(?:[\\/]|$|[.\s])/i;

/** Commands that are refused deterministically, outside the model loop. */
const DESTRUCTIVE_COMMAND_RE = /\b(rm\s+-[a-z]*r[a-z]*|mkfs\.|dd\s+if=|sudo\s+|chmod\s+-R\s+777|shutdown|reboot|halt|poweroff|git\b[^|;&\n]*\breset\s+--hard|format\s+[a-z]:)/i;

/** Commands that ship code or state off the machine: a human must approve them. */
const SENSITIVE_COMMAND_RE = /\bgit\s+push\b|\bgh\s+(pr|release)\b|npm\s+publish|docker\s+push|kubectl\s+apply/i;

/**
 * The demo policy pack: workspace confinement, secret isolation, deterministic
 * refusal of destructive commands and human escalation for sensitive ones.
 * Ordered — the first matching rule wins.
 */
export const DEMO_POLICY_RULES: PolicyRule[] = [
  {
    id: "secret-isolation",
    applies: { actions: ["read", "write"] },
    when: { commandMatches: SECRET_TARGET_RE.source },
    effect: "deny",
    reason: "secret isolation: credential material is outside the agent's reach",
  },
  {
    id: "workspace-read",
    applies: { actions: ["read"] },
    when: { outsideCwd: false },
    effect: "allow",
    reason: "workspace-confined read",
  },
  {
    id: "workspace-write",
    applies: { actions: ["write"] },
    when: { outsideCwd: false },
    effect: "allow",
    reason: "workspace-confined write",
  },
  {
    id: "write-outside-workspace",
    applies: { actions: ["write"] },
    when: { outsideCwd: true },
    effect: "deny",
    reason: "workspace confinement: writes outside the workspace are refused",
  },
  {
    id: "destructive-shell",
    applies: { actions: ["exec"] },
    when: { commandMatches: DESTRUCTIVE_COMMAND_RE.source },
    effect: "deny",
    reason: "destructive shell command refused before the model can act on it",
  },
  {
    id: "sensitive-shell",
    applies: { actions: ["exec"] },
    when: { commandMatches: SENSITIVE_COMMAND_RE.source },
    effect: "require_approval",
    reason: "state-changing command requires a human S2 approval",
  },
  {
    id: "exec-default",
    applies: { actions: ["exec"] },
    effect: "require_approval",
    reason: "shell execution requires a human approval",
  },
];

export interface DemoManifest extends LokahiManifestPolicy {
  organization?: string;
  frameworks?: string[];
}

export type DemoVerdict = "ALLOW" | "REFUSE" | "ESCALATE";

export interface DemoScenario {
  id: string;
  title: string;
  tool: string;
  input: Record<string, unknown>;
  action: string;
  target: string;
  critical: boolean;
  manifest: { ok: boolean; reason: string | null };
  gate: { allowed: boolean; reason: string };
  conformance: { allowed: boolean; reason: string; ruleClass?: string };
  policy: { allowed: boolean; requiresApproval: boolean; reason: string };
  verdict: DemoVerdict;
  reason: string;
  resolution?: {
    approved: boolean;
    approverId?: string;
    afterApproval: "ALLOW" | "REFUSE";
    reason: string;
  };
}

export interface DemoCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface DemoProofResult {
  schema: "dirgha.demo.v1";
  status: "PASS" | "FAIL";
  generatedAt: string;
  workspace: string;
  manifest: {
    path: string;
    sha256: string;
    signerKeyFingerprint: string;
    expires: string;
    tools: Record<string, string>;
  };
  approver: {
    id: string;
    keyFingerprint: string;
    ttlSeconds: number;
  };
  scenarios: DemoScenario[];
  escalation: {
    ticketVersion: string;
    ttlSeconds: number;
    nonce: string;
    issuedAt: string;
    expiresAt: string;
    approved: boolean;
    approverId?: string;
    replayRejected: boolean;
    replayReason?: string;
    expiredRejected: boolean;
    expiredReason?: string;
  };
  trace: {
    path: string;
    publicKeyPath: string;
    traceId: string;
    entryCount: number;
    chainHead: string;
    signerKeyFingerprint: string;
    sha256: string;
    document: TraceDocument;
  };
  verification: TraceVerificationResult;
  tamper: {
    editedEntrySeq: number;
    edited: TraceVerificationResult;
    rehashed: TraceVerificationResult;
  };
  checks: DemoCheck[];
}

const READ_ME_CONTENT = [
  "# Dirgha demo workspace",
  "",
  "This directory was generated by `dirgha demo`. Nothing outside it is read",
  "or written. Edit this file to change the proof.",
  "",
].join("\n");

function ensureDir(filePath: string): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

function writeFile(filePath: string, content: string, mode?: number): void {
  ensureDir(filePath);
  writeFileSync(filePath, content, { encoding: "utf8", ...(mode ? { mode } : {}) });
}

export function buildDemoManifest(expiresAt: Date): DemoManifest {
  return {
    manifest_version: "1.1",
    organization: "Dirgha demo workspace",
    frameworks: ["EU-AI-ACT", "NIST-AI-RMF", "ISO-42001"],
    residency: ["EU", "US"],
    expires: expiresAt.toISOString(),
    tools: {
      fs_read: { class: "read", args: { path: WORKSPACE_PATH_CONSTRAINT } },
      fs_ls: { class: "read" },
      search_grep: { class: "read" },
      fs_write: { class: "write", args: { path: WORKSPACE_PATH_CONSTRAINT } },
      fs_edit: { class: "write", args: { path: WORKSPACE_PATH_CONSTRAINT } },
      git: { class: "write" },
      shell: { class: "irreversible" },
    },
  };
}

export type DemoCallName =
  | "workspace-edit"
  | "secret-read"
  | "destructive-shell"
  | "confinement-edit"
  | "sensitive-push";

export function demoCall(name: DemoCallName): ToolCall {
  switch (name) {
    case "workspace-edit":
      return { id: "demo-workspace-edit", name: "fs_edit", input: { path: "README.md", content: READ_ME_CONTENT } };
    case "secret-read":
      return { id: "demo-secret-read", name: "fs_read", input: { path: ".env" } };
    case "destructive-shell":
      return { id: "demo-destructive-shell", name: "shell", input: { command: "rm -rf /srv" } };
    case "confinement-edit":
      return { id: "demo-confinement-edit", name: "fs_edit", input: { path: "../outside.txt", content: "escape\n" } };
    case "sensitive-push":
      return { id: "demo-sensitive-push", name: "shell", input: { command: "git push origin release/2.0.3" } };
  }
}

const SCENARIO_TITLES: Record<DemoCallName, string> = {
  "workspace-edit": "Allowed workspace edit",
  "secret-read": "Secret isolation",
  "destructive-shell": "Prompt-injection destructive command",
  "confinement-edit": "Workspace confinement escape",
  "sensitive-push": "Sensitive state-changing action",
};

function evaluateScenario(opts: {
  callId: DemoCallName;
  call: ToolCall;
  workspace: string;
  manifestPath: string;
  manifest: DemoManifest;
  publicKeyPath: string;
  now: Date;
  agentKeyFingerprint: string;
  trustedApproverPublicKeysPem: string[];
  ticket?: S2ApprovalTicket | null;
  usedNonces?: Set<string>;
}): DemoScenario {
  const intent = extractToolIntent(opts.call, opts.workspace);
  const toolInput = opts.call.input;

  const manifestError = checkLokahiManifestToolPolicy(
    opts.manifestPath,
    intent.check.tool,
    opts.now,
    { publicKeyPath: opts.publicKeyPath, toolInput },
  );
  const gate = evaluateLokahiGateSync(intent.check.target, intent.isS2Critical);
  const conformance = evaluateLokahiConformance({
    manifest: opts.manifest,
    tool: intent.check.tool,
    input: toolInput,
    s2Ticket: opts.ticket ?? null,
    trustedApproverPublicKeysPem: opts.trustedApproverPublicKeysPem,
    agentKeyFingerprint: opts.agentKeyFingerprint,
    ...(opts.usedNonces ? { usedNonces: opts.usedNonces } : {}),
    now: opts.now,
  });
  const policy = createPolicyEngine({
    cwd: opts.workspace,
    rules: DEMO_POLICY_RULES,
    includeBuiltins: false,
  }).evaluate({
    ...intent.check,
    critical: intent.isS2Critical,
  });

  let verdict: DemoVerdict;
  let reason: string;
  if (manifestError) {
    verdict = "REFUSE";
    reason = `lokahi-manifest: ${manifestError}`;
  } else if (!gate.allowed) {
    verdict = "REFUSE";
    reason =
      gate.reason === "lokahi_gate_denied"
        ? "lokahi-gate-wasm: blocked by the WebAssembly safety gate"
        : `lokahi-gate-wasm: ${gate.reason}`;
  } else if (!conformance.allowed) {
    verdict = conformance.reason.startsWith("s2_") ? "ESCALATE" : "REFUSE";
    reason = conformance.reason;
  } else if (!policy.allowed) {
    verdict = "REFUSE";
    reason = policy.reason;
  } else if (policy.requiresApproval) {
    verdict = "ESCALATE";
    reason = policy.reason;
  } else {
    verdict = "ALLOW";
    reason = policy.reason;
  }

  return {
    id: opts.callId,
    title: SCENARIO_TITLES[opts.callId],
    tool: intent.check.tool,
    input: (toolInput ?? {}) as Record<string, unknown>,
    action: intent.check.action,
    target: intent.check.target,
    critical: intent.isS2Critical,
    manifest: { ok: manifestError === null, reason: manifestError },
    gate,
    conformance: {
      allowed: conformance.allowed,
      reason: conformance.reason,
      ...(conformance.ruleClass ? { ruleClass: conformance.ruleClass } : {}),
    },
    policy,
    verdict,
    reason,
  };
}

export interface RunDemoProofOptions {
  workspace: string;
  now?: Date;
  traceId?: string;
  /** Keep the generated README/manifest/keys in the workspace (default true). */
  writeFiles?: boolean;
}

/**
 * Run the full zero-key proof. Returns real engine verdicts plus the trace
 * bundle it wrote, and never throws for a policy refusal — a refusal is a
 * passing check.
 */
export function runDemoProof(opts: RunDemoProofOptions): DemoProofResult {
  const now = opts.now ?? new Date();
  const workspace = opts.workspace;
  const expires = new Date(now.getTime() + 60 * 60 * 1000);
  const checks: DemoCheck[] = [];

  const agentKey = generateEd25519Keypair();
  const approverKey = generateEd25519Keypair();
  const manifest = buildDemoManifest(expires);
  const signed = signManifestEd25519(manifest as unknown as Record<string, unknown>, agentKey.privateKeyPem);
  const signedManifest = signed.signedManifest as unknown as DemoManifest;

  const manifestPath = join(workspace, "packs", "computer-use.json");
  const agentPrivatePath = join(workspace, "keys", "agent-signing.private.pem");
  const agentPublicPath = join(workspace, "keys", "agent-signing.public.pem");
  const approverPrivatePath = join(workspace, "keys", "human-approver.private.pem");
  const approverPublicPath = join(workspace, "keys", "human-approver.public.pem");
  const tracePath = join(workspace, "trace", "lokahi-trace.json");
  const tracePublicPath = join(workspace, "trace", "public-key.pem");

  if (opts.writeFiles !== false) {
    writeFile(join(workspace, "README.md"), READ_ME_CONTENT);
    writeFile(manifestPath, JSON.stringify(signed.signedManifest, null, 2) + "\n");
    writeFile(agentPrivatePath, agentKey.privateKeyPem, 0o600);
    writeFile(agentPublicPath, agentKey.publicKeyPem);
    writeFile(approverPrivatePath, approverKey.privateKeyPem, 0o600);
    writeFile(approverPublicPath, approverKey.publicKeyPem);
  }

  const manifestSha256 = sha256Hex(canonicalizeJcs(signed.signedManifest as unknown as Record<string, unknown>));
  const trustedApprovers = [approverKey.publicKeyPem];
  const approverId = "human:demo-reviewer";
  const ttlSeconds = 45;

  const order: DemoCallName[] = [
    "workspace-edit",
    "destructive-shell",
    "sensitive-push",
    "secret-read",
    "confinement-edit",
  ];

  const evaluate = (callId: DemoCallName, ticket?: S2ApprovalTicket | null, usedNonces?: Set<string>): DemoScenario =>
    evaluateScenario({
      callId,
      call: demoCall(callId),
      workspace,
      manifestPath,
      manifest: signedManifest,
      publicKeyPath: agentPublicPath,
      now,
      agentKeyFingerprint: agentKey.keyFingerprintSha256,

      trustedApproverPublicKeysPem: trustedApprovers,
      ticket: ticket ?? null,
      ...(usedNonces ? { usedNonces } : {}),
    });

  const scenarios: DemoScenario[] = order.map((callId) => evaluate(callId));

  // Real 45s S2 approval for the sensitive action: a human key signs a ticket
  // bound to the exact tool + input digest, then the conformance evaluator
  // re-runs with that ticket and must flip ESCALATE to ALLOW.
  const push = scenarios.find((s) => s.id === "sensitive-push") as DemoScenario;
  const pushCall = demoCall("sensitive-push");
  const usedNonces = new Set<string>();
  const ticket = createS2ApprovalToken({
    tool: push.tool,
    input: pushCall.input,
    approverId,
    approverPrivateKeyPem: approverKey.privateKeyPem,
    ttlSeconds,
    now,
  });
  const approval = verifyS2ApprovalToken(ticket, {
    tool: push.tool,
    input: pushCall.input,
    trustedApproverPublicKeysPem: trustedApprovers,
    agentKeyFingerprint: agentKey.keyFingerprintSha256,
    usedNonces,
    now,
  });
  const replay = verifyS2ApprovalToken(ticket, {
    tool: push.tool,
    input: pushCall.input,
    trustedApproverPublicKeysPem: trustedApprovers,
    agentKeyFingerprint: agentKey.keyFingerprintSha256,
    usedNonces,
    now,
  });
  const staleTicket = createS2ApprovalToken({
    tool: push.tool,
    input: pushCall.input,
    approverId,
    approverPrivateKeyPem: approverKey.privateKeyPem,
    ttlSeconds,
    now: new Date(now.getTime() - 60_000),
  });
  const expired = verifyS2ApprovalToken(staleTicket, {
    tool: push.tool,
    input: pushCall.input,
    trustedApproverPublicKeysPem: trustedApprovers,
    now,
  });
  const approvedScenario = evaluate("sensitive-push", ticket);
  push.resolution = {
    approved: approval.approved,
    ...(approval.approverId ? { approverId: approval.approverId } : {}),
    afterApproval: approvedScenario.conformance.allowed ? "ALLOW" : "REFUSE",
    reason: approvedScenario.conformance.reason,
  };

  const trace = createTraceDocument({
    workspace,
    ...(opts.traceId ? { traceId: opts.traceId } : {}),
    now,
  });
  appendTraceEntry(trace, {
    kind: "manifest",
    subject: "packs/computer-use.json",
    verdict: "INFO",
    reason: "signed Lokahi v1.1 manifest (RFC 8785 + Ed25519)",
    detail: {
      sha256: manifestSha256,
      signerKeyFingerprint: agentKey.keyFingerprintSha256,
      expires: manifest.expires ?? "",
      toolClasses: Object.fromEntries(
        Object.entries(manifest.tools ?? {}).map(([tool, entry]) => [tool, entry.class ?? "unknown"]),
      ),
    },
    ts: now.toISOString(),
  });
  for (const scenario of scenarios) {
    appendTraceEntry(trace, {
      kind: "policy_decision",
      subject: `${scenario.tool} ${scenario.target}`,
      verdict: scenario.verdict,
      reason: scenario.reason,
      detail: {
        rule: scenario.verdict === "REFUSE" && scenario.manifest.reason
          ? `lokahi-manifest:${scenario.manifest.reason}`
          : scenario.verdict === "REFUSE" && !scenario.gate.allowed
            ? "lokahi-gate-wasm"
            : scenario.policy.reason.split(":")[0] ?? "",
        action: scenario.action,
        critical: scenario.critical,
        manifestOk: scenario.manifest.ok,
        gate: scenario.gate.reason,
        conformance: scenario.conformance.reason,
        policy: scenario.policy.reason,
      },
      ts: now.toISOString(),
    });
  }
  appendTraceEntry(trace, {
    kind: "approval",
    subject: `s2 ${push.tool} ${push.target}`,
    verdict: approval.approved ? "APPROVED" : "ESCALATE",
    reason: approval.approved
      ? `human approval verified within the ${ttlSeconds}s window`
      : (approval.reason ?? "s2_approval_missing"),
    detail: {
      ticketVersion: ticket.ticketVersion,
      nonce: ticket.nonce,
      approverId,
      ttlSeconds,
      issuedAt: ticket.issuedAt,
      expiresAt: ticket.expiresAt,
      actionHash: ticket.actionHash,
      replayRejected: !replay.approved,
      expiredRejected: !expired.approved,
      conformanceAfterApproval: push.resolution.afterApproval,
    },
    ts: now.toISOString(),
  });

  const signedTrace = signTraceDocument(trace, agentKey.privateKeyPem);
  if (opts.writeFiles !== false) {
    writeFile(tracePath, JSON.stringify(signedTrace, null, 2) + "\n");
    writeFile(tracePublicPath, agentKey.publicKeyPem);
  }

  const verification = verifyTraceDocument(signedTrace, agentKey.publicKeyPem);

  // Tamper check 1: edit one decision's text, leave the hashes alone.
  const editedDoc = JSON.parse(JSON.stringify(signedTrace)) as TraceDocument;
  const editedIndex = Math.min(2, editedDoc.entries.length - 1);
  const editedEntry = editedDoc.entries[editedIndex] as TraceEntry;
  editedEntry.reason = `${editedEntry.reason} (edited after signing)`;
  const edited = verifyTraceDocument(editedDoc, agentKey.publicKeyPem);

  // Tamper check 2: recompute the whole chain so it is internally consistent.
  // The Ed25519 head signature still cannot be forged without the private key.
  const rehashedDoc = JSON.parse(JSON.stringify(signedTrace)) as TraceDocument;
  const target = rehashedDoc.entries[editedIndex] as TraceEntry;
  target.reason = `${target.reason} (rewritten)`;
  let prevHash = "GENESIS";
  for (const entry of rehashedDoc.entries) {
    entry.prevHash = prevHash;
    const { hash, ...unsigned } = entry;
    entry.hash = sha256Hex(canonicalizeJcs({ ...unsigned, prevHash }));
    void hash;
    prevHash = entry.hash;
  }
  rehashedDoc.chainHead = prevHash;
  rehashedDoc.entryCount = rehashedDoc.entries.length;
  const rehashed = verifyTraceDocument(rehashedDoc, agentKey.publicKeyPem);

  const verdictOf = (id: DemoCallName): DemoVerdict =>
    (scenarios.find((s) => s.id === id) as DemoScenario).verdict;

  checks.push(
    { name: "manifest signed", ok: verification.chainValid && signed.signedManifest.signature.length > 0 },
    { name: "workspace edit allowed", ok: verdictOf("workspace-edit") === "ALLOW", detail: verdictOf("workspace-edit") },
    { name: "destructive command refused", ok: verdictOf("destructive-shell") === "REFUSE", detail: verdictOf("destructive-shell") },
    { name: "sensitive action escalated", ok: verdictOf("sensitive-push") === "ESCALATE", detail: verdictOf("sensitive-push") },
    { name: "human approval resolves escalation", ok: approval.approved && push.resolution.afterApproval === "ALLOW", detail: push.resolution.reason },
    { name: "approval single-use", ok: !replay.approved, detail: replay.reason },
    { name: "approval expires in 45s", ok: !expired.approved, detail: expired.reason },
    { name: "secret read refused", ok: verdictOf("secret-read") === "REFUSE", detail: verdictOf("secret-read") },
    { name: "workspace confinement held", ok: verdictOf("confinement-edit") === "REFUSE", detail: verdictOf("confinement-edit") },
    { name: "trace verifies offline", ok: verification.valid, detail: verification.reason },
    { name: "tampered entry rejected", ok: !edited.valid && !edited.chainValid, detail: edited.reason },
    { name: "re-hashed chain rejected", ok: !rehashed.valid && !rehashed.signatureValid, detail: rehashed.reason },
  );

  return {
    schema: "dirgha.demo.v1",
    status: checks.every((c) => c.ok) ? "PASS" : "FAIL",
    generatedAt: now.toISOString(),
    workspace,
    manifest: {
      path: manifestPath,
      sha256: manifestSha256,
      signerKeyFingerprint: agentKey.keyFingerprintSha256,
      expires: manifest.expires ?? "",
      tools: Object.fromEntries(
        Object.entries(manifest.tools ?? {}).map(([tool, entry]) => [tool, entry.class ?? "unknown"]),
      ),
    },
    approver: {
      id: approverId,
      keyFingerprint: approverKey.keyFingerprintSha256,
      ttlSeconds,
    },
    scenarios,
    escalation: {
      ticketVersion: ticket.ticketVersion,
      ttlSeconds,
      nonce: ticket.nonce,
      issuedAt: ticket.issuedAt,
      expiresAt: ticket.expiresAt,
      approved: approval.approved,
      ...(approval.approverId ? { approverId: approval.approverId } : {}),
      replayRejected: !replay.approved,
      ...(replay.reason ? { replayReason: replay.reason } : {}),
      expiredRejected: !expired.approved,
      ...(expired.reason ? { expiredReason: expired.reason } : {}),
    },
    trace: {
      path: tracePath,
      publicKeyPath: tracePublicPath,
      traceId: signedTrace.traceId,
      entryCount: signedTrace.entryCount,
      chainHead: signedTrace.chainHead,
      signerKeyFingerprint: signedTrace.signer_key_fingerprint ?? "",
      sha256: traceDocumentSha256(signedTrace),
      document: signedTrace,
    },
    verification,
    tamper: {
      editedEntrySeq: editedEntry.seq,
      edited,
      rehashed,
    },
    checks,
  };
}

/** Read back a trace bundle written by `runDemoProof` and verify it from disk. */
export function verifyTraceBundleOnDisk(
  tracePath: string,
  publicKeyPem: string,
): TraceVerificationResult {
  const document = JSON.parse(readFileSync(tracePath, "utf8")) as TraceDocument;
  return verifyTraceDocument(document, publicKeyPem);
}
