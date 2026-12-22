/**
 * Heal proposals for confirmed AppSec findings.
 *
 * A confirmed finding with a known fix rule is turned into a draft patch in
 * an isolated git worktree (never the caller's tree). The proposal is bound to
 * the finding digest and the patch SHA-256, and applying it requires a
 * digest-bound approval from the canonical approvals store. Applying stages
 * the patch in that worktree only: the git helper allows an explicit
 * read/stage/apply allowlist and `push` is structurally impossible.
 *
 * No heal without proof: the finding's reproducible regression test must FAIL
 * on the unpatched worktree and PASS after the patch. Any other outcome
 * refuses the proposal and the worktree is discarded.
 *
 * Proposal and application events are emitted as canonical
 * `dirgha.receipt/v1` receipts (`heal.proposed` / `heal.applied`) through the
 * shared receipts path. Every step fails closed: a git failure, a mismatched
 * finding, a failed verification, or a receipt signing error refuses the
 * operation instead of degrading it.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { appendAudit } from "../audit/writer.js";
import type { ApprovalRecord, RequestApprovalInput } from "../approvals/model.js";
import { canonicalizeJcs, sha256Hex } from "../evidence/canonical.js";
import type { CryptoKeyInput } from "../receipts/canonical.js";
import { signReceipt, verifyReceipt, type ReceiptVerifyOptions } from "../receipts/receipt.js";
import type { CanonicalReceipt, ReceiptVerification } from "../receipts/schema.js";
import type { AppSecReceipt } from "./report.js";
import { isProbeId, type ProbeId } from "./target-policy.js";

const pexec = promisify(execFile);

/** Schema of a drafted AppSec heal proposal. */
export const APPSEC_HEAL_PROPOSAL_SCHEMA = "dirgha.appsec.heal-proposal.v1" as const;

/** Receipt kind for a drafted heal proposal. */
export const HEAL_PROPOSED_RECEIPT_KIND = "heal.proposed" as const;

/** Receipt kind for an applied heal patch. */
export const HEAL_APPLIED_RECEIPT_KIND = "heal.applied" as const;

/** Tool/action names an approval for a heal patch binds to. */
export const APPSEC_HEAL_APPROVAL_TOOL = "appsec_heal" as const;
export const APPSEC_HEAL_APPROVAL_ACTION = "apply-patch" as const;

/** Auto-push is never performed by the heal loop. */
export const APPSEC_HEAL_PUSH_REFUSAL =
  "auto-push is disabled; appsec heal stages patches in an isolated worktree and push stays manual";

// ---------------------------------------------------------------------------
// Fix rules
// ---------------------------------------------------------------------------

export interface AppSecFixEdit {
  /** Exact source snippet that must appear exactly once before editing. */
  expected: string;
  replacement: string;
}

export interface AppSecFixRule {
  id: string;
  probe: ProbeId;
  title: string;
  description: string;
  /** Repo-relative file the rule edits. */
  file: string;
  /** Ordered edits; every expected snippet must be unique in the file. */
  edits: readonly AppSecFixEdit[];
}

/**
 * Known fix rules for the four seeded fixture weaknesses. Each rule repairs
 * the handler in `src/appsec/fixture-api.ts` that the corresponding probe
 * reproduces; the generated regression test is the proof obligation.
 */
export const APPSEC_HEAL_FIX_RULES: readonly AppSecFixRule[] = [
  {
    id: "fixture-missing-auth",
    probe: "auth_required",
    title: "Require a bearer token on the admin route",
    description:
      "The admin route serves users without credentials when missing_auth is seeded; require an Authorization header first.",
    file: "src/appsec/fixture-api.ts",
    edits: [
      {
        expected: [
          '      if (req.method === "GET" && path === "/api/admin/users") {',
          '        if (seeded("missing_auth") && !hasAuthorizationHeader(req)) {',
          '          sendJson(res, 200, { users: FIXTURE_USERS.map(toPublicUser) });',
          "          return;",
          "        }",
        ].join("\n"),
        replacement: [
          '      if (req.method === "GET" && path === "/api/admin/users") {',
          "        if (!hasAuthorizationHeader(req)) {",
          '          sendJson(res, 401, { error: "unauthorized" });',
          "          return;",
          "        }",
        ].join("\n"),
      },
    ],
  },
  {
    id: "fixture-tenant-bypass",
    probe: "tenant_boundary",
    title: "Enforce the token tenant on tenant-scoped items",
    description:
      "The items route ignores the token tenant when tenant_bypass is seeded; always compare the token tenant with the requested tenant.",
    file: "src/appsec/fixture-api.ts",
    edits: [
      {
        expected: '        if (!seeded("tenant_bypass") && user.tenant !== requestedTenant) {',
        replacement: "        if (user.tenant !== requestedTenant) {",
      },
    ],
  },
  {
    id: "fixture-forwarded-header-trust",
    probe: "header_trust",
    title: "Never trust X-Forwarded-User as identity",
    description:
      "GET /api/me authenticates as the forwarded user when forwarded_header_trust is seeded; drop the forwarded-header branch.",
    file: "src/appsec/fixture-api.ts",
    edits: [
      {
        expected: [
          '        if (seeded("forwarded_header_trust")) {',
          "          const forwarded = userFromForwardedHeader(req);",
          "          if (forwarded) {",
          "            sendJson(res, 200, forwarded);",
          "            return;",
          "          }",
          "        }",
        ].join("\n"),
        replacement: "        // Healed: forwarded identity headers are never trusted.",
      },
    ],
  },
  {
    id: "fixture-weak-token",
    probe: "token_tamper",
    title: "Always verify JWT signatures",
    description:
      "The verifier accepts alg:none and tampered tokens when weak_token is seeded; require HS256 and a valid signature unconditionally.",
    file: "src/appsec/fixture-api.ts",
    edits: [
      {
        expected: [
          "  if (allowWeak) {",
          "    // Seeded weakness: accept unsigned or tampered HS256 tokens.",
          '    if (header.alg !== "none" && header.alg !== "HS256") return null;',
          "    return payload;",
          "  }",
          "",
          '  if (header.alg !== "HS256") return null;',
        ].join("\n"),
        replacement: '  if (header.alg !== "HS256") return null;',
      },
    ],
  },
];

export function matchHealRule(
  probe: ProbeId,
  rules: readonly AppSecFixRule[] = APPSEC_HEAL_FIX_RULES,
): AppSecFixRule | undefined {
  return rules.find((rule) => rule.probe === probe);
}

// ---------------------------------------------------------------------------
// Finding input and digest
// ---------------------------------------------------------------------------

/** A confirmed AppSec finding as produced by the probe runner. */
export interface HealFindingInput {
  findingId: string;
  probe: ProbeId;
  target: string;
  evidenceSha256: string;
  testSha256: string;
  receipt: AppSecReceipt;
  /** Path to the reproducible `node:test` regression test for this finding. */
  regressionTestPath: string;
}

/**
 * Stable digest over the confirmed finding's identity. The heal proposal and
 * the approval are bound to it, so a patch can never be replayed for a
 * different finding.
 */
export function computeFindingDigest(finding: HealFindingInput): string {
  return sha256Hex(
    canonicalizeJcs({
      findingId: finding.findingId,
      probe: finding.probe,
      target: finding.target,
      evidenceSha256: finding.evidenceSha256,
      testSha256: finding.testSha256,
      receiptId: finding.receipt.receiptId,
    }),
  );
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

export interface HealVerificationRun {
  command: string;
  exitCode: number | null;
  output: string;
}

export interface HealVerification {
  /** Only verified proposals exist; the type carries the proof. */
  status: "passed";
  /** The regression test on the unpatched tree: it must fail. */
  before: HealVerificationRun;
  /** The regression test on the patched tree: it must pass. */
  after: HealVerificationRun;
}

// ---------------------------------------------------------------------------
// Proposal
// ---------------------------------------------------------------------------

export interface HealProposal {
  schemaVersion: 1;
  kind: typeof APPSEC_HEAL_PROPOSAL_SCHEMA;
  id: string;
  ruleId: string;
  findingId: string;
  findingDigest: string;
  probe: ProbeId;
  title: string;
  body: string;
  repoRoot: string;
  branch: string;
  baseCommit: string;
  worktreePath: string;
  changedFiles: string[];
  patch: string;
  patchSha256: string;
  verification: HealVerification;
  state: "draft_awaiting_approval";
  push: { allowed: false; reason: string };
  proposalDigest: string;
  /** Canonical `heal.proposed` receipt when a signer was supplied. */
  receipt: CanonicalReceipt | null;
}

/**
 * Recompute the digest an approval must carry. It binds the finding, the
 * patch, and the exact worktree the patch may be staged in.
 */
export function proposalDigestOf(proposal: HealProposal): string {
  return sha256Hex(
    canonicalizeJcs({
      schemaVersion: proposal.schemaVersion,
      kind: proposal.kind,
      id: proposal.id,
      ruleId: proposal.ruleId,
      findingId: proposal.findingId,
      findingDigest: proposal.findingDigest,
      probe: proposal.probe,
      repoRoot: proposal.repoRoot,
      branch: proposal.branch,
      baseCommit: proposal.baseCommit,
      worktreePath: proposal.worktreePath,
      changedFiles: proposal.changedFiles,
      patchSha256: proposal.patchSha256,
      verification: {
        status: proposal.verification.status,
        beforeExitCode: proposal.verification.before.exitCode,
        afterExitCode: proposal.verification.after.exitCode,
      },
      state: proposal.state,
    }),
  );
}

// ---------------------------------------------------------------------------
// Git allowlist (same shape as the Browser QA fix loop)
// ---------------------------------------------------------------------------

/** Git subcommands the heal loop may execute. `push` is deliberately absent. */
export const APPSEC_HEAL_GIT_ALLOWLIST: ReadonlySet<string> = new Set([
  "worktree",
  "diff",
  "apply",
  "rev-parse",
  "status",
  "ls-files",
]);

export function isHealGitCommandAllowed(args: readonly string[]): boolean {
  if (args.length === 0) return false;
  return APPSEC_HEAL_GIT_ALLOWLIST.has(args[0]);
}

async function runGit(
  args: string[],
  cwd: string,
): Promise<{ stdout: string; stderr: string }> {
  if (!isHealGitCommandAllowed(args)) {
    throw new Error(`appsec-heal: git command not allowed: ${args[0] ?? "(empty)"}`);
  }
  const { stdout, stderr } = await pexec("git", args, {
    cwd,
    maxBuffer: 8 * 1024 * 1024,
  });
  return { stdout: String(stdout), stderr: String(stderr) };
}

function runGitWithInput(
  args: string[],
  cwd: string,
  input: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  if (!isHealGitCommandAllowed(args)) {
    return Promise.reject(
      new Error(`appsec-heal: git command not allowed: ${args[0] ?? "(empty)"}`),
    );
  }
  return new Promise((resolvePromise) => {
    const child = spawn("git", args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        /* already gone */
      }
    }, 20_000);
    child.stdout.on("data", (b: Buffer) => out.push(b));
    child.stderr.on("data", (b: Buffer) => err.push(b));
    child.on("error", () => {
      clearTimeout(timer);
      resolvePromise({ code: -1, stdout: "", stderr: "failed to spawn git" });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({
        code: code ?? -1,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
    child.stdin.end(input, "utf8");
  });
}

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

interface AuditRecord {
  kind: string;
  actor?: string;
  summary?: string;
  [key: string]: unknown;
}

async function recordAudit(
  record: AuditRecord,
  auditFile?: string,
  now?: Date,
): Promise<void> {
  const entry: AuditRecord = {
    ...record,
    actor: record.actor ?? "dirgha-appsec-heal",
    summary: record.summary ? record.summary.slice(0, 300) : undefined,
  };
  if (auditFile) {
    const target = resolve(auditFile);
    await mkdir(dirname(target), { recursive: true });
    const line = { ts: (now ?? new Date()).toISOString(), ...entry };
    await appendFile(target, `${JSON.stringify(line)}\n`, "utf8");
    return;
  }
  await appendAudit(entry);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isSafeRelativePath(path: string): boolean {
  if (!path || isAbsolute(path)) return false;
  if (path.includes("\0")) return false;
  const parts = path.replace(/\\/g, "/").split("/");
  return parts.every((p) => p !== "" && p !== "." && p !== "..");
}

type EditResult =
  | { ok: true; text: string }
  | { ok: false; reason: "pattern_missing" | "pattern_ambiguous"; edit: number };

function applyRuleEdits(source: string, edits: readonly AppSecFixEdit[]): EditResult {
  let text = source;
  for (let index = 0; index < edits.length; index += 1) {
    const edit = edits[index]!;
    const first = text.indexOf(edit.expected);
    if (first < 0) return { ok: false, reason: "pattern_missing", edit: index };
    const second = text.indexOf(edit.expected, first + edit.expected.length);
    if (second >= 0) return { ok: false, reason: "pattern_ambiguous", edit: index };
    text = text.slice(0, first) + edit.replacement + text.slice(first + edit.expected.length);
  }
  return { ok: true, text };
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    if (hasExited(child)) {
      resolvePromise(true);
      return;
    }
    const timer = setTimeout(() => resolvePromise(false), timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolvePromise(true);
    });
  });
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (hasExited(child)) return;
  child.kill("SIGTERM");
  if (await waitForExit(child, 5_000)) return;
  child.kill("SIGKILL");
  await waitForExit(child, 2_000);
}

export interface StartedTarget {
  url: string;
  stop(): Promise<void>;
}

/**
 * Start the fixture API from the worktree's own source, so the verification
 * proves the patch in that tree and not some other copy. Bound to 127.0.0.1
 * by the fixture itself. Exported so the red-team re-attack stage verifies a
 * healed worktree through the same startup path.
 */
export async function startWorktreeFixture(worktreePath: string): Promise<StartedTarget> {
  const fixturePath = join(worktreePath, "src", "appsec", "fixture-api.ts");
  if (!existsSync(fixturePath)) {
    throw new Error(`fixture API not found in worktree: ${fixturePath}`);
  }
  const script = [
    `import { startFixtureApi } from ${JSON.stringify(pathToFileURL(fixturePath).href)};`,
    "const api = await startFixtureApi();",
    "console.log(JSON.stringify({ url: api.url }));",
    "const shutdown = () => { api.close().finally(() => process.exit(0)); };",
    'process.on("SIGTERM", shutdown);',
    'process.on("SIGINT", shutdown);',
  ].join("\n");
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", script],
    {
      cwd: worktreePath,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env },
    },
  );
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });

  let url: string;
  try {
    url = await new Promise<string>((resolvePromise, reject) => {
      let buffer = "";
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("fixture target did not report a URL in time"));
      }, 15_000);
      const cleanup = (): void => {
        clearTimeout(timer);
        child.stdout?.off("data", onData);
        child.off("exit", onExit);
      };
      const onData = (chunk: Buffer): void => {
        buffer += chunk.toString("utf8");
        const newline = buffer.indexOf("\n");
        if (newline < 0) return;
        const line = buffer.slice(0, newline).trim();
        try {
          const parsed = JSON.parse(line) as { url?: unknown };
          if (typeof parsed.url !== "string" || parsed.url.length === 0) {
            throw new Error("fixture target reported no url");
          }
          cleanup();
          resolvePromise(parsed.url);
        } catch (err) {
          cleanup();
          reject(err);
        }
      };
      const onExit = (code: number | null): void => {
        cleanup();
        reject(
          new Error(
            `fixture target exited before ready (code ${String(code)}): ${stderr.trim().slice(0, 300)}`,
          ),
        );
      };
      child.stdout?.on("data", onData);
      child.once("exit", onExit);
    });
  } catch (err) {
    await stopChild(child);
    throw err;
  }
  return { url, stop: () => stopChild(child) };
}

async function loginTenantToken(origin: string): Promise<string> {
  const response = await fetch(`${origin}/api/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "alice", password: "alice-pass" }),
  });
  if (!response.ok) {
    throw new Error(`fixture login failed (${response.status})`);
  }
  const parsed = (await response.json()) as { token?: unknown };
  if (typeof parsed.token !== "string" || parsed.token.length === 0) {
    throw new Error("fixture login returned no token");
  }
  return parsed.token;
}

async function runRegressionTest(
  testPath: string,
  env: Record<string, string>,
): Promise<HealVerificationRun> {
  const command = `node --test ${basename(testPath)}`;
  try {
    const { stdout, stderr } = await pexec(process.execPath, ["--test", testPath], {
      timeout: 20_000,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, ...env },
    });
    return {
      command,
      exitCode: 0,
      output: `${stdout}${stderr}`.trim().slice(0, 1000),
    };
  } catch (err) {
    const failure = err as {
      code?: number | string;
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    return {
      command,
      exitCode: typeof failure.code === "number" ? failure.code : 1,
      output: `${failure.stdout ?? ""}${failure.stderr ?? ""}${failure.message ?? ""}`
        .trim()
        .slice(0, 1000),
    };
  }
}

async function runRegressionAgainstWorktree(
  worktreePath: string,
  finding: HealFindingInput,
): Promise<HealVerificationRun> {
  const target = await startWorktreeFixture(worktreePath);
  try {
    const env: Record<string, string> = { APPSEC_TARGET_URL: target.url };
    if (finding.probe === "tenant_boundary") {
      env.APPSEC_TENANT_A_TOKEN = await loginTenantToken(target.url);
    }
    return await runRegressionTest(finding.regressionTestPath, env);
  } finally {
    await target.stop();
  }
}

// ---------------------------------------------------------------------------
// Propose
// ---------------------------------------------------------------------------

export interface HealReceiptSigner {
  keyId: string;
  privateKey: CryptoKeyInput;
}

export interface HealReceiptIssuance {
  /** Envelope timestamp override (tests / replay); never part of the payload. */
  issuedAt?: string;
  /** Envelope nonce override (tests / replay); never part of the payload. */
  nonce?: string;
}

export interface ProposeHealOptions {
  repoPath: string;
  worktreeRoot?: string;
  auditFile?: string;
  /** When set, `heal.proposed` is emitted and a signing failure refuses the proposal. */
  signer?: HealReceiptSigner;
  issuance?: HealReceiptIssuance;
  now?: Date;
}

export type HealRefusalReason =
  | "no_fix_rule"
  | "finding_mismatch"
  | "regression_test_missing"
  | "regression_test_mismatch"
  | "git_error"
  | "rule_pattern_mismatch"
  | "verification_failed"
  | "patch_empty"
  | "receipt_failed";

export type ProposeHealResult =
  | { kind: "proposal"; proposal: HealProposal }
  | { kind: "refused"; reason: HealRefusalReason; detail: string };

function findingConsistencyError(finding: HealFindingInput): string | null {
  if (!isProbeId(finding.probe)) return `unknown probe: ${String(finding.probe)}`;
  const receipt = finding.receipt;
  if (!receipt || typeof receipt !== "object") return "finding receipt is missing";
  if (receipt.verdict !== "finding") return "receipt is not a finding";
  if (receipt.findingId !== finding.findingId) return "receipt findingId does not match the finding";
  if (receipt.probe !== finding.probe) return "receipt probe does not match the finding";
  if (receipt.target !== finding.target) return "receipt target does not match the finding";
  if (receipt.evidenceSha256 !== finding.evidenceSha256) {
    return "receipt evidence hash does not match the finding";
  }
  if (receipt.testSha256 !== finding.testSha256) {
    return "receipt test hash does not match the finding";
  }
  if (typeof finding.regressionTestPath !== "string" || finding.regressionTestPath.length === 0) {
    return "finding has no regression test path";
  }
  return null;
}

export async function proposeHeal(
  finding: HealFindingInput,
  options: ProposeHealOptions,
): Promise<ProposeHealResult> {
  try {
    return await proposeHealInternal(finding, options);
  } catch (err) {
    return {
      kind: "refused",
      reason: "git_error",
      detail: `heal proposal failed closed: ${errorMessage(err)}`,
    };
  }
}

async function proposeHealInternal(
  finding: HealFindingInput,
  options: ProposeHealOptions,
): Promise<ProposeHealResult> {
  const rule = matchHealRule(finding.probe);
  if (!rule) {
    return {
      kind: "refused",
      reason: "no_fix_rule",
      detail: `no heal rule for probe ${String(finding.probe)}`,
    };
  }
  const consistency = findingConsistencyError(finding);
  if (consistency !== null) {
    return { kind: "refused", reason: "finding_mismatch", detail: consistency };
  }

  const testPath = resolve(finding.regressionTestPath);
  let testSource: string;
  try {
    testSource = await readFile(testPath, "utf8");
  } catch (err) {
    return {
      kind: "refused",
      reason: "regression_test_missing",
      detail: `cannot read regression test ${testPath}: ${errorMessage(err)}`,
    };
  }
  const testSha256 = `sha256:${sha256Hex(testSource)}`;
  if (testSha256 !== finding.testSha256) {
    return {
      kind: "refused",
      reason: "regression_test_mismatch",
      detail: "regression test bytes do not match the finding's recorded test hash",
    };
  }
  const findingDigest = computeFindingDigest(finding);

  let repoRoot: string;
  let baseCommit: string;
  try {
    const top = await runGit(["rev-parse", "--show-toplevel"], resolve(options.repoPath));
    repoRoot = top.stdout.trim();
    if (!repoRoot) throw new Error("empty git root");
    const head = await runGit(["rev-parse", "HEAD"], repoRoot);
    baseCommit = head.stdout.trim();
    if (!baseCommit) throw new Error("empty HEAD");
  } catch (err) {
    return {
      kind: "refused",
      reason: "git_error",
      detail: `not a usable git repository: ${errorMessage(err)}`,
    };
  }

  const proposalId = `appsec-heal-${rule.id}-${findingDigest.slice(0, 12)}-${randomBytes(3).toString("hex")}`;
  const branch = `appsec-heal/${rule.id}-${proposalId.slice(-8)}`;
  const worktreePath = options.worktreeRoot
    ? resolve(options.worktreeRoot, proposalId)
    : join(tmpdir(), "dirgha-appsec-heal-worktrees", sha256Hex(repoRoot).slice(0, 10), proposalId);
  await mkdir(dirname(worktreePath), { recursive: true });

  const removeWorktree = async (): Promise<void> => {
    await runGit(["worktree", "remove", "--force", worktreePath], repoRoot).catch(() => {});
  };

  try {
    await runGit(["worktree", "add", "-b", branch, worktreePath, "HEAD"], repoRoot);
  } catch (err) {
    return {
      kind: "refused",
      reason: "git_error",
      detail: `could not create isolated worktree: ${errorMessage(err)}`,
    };
  }

  const targetPath = join(worktreePath, rule.file);
  let original: string;
  try {
    original = await readFile(targetPath, "utf8");
  } catch (err) {
    await removeWorktree();
    return {
      kind: "refused",
      reason: "git_error",
      detail: `cannot read ${rule.file} in the worktree: ${errorMessage(err)}`,
    };
  }

  const edited = applyRuleEdits(original, rule.edits);
  if (!edited.ok) {
    await removeWorktree();
    return {
      kind: "refused",
      reason: "rule_pattern_mismatch",
      detail:
        edited.reason === "pattern_missing"
          ? `edit ${edited.edit}: expected source pattern not found in ${rule.file}`
          : `edit ${edited.edit}: expected source pattern appears more than once in ${rule.file}`,
    };
  }

  let before: HealVerificationRun;
  try {
    before = await runRegressionAgainstWorktree(worktreePath, finding);
  } catch (err) {
    await removeWorktree();
    return {
      kind: "refused",
      reason: "verification_failed",
      detail: `could not run the unpatched regression check: ${errorMessage(err)}`,
    };
  }
  if (before.exitCode === 0) {
    await removeWorktree();
    return {
      kind: "refused",
      reason: "verification_failed",
      detail: "regression test passed before the patch; the finding is not reproducible in this worktree",
    };
  }

  let after: HealVerificationRun;
  try {
    await writeFile(targetPath, edited.text, "utf8");
    after = await runRegressionAgainstWorktree(worktreePath, finding);
  } catch (err) {
    await writeFile(targetPath, original, "utf8").catch(() => {});
    await removeWorktree();
    return {
      kind: "refused",
      reason: "verification_failed",
      detail: `could not run the patched regression check: ${errorMessage(err)}`,
    };
  }
  if (after.exitCode !== 0) {
    await writeFile(targetPath, original, "utf8").catch(() => {});
    await removeWorktree();
    return {
      kind: "refused",
      reason: "verification_failed",
      detail: "regression test still fails after the patch; no heal without proof",
    };
  }

  let patch: string;
  try {
    const diff = await runGit(
      ["diff", "--no-ext-diff", "--unified=3", "--", rule.file],
      worktreePath,
    );
    patch = diff.stdout;
  } catch (err) {
    await writeFile(targetPath, original, "utf8").catch(() => {});
    await removeWorktree();
    return {
      kind: "refused",
      reason: "git_error",
      detail: `could not read the draft patch: ${errorMessage(err)}`,
    };
  }
  // Keep the worktree at the base commit: the patch is staged there on approval.
  try {
    await writeFile(targetPath, original, "utf8");
  } catch (err) {
    await removeWorktree();
    return {
      kind: "refused",
      reason: "git_error",
      detail: `could not restore the worktree: ${errorMessage(err)}`,
    };
  }
  if (!patch.trim()) {
    await removeWorktree();
    return {
      kind: "refused",
      reason: "patch_empty",
      detail: `rule ${rule.id} produced no diff for ${rule.file}`,
    };
  }
  const patchSha256 = sha256Hex(patch);

  const verification: HealVerification = { status: "passed", before, after };
  const proposal: HealProposal = {
    schemaVersion: 1,
    kind: APPSEC_HEAL_PROPOSAL_SCHEMA,
    id: proposalId,
    ruleId: rule.id,
    findingId: finding.findingId,
    findingDigest,
    probe: finding.probe,
    title: rule.title,
    body: [
      `Finding: ${finding.findingId} (${finding.probe}) against ${finding.target}`,
      `Rule: ${rule.id} — ${rule.description}`,
      "",
      "This is a draft fix staged in an isolated git worktree.",
      "Verification: regression test failed before the patch and passed after it.",
      `Patch SHA-256: ${patchSha256}`,
      "No push is performed. Applying requires a digest-bound approval record and stages the patch in the worktree only.",
    ].join("\n"),
    repoRoot,
    branch,
    baseCommit,
    worktreePath,
    changedFiles: [rule.file],
    patch,
    patchSha256,
    verification,
    state: "draft_awaiting_approval",
    push: { allowed: false, reason: APPSEC_HEAL_PUSH_REFUSAL },
    proposalDigest: "",
    receipt: null,
  };
  proposal.proposalDigest = proposalDigestOf(proposal);

  if (options.signer) {
    try {
      proposal.receipt = emitHealReceipt(
        buildHealProposedReceiptPayload(proposal),
        options.signer,
        HEAL_PROPOSED_RECEIPT_KIND,
        options.issuance,
      );
    } catch (err) {
      await removeWorktree();
      return {
        kind: "refused",
        reason: "receipt_failed",
        detail: `could not sign heal.proposed: ${errorMessage(err)}`,
      };
    }
  }

  await recordAudit(
    {
      kind: "appsec_heal.proposed",
      summary: `proposed ${proposal.id}: ${proposal.title}`,
      proposalId: proposal.id,
      findingId: proposal.findingId,
      findingDigest: proposal.findingDigest,
      ruleId: proposal.ruleId,
      patchSha256: proposal.patchSha256,
      verification: proposal.verification.status,
      state: proposal.state,
      pushed: false,
    },
    options.auditFile,
    options.now,
  );

  return { kind: "proposal", proposal };
}

// ---------------------------------------------------------------------------
// Approval
// ---------------------------------------------------------------------------

export interface HealApprovalOptions {
  workspaceId: string;
  requester: RequestApprovalInput["requester"];
  riskLevel?: RequestApprovalInput["riskLevel"];
  ttlSeconds?: number;
  stepUp?: boolean | { required?: boolean; methods?: string[] };
}

/**
 * Canonical approval request for a heal proposal. The action input is the
 * whole proposal and the digest is its `proposalDigest`, so an approval can
 * never authorize a different finding, patch, or worktree.
 */
export function buildHealApprovalInput(
  proposal: HealProposal,
  options: HealApprovalOptions,
): RequestApprovalInput {
  return {
    workspaceId: options.workspaceId,
    kind: "other",
    requester: options.requester,
    action: {
      tool: APPSEC_HEAL_APPROVAL_TOOL,
      action: APPSEC_HEAL_APPROVAL_ACTION,
      target: proposal.id,
      input: proposal,
      inputDigest: proposal.proposalDigest,
    },
    resource: {
      summary: `Apply AppSec heal ${proposal.id} for ${proposal.findingId} (${proposal.probe})`,
      diffRef: null,
      contextRef: `appsec:heal:${proposal.id}`,
    },
    riskLevel: options.riskLevel ?? "high",
    ...(options.stepUp !== undefined ? { stepUp: options.stepUp } : {}),
    ...(options.ttlSeconds !== undefined ? { ttlSeconds: options.ttlSeconds } : {}),
  };
}

/** Minimal approval reader; `LocalApprovalStore` satisfies it. */
export interface HealApprovalReader {
  get(id: string): Promise<ApprovalRecord | null>;
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

export interface ApplyHealOptions {
  store: HealApprovalReader;
  approvalId: string;
  /** When set, `heal.applied` is emitted before the patch is staged. */
  signer?: HealReceiptSigner;
  issuance?: HealReceiptIssuance;
  now?: Date;
  auditFile?: string;
}

export type ApplyHealRefusalCode =
  | "proposal_kind_mismatch"
  | "proposal_tampered"
  | "patch_integrity_failed"
  | "unsafe_changed_files"
  | "approval_not_found"
  | "approval_pending"
  | "approval_expired"
  | "approval_denied"
  | "approval_cancelled"
  | "approval_action_mismatch"
  | "approval_target_mismatch"
  | "approval_digest_mismatch"
  | "worktree_missing"
  | "worktree_mismatch"
  | "git_apply_check_failed"
  | "git_apply_failed"
  | "receipt_failed"
  | "unexpected_error";

export type ApplyHealResult =
  | {
      ok: true;
      applied: true;
      proposalId: string;
      patchSha256: string;
      worktreePath: string;
      approvalId: string;
      receipt: CanonicalReceipt | null;
    }
  | { ok: false; code: ApplyHealRefusalCode; reason: string; proposalId?: string };

function approvalRefusal(approval: ApprovalRecord, now: Date): ApplyHealRefusalCode | null {
  if (approval.status === "pending") return "approval_pending";
  if (approval.status === "denied") return "approval_denied";
  if (approval.status === "cancelled") return "approval_cancelled";
  if (approval.status === "expired") return "approval_expired";
  if (approval.status !== "approved") return "approval_pending";
  if (approval.decision?.outcome !== "approve") return "approval_denied";
  // TTL applies to the decision window: an old approval is not a standing permit.
  if (Date.parse(approval.expiresAt) <= now.getTime()) return "approval_expired";
  return null;
}

async function samePath(a: string, b: string): Promise<boolean> {
  try {
    return (await realpath(a)) === (await realpath(b));
  } catch {
    return false;
  }
}

/**
 * Stage an approved heal patch in its isolated worktree.
 *
 * Fails closed on a tampered proposal, a bad patch hash, unsafe paths, a
 * missing/pending/denied/expired approval, an approval bound to different
 * bytes, a worktree that is not the recorded one or not at the base commit,
 * any git apply failure, and any receipt signing failure.
 */
export async function applyApprovedHeal(
  proposal: HealProposal,
  options: ApplyHealOptions,
): Promise<ApplyHealResult> {
  try {
    return await applyApprovedHealInternal(proposal, options);
  } catch (err) {
    return {
      ok: false,
      code: "unexpected_error",
      reason: `heal apply failed closed: ${errorMessage(err)}`,
      ...(proposal && proposal.id ? { proposalId: proposal.id } : {}),
    };
  }
}

async function applyApprovedHealInternal(
  proposal: HealProposal,
  options: ApplyHealOptions,
): Promise<ApplyHealResult> {
  const now = options.now ?? new Date();
  const audit = async (
    kind: string,
    summary: string,
    extra: Record<string, unknown> = {},
  ): Promise<void> => {
    await recordAudit(
      {
        kind,
        summary,
        proposalId: proposal?.id,
        patchSha256: proposal?.patchSha256,
        pushed: false,
        ...extra,
      },
      options.auditFile,
      options.now,
    );
  };
  const refuse = async (
    code: ApplyHealRefusalCode,
    reason: string,
  ): Promise<ApplyHealResult> => {
    await audit("appsec_heal.apply_refused", `refused apply: ${code} (${reason})`);
    return { ok: false, code, reason, ...(proposal?.id ? { proposalId: proposal.id } : {}) };
  };

  if (!proposal || proposal.kind !== APPSEC_HEAL_PROPOSAL_SCHEMA) {
    return refuse("proposal_kind_mismatch", "not an AppSec heal proposal artifact");
  }
  if (proposalDigestOf(proposal) !== proposal.proposalDigest) {
    return refuse("proposal_tampered", "proposal digest does not match its contents");
  }
  if (sha256Hex(proposal.patch) !== proposal.patchSha256) {
    return refuse("patch_integrity_failed", "patch bytes do not match patchSha256");
  }
  if (
    !Array.isArray(proposal.changedFiles) ||
    proposal.changedFiles.length === 0 ||
    !proposal.changedFiles.every(isSafeRelativePath)
  ) {
    return refuse("unsafe_changed_files", "changed files must be non-empty relative paths");
  }
  if (
    !proposal.worktreePath ||
    !isAbsolute(proposal.worktreePath) ||
    !isAbsolute(proposal.repoRoot)
  ) {
    return refuse("worktree_mismatch", "worktree and repo paths must be absolute");
  }

  let approval: ApprovalRecord | null;
  try {
    approval = await options.store.get(options.approvalId);
  } catch (err) {
    return refuse("approval_not_found", `approval lookup failed: ${errorMessage(err)}`);
  }
  if (!approval) {
    return refuse("approval_not_found", `approval ${options.approvalId} does not exist`);
  }
  const refused = approvalRefusal(approval, now);
  if (refused !== null) {
    return refuse(refused, `approval ${approval.id} is ${approval.status}`);
  }
  if (
    approval.action.tool !== APPSEC_HEAL_APPROVAL_TOOL ||
    approval.action.action !== APPSEC_HEAL_APPROVAL_ACTION
  ) {
    return refuse(
      "approval_action_mismatch",
      `approval is for ${approval.action.tool}/${approval.action.action}, not ${APPSEC_HEAL_APPROVAL_TOOL}/${APPSEC_HEAL_APPROVAL_ACTION}`,
    );
  }
  if (approval.action.target !== proposal.id) {
    return refuse(
      "approval_target_mismatch",
      `approval targets ${approval.action.target}, proposal is ${proposal.id}`,
    );
  }
  if (approval.action.inputDigest !== proposal.proposalDigest) {
    return refuse("approval_digest_mismatch", "approval digest does not match the proposal");
  }

  if (!existsSync(proposal.worktreePath)) {
    return refuse("worktree_missing", `worktree ${proposal.worktreePath} does not exist`);
  }
  let worktreeTop: string;
  let head: string;
  try {
    worktreeTop = (await runGit(["rev-parse", "--show-toplevel"], proposal.worktreePath)).stdout.trim();
    head = (await runGit(["rev-parse", "HEAD"], proposal.worktreePath)).stdout.trim();
  } catch (err) {
    return refuse("worktree_mismatch", `worktree is not usable: ${errorMessage(err)}`);
  }
  if (!(await samePath(worktreeTop, proposal.worktreePath))) {
    return refuse("worktree_mismatch", "worktree path is not the top of its own worktree");
  }
  if (await samePath(worktreeTop, proposal.repoRoot)) {
    return refuse("worktree_mismatch", "apply never targets the caller's own repository tree");
  }
  if (head !== proposal.baseCommit) {
    return refuse(
      "worktree_mismatch",
      `worktree HEAD ${head} does not match the proposal base commit ${proposal.baseCommit}`,
    );
  }

  const check = await runGitWithInput(
    ["apply", "--check", "--whitespace=nowarn", "-"],
    proposal.worktreePath,
    proposal.patch,
  );
  if (check.code !== 0) {
    return refuse(
      "git_apply_check_failed",
      `patch does not apply cleanly: ${check.stderr.trim().slice(0, 200)}`,
    );
  }

  let receipt: CanonicalReceipt | null = null;
  if (options.signer) {
    try {
      receipt = emitHealReceipt(
        buildHealAppliedReceiptPayload(proposal, approval),
        options.signer,
        HEAL_APPLIED_RECEIPT_KIND,
        options.issuance,
      );
    } catch (err) {
      return refuse("receipt_failed", `could not sign heal.applied: ${errorMessage(err)}`);
    }
  }

  const applied = await runGitWithInput(
    ["apply", "--whitespace=nowarn", "-"],
    proposal.worktreePath,
    proposal.patch,
  );
  if (applied.code !== 0) {
    return refuse(
      "git_apply_failed",
      `git apply failed: ${applied.stderr.trim().slice(0, 200)}`,
    );
  }

  await audit(
    "appsec_heal.applied",
    `applied ${proposal.id} (${proposal.ruleId}) approved by ${approval.decision?.decidedBy ?? "unknown"}`,
    {
      ruleId: proposal.ruleId,
      files: proposal.changedFiles,
      approvalId: approval.id,
      applied: true,
    },
  );

  return {
    ok: true,
    applied: true,
    proposalId: proposal.id,
    patchSha256: proposal.patchSha256,
    worktreePath: proposal.worktreePath,
    approvalId: approval.id,
    receipt,
  };
}

/** Auto-push is intentionally unsupported. Kept as an explicit refusal API. */
export function pushHeal(): { pushed: false; reason: string } {
  return { pushed: false, reason: APPSEC_HEAL_PUSH_REFUSAL };
}

// ---------------------------------------------------------------------------
// Canonical receipts
// ---------------------------------------------------------------------------

/** Deterministic payload for the `heal.proposed` event. */
export function buildHealProposedReceiptPayload(
  proposal: HealProposal,
): Record<string, unknown> {
  return {
    source_schema: APPSEC_HEAL_PROPOSAL_SCHEMA,
    event: "proposed",
    proposal_id: proposal.id,
    proposal_digest: proposal.proposalDigest,
    finding_id: proposal.findingId,
    finding_digest: proposal.findingDigest,
    probe: proposal.probe,
    rule_id: proposal.ruleId,
    patch_sha256: proposal.patchSha256,
    base_commit: proposal.baseCommit,
    changed_files: [...proposal.changedFiles],
    verification: {
      status: proposal.verification.status,
      before_exit_code: proposal.verification.before.exitCode,
      after_exit_code: proposal.verification.after.exitCode,
    },
  };
}

/** Deterministic payload for the `heal.applied` event. */
export function buildHealAppliedReceiptPayload(
  proposal: HealProposal,
  approval: ApprovalRecord,
): Record<string, unknown> {
  return {
    ...buildHealProposedReceiptPayload(proposal),
    event: "applied",
    applied: true,
    approval_id: approval.id,
    approval_receipt_ref: approval.receiptRef,
  };
}

/** Sign one heal receipt through the shared `dirgha.receipt/v1` path. */
export function emitHealReceipt(
  payload: Record<string, unknown>,
  signer: HealReceiptSigner,
  kind: string,
  issuance: HealReceiptIssuance = {},
): CanonicalReceipt {
  return signReceipt(payload, signer.privateKey, {
    keyId: signer.keyId,
    kind,
    ...(issuance.issuedAt !== undefined ? { issuedAt: issuance.issuedAt } : {}),
    ...(issuance.nonce !== undefined ? { nonce: issuance.nonce } : {}),
  });
}

export interface HealReceiptVerifyOptions extends ReceiptVerifyOptions {
  /** Bind the receipt payload to this proposal. */
  proposal?: HealProposal;
  /** Present for an applied receipt; binds the approval. */
  approval?: ApprovalRecord;
}

const HEAL_RECEIPT_KINDS: readonly string[] = [
  HEAL_PROPOSED_RECEIPT_KIND,
  HEAL_APPLIED_RECEIPT_KIND,
];

/**
 * Offline-verify a heal receipt. Supplying `proposal` (and `approval` for an
 * applied receipt) binds the payload to those exact bytes; a valid receipt
 * for another proposal fails `expected_mismatch`.
 */
export function verifyHealReceipt(
  receipt: unknown,
  options: HealReceiptVerifyOptions = {},
): ReceiptVerification {
  const { proposal, approval, ...receiptOptions } = options;
  let expected = receiptOptions.expected;
  if (proposal) {
    const bound = approval
      ? buildHealAppliedReceiptPayload(proposal, approval)
      : buildHealProposedReceiptPayload(proposal);
    expected = { ...(expected ?? {}), ...bound };
  }
  const result = verifyReceipt(receipt, {
    ...receiptOptions,
    ...(expected !== undefined ? { expected } : {}),
  });
  if (!result.ok) return result;
  const kind = (receipt as { kind?: unknown }).kind;
  if (typeof kind !== "string" || !HEAL_RECEIPT_KINDS.includes(kind)) {
    return { ...result, ok: false, reason: "unexpected_kind", state: "failed" };
  }
  return result;
}
