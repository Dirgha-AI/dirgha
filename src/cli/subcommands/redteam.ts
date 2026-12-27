/**
 * `dirgha redteam` — the offline RedTeam self-audit surface.
 *
 * Actions:
 *   catalog [--json]                 Attack-class coverage from the live catalog.
 *   self-audit [--corpus=<ids>] [--out=<file>] [--baseline=<file>]
 *              [--no-self-test] [--json]
 *                                    Run the same offline scorer the nightly
 *                                    workflow runs, then print PASS/FAIL and
 *                                    counts. --no-self-test skips the scorer's
 *                                    own baseline self-tests.
 *   campaign [--out=<dir>] [--json]  Run the v1 AppSec fixture campaign through
 *                                    the real orchestrator, then verify the
 *                                    chained campaign receipts offline.
 *   verify <dir> [--at=<iso>] [--json]
 *                                    Verify a campaign artifact offline
 *                                    (PASS/FAIL).
 *   archive <list|verify|record|rollback> <dir> [options]
 *                                    Inspect, verify, or append to a
 *                                    self-modification archive offline.
 *
 * Every action is offline: no network, no model, no browser. The campaign is
 * the loopback AppSec fixture only. Printed output carries no timestamps or
 * file contents, and campaign verification uses a deterministic fixture key,
 * never a Dirgha identity key.
 *
 * Exit codes: 0 success / PASS, 1 failure / FAIL, 2 usage.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stdout, stderr } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { parseFlags } from "../flags.js";
import {
  buildCoverageReport,
  renderCoverageJson,
  type CoverageReport,
} from "../../redteam/catalog.js";
import {
  CAMPAIGN_STATE_FILE,
  verifyCampaignArtifact,
  type CampaignArtifactVerification,
  type CampaignStageId,
  type CampaignStageStatus,
} from "../../redteam/campaign.js";
import { runAppSecFixtureCampaign } from "../../redteam/fixture-campaign.js";
import {
  createRedTeamScope,
  signRedTeamScope,
  type SignedRedTeamScope,
} from "../../redteam/scope.js";
import {
  TrustStore,
  toPrivateKeyObject,
  toPublicKeyObject,
} from "../../receipts/index.js";
import {
  readArchive,
  recordAcceptedUpgrade,
  recordRollback,
  verifyArchive,
  type ArchiveApprovalEvidenceInput,
  type ArchiveEntryKind,
  type ArchiveMeasurementContext,
  type ArchiveMetrics,
  type ArchiveRollbackReference,
  type ArchiveVerification,
  type RecordArchiveResult,
} from "../../redteam/archive.js";
import { startFixtureApi } from "../../appsec/index.js";

const EXIT_OK = 0;
const EXIT_FAIL = 1;
const EXIT_USAGE = 2;

const ACTIONS = ["catalog", "self-audit", "campaign", "verify", "archive"] as const;
const ARCHIVE_ACTIONS = ["list", "verify", "record", "rollback"] as const;

/**
 * The v1 fixture campaign is a deterministic simulation, so its clock is
 * fixed. This makes the printed stage results and the artifact digests
 * reproducible, and lets `verify` re-check an artifact at the same instant.
 */
const FIXTURE_CLOCK_ISO = "2026-01-01T00:00:00Z";
const FIXTURE_ISSUED_AT = "2025-12-31T23:00:00Z";
const FIXTURE_EXPIRES_AT = "2026-01-01T01:00:00Z";
const FIXTURE_KEY_ID = "dirgha-redteam-fixture-cli";

/**
 * Fixture-only signing key: derived from a fixed label, so an operator can
 * re-verify the artifact this command writes without a key file. It is not a
 * Dirgha identity key and must never be used outside the loopback fixture.
 */
const FIXTURE_SEED = createHash("sha256")
  .update("dirgha.redteam.cli.fixture-key.v1")
  .digest();
const FIXTURE_PRIVATE_KEY = toPrivateKeyObject(FIXTURE_SEED);
const FIXTURE_PUBLIC_KEY = toPublicKeyObject(FIXTURE_PRIVATE_KEY);

const SELF_AUDIT_SCRIPT = "scripts/redteam-selfaudit.mjs";
const SELF_AUDIT_TEST = "scripts/__tests__/redteam-selfaudit.test.mjs";
const BASELINE_PATH = "docs/validation/redteam-selfaudit-baseline.json";

interface SelfAuditCorpus {
  id: string;
  title: string;
  path: string;
  filter: string | null;
  capabilities?: readonly string[];
}

interface SelfAuditEntry {
  id: string;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  gate: { pass: boolean; reasons: string[] };
}

interface SelfAuditPayload {
  corpora: SelfAuditEntry[];
  totals: { tests: number; passed: number; failed: number; skipped: number };
  pass: boolean;
  failureReasons: string[];
}

interface SelfAuditModule {
  CORPORA: readonly SelfAuditCorpus[];
  runSelfAudit(options: {
    repoRoot?: string;
    corpora?: readonly SelfAuditCorpus[];
    baselinePath?: string;
    outPath?: string;
  }): Promise<{ payload: SelfAuditPayload; outPath: string }>;
}

interface SelfAuditResult {
  pass: boolean;
  corpora: Array<{
    id: string;
    total: number;
    passed: number;
    failed: number;
    skipped: number;
    gate: boolean;
  }>;
  totals: { tests: number; passed: number; failed: number; skipped: number };
  failureReasons: string[];
}

interface CampaignStageSummary {
  stage: CampaignStageId;
  status: CampaignStageStatus;
}

function printHelp(): void {
  stdout.write(`Usage: dirgha redteam <action> [options]

Offline RedTeam self-audit over the shipped security corpora.

Actions:
  catalog [--json]
        Print the attack-class coverage summary from the live catalog.
        --json prints the full, deterministic coverage report.
  self-audit [--corpus=<id[,id]>] [--out=<file>] [--baseline=<file>]
             [--no-self-test] [--json]
        Score the offline corpora against the committed floors, as the
        nightly workflow does. --corpus restricts the run to named corpora
        and scores them against their committed floors. --out writes the
        trend artifact (default: .dirgha/redteam/self-audit.json).
  campaign [--out=<dir>] [--json]
        Run the v1 AppSec fixture campaign (find -> prove -> gate -> attack
        -> heal -> re-attack -> learn) on loopback, then verify the chained
        campaign receipts offline. Default output:
        .dirgha/redteam/campaign. Refuses to reuse a non-empty artifact dir.
  verify <dir> [--at=<iso>] [--json]
        Verify a campaign artifact written by this command: signed scope,
        every receipt signature, the digest chain and state/head agreement.
  archive <list|verify|record|rollback> <dir> [options]
        Operate on a self-modification archive (archive.jsonl plus
        archive.head.json) offline:
        list <dir> [--json]
              Print entry metadata only (sequence, id, event, kind, status,
              effective status, score, delta); never entry text or approvals.
        verify <dir> [--key=<public-key.pem>]
               [--trust-store=<store.json>] [--expected-count=<n>]
               [--expected-head=<sha256>] [--json]
              Verify every signature, chain link, approval binding, rollback
              reference, head anchor and computed score offline. Trust comes
              from --key (pinned Ed25519 public key PEM) or --trust-store
              (dirgha.trust-store/v1 JSON), matching 'dirgha receipt verify';
              without either it fails closed with trust_store_required.
        record <dir> --input=<entry.json>
               --signing-key=<private-key.pem> --key-id=<id>
               [--trust-store=<store.json>] [--at=<iso>]
               [--nonce=<hex>] [--json]
              Append an accepted upgrade from a complete entry spec. The spec
              must include pre-minted approval evidence bound to patchSha256
              and a rollback reference; this command never mints approvals.
        rollback <dir> --entry=<entry-id> --input=<rollback.json>
               --signing-key=<private-key.pem> --key-id=<id>
               [--trust-store=<store.json>] [--at=<iso>]
               [--nonce=<hex>] [--json]
              Append a rollback event for an accepted upgrade.

Notes:
  Everything runs offline: no network, no model, no browser. The campaign
  uses the in-repo AppSec loopback fixture and a deterministic fixture key,
  not a Dirgha identity key. Verify errors name a reason; no file contents
  are printed. Archive record/rollback read a private key from a file,
  never print key or spec contents, and require complete approval evidence
  (mint S2 tickets beforehand with createArchiveApprovalTicket or the S2
  tooling). Archives are typically signed by one key; for multi-key or
  revoked-key archives pass --trust-store to both verify and append.

Exit codes: 0 success / PASS · 1 failure / FAIL · 2 usage.
`);
}

function stringFlag(
  flags: Record<string, string | boolean>,
  name: string,
): string | undefined {
  const value = flags[name];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function findRepoRoot(start: string): string | undefined {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, "package.json")) && existsSync(join(dir, SELF_AUDIT_SCRIPT))) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function fixtureSourcePath(repoRoot: string | undefined): string | undefined {
  const candidates = [
    ...(repoRoot !== undefined ? [join(repoRoot, "src/appsec/fixture-api.ts")] : []),
    join(process.cwd(), "src/appsec/fixture-api.ts"),
    fileURLToPath(new URL("../../appsec/fixture-api.ts", import.meta.url)),
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

function fixtureNonce(seq: number): string {
  return createHash("sha256").update(`dirgha.redteam.cli.nonce.v1:${seq}`).digest("hex").slice(0, 32);
}

function signedFixtureScope(origin: string): SignedRedTeamScope {
  const scope = createRedTeamScope({
    issuedAt: FIXTURE_ISSUED_AT,
    expiresAt: FIXTURE_EXPIRES_AT,
    caps: { iterations: 64, spend_usd: 5 },
    targets: [
      { kind: "loopback_url", origin },
      { kind: "sandbox_fixture", id: "appsec-fixture-api" },
    ],
  });
  return signRedTeamScope(scope, FIXTURE_PRIVATE_KEY, {
    keyId: FIXTURE_KEY_ID,
    nonce: fixtureNonce(0),
    issuedAt: FIXTURE_ISSUED_AT,
  });
}

/* ------------------------------------------------------------------ *
 * catalog
 * ------------------------------------------------------------------ */

function renderCatalog(report: CoverageReport): string {
  const lines: string[] = [];
  lines.push(
    `Attack-class coverage: ${report.summary.covered}/${report.summary.total} covered, ` +
      `${report.summary.partial} partial, ${report.summary.none} none`,
  );
  for (const entry of report.classes) {
    const claims = entry.verified.length;
    const rejected = entry.rejected.length;
    const suffix = rejected > 0 ? `, ${rejected} rejected claim(s)` : "";
    lines.push(
      `  ${entry.status.padEnd(7)} ${entry.id} — ${claims} verified claim(s)${suffix}`,
    );
  }
  lines.push(`Suites registered: ${report.suites.length}`);
  lines.push(
    `Note: ${report.mappingNote}`,
  );
  return `${lines.join("\n")}\n`;
}

function runCatalog(flags: Record<string, string | boolean>): number {
  const report = buildCoverageReport();
  if (flags.json === true) {
    stdout.write(renderCoverageJson(report));
  } else {
    stdout.write(renderCatalog(report));
  }
  return EXIT_OK;
}

/* ------------------------------------------------------------------ *
 * self-audit
 * ------------------------------------------------------------------ */

function runNodeTest(repoRoot: string): { ok: boolean; code: number } {
  try {
    execFileSync(process.execPath, ["--test", join(repoRoot, SELF_AUDIT_TEST)], {
      cwd: repoRoot,
      stdio: "ignore",
      timeout: 120_000,
    });
    return { ok: true, code: 0 };
  } catch (err) {
    const code =
      typeof err === "object" && err !== null && "status" in err && typeof err.status === "number"
        ? err.status
        : 1;
    return { ok: false, code };
  }
}

function filterBaseline(
  baselinePath: string,
  selected: readonly SelfAuditCorpus[],
): string {
  const raw = JSON.parse(readFileSync(baselinePath, "utf8")) as {
    corpora?: Record<string, unknown>;
  };
  const corpora: Record<string, unknown> = {};
  for (const corpus of selected) {
    const entry = raw.corpora?.[corpus.id];
    if (entry === undefined) {
      throw new Error(`baseline missing corpus: ${corpus.id}`);
    }
    corpora[corpus.id] = entry;
  }
  const outPath = join(dirname(baselinePath), `.redteam-cli-baseline-${process.pid}.json`);
  writeFileSync(outPath, `${JSON.stringify({ ...raw, corpora }, null, 2)}\n`, { mode: 0o600 });
  return outPath;
}

async function runSelfAuditAction(
  argv: string[],
  ctx: SubcommandCtx,
): Promise<number> {
  const { flags } = parseFlags(argv);
  const repoRoot = findRepoRoot(ctx.cwd) ?? findRepoRoot(fileURLToPath(new URL("../../../", import.meta.url)));
  if (repoRoot === undefined) {
    stderr.write("Cannot locate the repository root (scripts/redteam-selfaudit.mjs).\n");
    return EXIT_FAIL;
  }
  const scriptPath = join(repoRoot, SELF_AUDIT_SCRIPT);
  if (!existsSync(scriptPath)) {
    stderr.write(`Self-audit entrypoint not found: ${SELF_AUDIT_SCRIPT}\n`);
    return EXIT_FAIL;
  }

  const module = (await import(pathToFileURL(scriptPath).href)) as SelfAuditModule;
  const known = module.CORPORA;
  const requested = stringFlag(flags, "corpus");
  const ids = requested === undefined ? [] : requested.split(",").map((id) => id.trim()).filter(Boolean);
  const unknown = ids.filter((id) => !known.some((corpus) => corpus.id === id));
  if (unknown.length > 0) {
    stderr.write(
      `Unknown corpus: ${unknown.join(", ")}. Choose from: ${known.map((c) => c.id).join(", ")}\n`,
    );
    return EXIT_USAGE;
  }
  const selected = ids.length > 0 ? known.filter((corpus) => ids.includes(corpus.id)) : known;

  const baselineFlag = stringFlag(flags, "baseline");
  const baselinePath =
    baselineFlag !== undefined ? resolve(ctx.cwd, baselineFlag) : join(repoRoot, BASELINE_PATH);
  if (!existsSync(baselinePath)) {
    stderr.write(`Baseline not found: ${baselineFlag ?? BASELINE_PATH}\n`);
    return EXIT_FAIL;
  }

  let derivedBaseline: string | undefined;
  let auditBaseline = baselinePath;
  if (ids.length > 0) {
    try {
      derivedBaseline = filterBaseline(baselinePath, selected);
      auditBaseline = derivedBaseline;
    } catch (err) {
      stderr.write(`Cannot score the selected corpora: ${err instanceof Error ? err.message : String(err)}\n`);
      return EXIT_FAIL;
    }
  }

  const outFlag = stringFlag(flags, "out");
  const outPath =
    outFlag !== undefined
      ? resolve(ctx.cwd, outFlag)
      : join(repoRoot, ".dirgha", "redteam", "self-audit.json");

  let selfTest: { ok: boolean; code: number } | undefined;
  if (flags["no-self-test"] !== true) selfTest = runNodeTest(repoRoot);

  let payload: SelfAuditPayload;
  try {
    ({ payload } = await module.runSelfAudit({
      repoRoot,
      corpora: selected,
      baselinePath: auditBaseline,
      outPath,
    }));
  } catch (err) {
    stderr.write(`Self-audit failed to run: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT_FAIL;
  } finally {
    if (derivedBaseline !== undefined) {
      rmSync(derivedBaseline, { force: true });
    }
  }

  const result: SelfAuditResult = {
    pass: payload.pass && (selfTest === undefined || selfTest.ok),
    corpora: payload.corpora.map((entry) => ({
      id: entry.id,
      total: entry.total,
      passed: entry.passed,
      failed: entry.failed,
      skipped: entry.skipped,
      gate: entry.gate.pass,
    })),
    totals: payload.totals,
    failureReasons: [
      ...(selfTest !== undefined && !selfTest.ok
        ? [`baseline self-tests failed (exit ${selfTest.code})`]
        : []),
      ...payload.failureReasons,
    ],
  };

  if (flags.json === true) {
    stdout.write(
      `${JSON.stringify(
        {
          schema: "dirgha.redteam.cli.self-audit.v1",
          action: "self-audit",
          pass: result.pass,
          corpora: result.corpora,
          totals: result.totals,
          failureReasons: result.failureReasons,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    stdout.write(
      `Red-team self-audit: ${result.pass ? "PASS" : "FAIL"}\n`,
    );
    for (const corpus of result.corpora) {
      stdout.write(
        `  ${corpus.gate ? "PASS" : "FAIL"} ${corpus.id}: ` +
          `${corpus.passed}/${corpus.total} passed, ${corpus.failed} failed, ${corpus.skipped} skipped\n`,
      );
    }
    stdout.write(
      `Totals: ${result.totals.passed}/${result.totals.tests} passed, ` +
        `${result.totals.failed} failed, ${result.totals.skipped} skipped\n`,
    );
    if (selfTest !== undefined) {
      stdout.write(`Baseline self-tests: ${selfTest.ok ? "PASS" : "FAIL"}\n`);
    }
    for (const reason of result.failureReasons) stdout.write(`  reason: ${reason}\n`);
  }
  return result.pass ? EXIT_OK : EXIT_FAIL;
}

/* ------------------------------------------------------------------ *
 * campaign
 * ------------------------------------------------------------------ */

function git(args: string[], cwd: string): void {
  execFileSync("git", args, {
    cwd,
    stdio: "ignore",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
}

/** A minimal git repo carrying the vulnerable fixture, for heal worktrees. */
function seedFixtureRepo(outDir: string, sourcePath: string): string {
  const repo = join(outDir, "fixture-repo");
  mkdirSync(join(repo, "src", "appsec"), { recursive: true });
  writeFileSync(join(repo, "src/appsec/fixture-api.ts"), readFileSync(sourcePath, "utf8"));
  writeFileSync(join(repo, "package.json"), `${JSON.stringify({ type: "module" })}\n`);
  git(["init", "-q"], repo);
  git(["config", "user.email", "redteam@example.test"], repo);
  git(["config", "user.name", "Dirgha RedTeam Fixture"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
  git(["add", "."], repo);
  git(["commit", "-q", "-m", "fixture: seed vulnerable app"], repo);
  return repo;
}

function readStages(outDir: string): CampaignStageSummary[] {
  const raw = JSON.parse(readFileSync(join(outDir, CAMPAIGN_STATE_FILE), "utf8")) as {
    stages?: Array<{ stage?: unknown; status?: unknown }>;
  };
  return (raw.stages ?? []).flatMap((record) =>
    typeof record.stage === "string" && typeof record.status === "string"
      ? [{ stage: record.stage as CampaignStageId, status: record.status as CampaignStageStatus }]
      : [],
  );
}

async function runCampaignAction(
  argv: string[],
  ctx: SubcommandCtx,
): Promise<number> {
  const { flags } = parseFlags(argv);
  const repoRoot = findRepoRoot(ctx.cwd);
  const source = fixtureSourcePath(repoRoot);
  if (source === undefined) {
    stderr.write("Cannot locate the AppSec fixture source (src/appsec/fixture-api.ts).\n");
    return EXIT_FAIL;
  }

  const outFlag = stringFlag(flags, "out");
  const outDir =
    outFlag !== undefined
      ? resolve(ctx.cwd, outFlag)
      : join(ctx.cwd, ".dirgha", "redteam", "campaign");
  if (existsSync(join(outDir, CAMPAIGN_STATE_FILE))) {
    stderr.write(
      `Campaign artifact already exists at ${outDir}; pass --out=<new-dir> instead of appending.\n`,
    );
    return EXIT_FAIL;
  }

  let fixture: Awaited<ReturnType<typeof startFixtureApi>> | undefined;
  let stageSummaries: CampaignStageSummary[] = [];
  try {
    mkdirSync(outDir, { recursive: true, mode: 0o700 });
    const repoPath = seedFixtureRepo(outDir, source);
    fixture = await startFixtureApi();
    const result = await runAppSecFixtureCampaign({
      campaignId: "appsec-fixture-campaign",
      target: fixture.url,
      signedScope: signedFixtureScope(fixture.url),
      signer: { privateKey: FIXTURE_PRIVATE_KEY, keyId: FIXTURE_KEY_ID },
      outputDir: outDir,
      scopeVerification: { publicKey: FIXTURE_PUBLIC_KEY },
      repoPath,
      worktreeRoot: join(outDir, "heal-worktrees"),
      now: () => new Date(FIXTURE_CLOCK_ISO),
      nonce: fixtureNonce,
    });
    stageSummaries = result.ok || result.refused ? [] : readStages(outDir);
    if (!result.ok) {
      stderr.write(
        `Campaign ${result.refused ? "refused" : "failed"}: ${result.reason}\n`,
      );
      if (!result.refused) {
        try {
          stageSummaries = readStages(outDir);
        } catch {
          /* state may be unreadable after a failure */
        }
      }
      return EXIT_FAIL;
    }
  } catch (err) {
    stderr.write(`Campaign failed to run: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT_FAIL;
  } finally {
    if (fixture !== undefined) await fixture.close();
  }

  let verification: CampaignArtifactVerification;
  try {
    verification = await verifyCampaignArtifact(outDir, {
      publicKey: FIXTURE_PUBLIC_KEY,
      now: new Date(FIXTURE_CLOCK_ISO),
    });
    stageSummaries = readStages(outDir);
  } catch (err) {
    stderr.write(`Campaign verification failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT_FAIL;
  }

  if (flags.json === true) {
    stdout.write(
      `${JSON.stringify(
        {
          schema: "dirgha.redteam.cli.campaign.v1",
          action: "campaign",
          campaignId: verification.campaignId,
          status: verification.status,
          stages: stageSummaries,
          receipts: verification.receipts,
          headReceiptSha256: verification.headReceiptSha256,
          verification: { pass: verification.ok, errors: verification.errors },
          pass: verification.ok && verification.status === "completed",
        },
        null,
        2,
      )}\n`,
    );
  } else {
    stdout.write(`Campaign: ${verification.campaignId ?? "unknown"}\n`);
    for (const stage of stageSummaries) {
      stdout.write(`  ${stage.stage}: ${stage.status}\n`);
    }
    stdout.write(
      `Receipts: ${verification.receipts}, head: ${verification.headReceiptSha256 ?? "none"}\n`,
    );
    stdout.write(
      `Verification: ${verification.ok ? "PASS" : "FAIL"} ` +
        "(signed scope, receipt signatures, digest chain, state/head)\n",
    );
    for (const error of verification.errors) stdout.write(`  reason: ${error}\n`);
  }
  return verification.ok && verification.status === "completed" ? EXIT_OK : EXIT_FAIL;
}

/* ------------------------------------------------------------------ *
 * verify
 * ------------------------------------------------------------------ */

async function runVerifyAction(
  argv: string[],
  ctx: SubcommandCtx,
): Promise<number> {
  const { flags, positionals } = parseFlags(argv);
  const target = positionals[0];
  if (target === undefined) {
    stderr.write("Usage: dirgha redteam verify <campaign-dir> [--at=<iso>] [--json]\n");
    return EXIT_USAGE;
  }
  const dir = resolve(ctx.cwd, target);
  if (!existsSync(dir)) {
    stderr.write(`Campaign artifact not found: ${target}\n`);
    return EXIT_FAIL;
  }
  const atFlag = stringFlag(flags, "at");
  const now = atFlag === undefined ? new Date(FIXTURE_CLOCK_ISO) : new Date(atFlag);
  if (Number.isNaN(now.getTime())) {
    stderr.write(`Invalid --at timestamp: ${atFlag}\n`);
    return EXIT_USAGE;
  }
  let verification: CampaignArtifactVerification;
  try {
    verification = await verifyCampaignArtifact(dir, {
      publicKey: FIXTURE_PUBLIC_KEY,
      now,
    });
  } catch (err) {
    stderr.write(`Verification failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT_FAIL;
  }

  if (flags.json === true) {
    stdout.write(
      `${JSON.stringify(
        {
          schema: "dirgha.redteam.cli.verify.v1",
          action: "verify",
          campaignId: verification.campaignId,
          status: verification.status,
          stages: verification.stages,
          receipts: verification.receipts,
          headReceiptSha256: verification.headReceiptSha256,
          pass: verification.ok,
          errors: verification.errors,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    stdout.write(`Campaign verify: ${verification.ok ? "PASS" : "FAIL"}\n`);
    stdout.write(
      `Receipts: ${verification.receipts}, stages: ${verification.stages.length}\n`,
    );
    for (const error of verification.errors) stdout.write(`  reason: ${error}\n`);
  }
  return verification.ok ? EXIT_OK : EXIT_FAIL;
}

/* ------------------------------------------------------------------ *
 * archive
 * ------------------------------------------------------------------ */

interface ArchiveFlagValue {
  present: boolean;
  value?: string;
}

function archiveFlag(
  flags: Record<string, string | boolean>,
  name: string,
): ArchiveFlagValue {
  if (flags[name] === undefined) return { present: false };
  const raw = flags[name];
  return {
    present: true,
    ...(typeof raw === "string" && raw.trim().length > 0
      ? { value: raw.trim() }
      : {}),
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface ArchiveSummaryEntry {
  sequence: number;
  entryId: string;
  event: string;
  kind: string;
  status: string;
  effectiveStatus: string;
  score: number;
  scoreDelta: number;
  referenceEntryId: string | null;
  rollbackOf: string | null;
  rollbackEntryId?: string;
  entryHash: string;
  patchSha256: string;
}

function summarizeArchiveEntry(
  record: Awaited<ReturnType<typeof readArchive>>["records"][number],
): ArchiveSummaryEntry {
  return {
    sequence: record.entry.sequence,
    entryId: record.entry.entryId,
    event: record.entry.event,
    kind: record.entry.kind,
    status: record.entry.status,
    effectiveStatus: record.effectiveStatus,
    score: record.entry.score,
    scoreDelta: record.entry.scoreDelta,
    referenceEntryId: record.entry.referenceEntryId,
    rollbackOf: record.entry.rollbackOf,
    ...(record.rollbackEntryId !== undefined
      ? { rollbackEntryId: record.rollbackEntryId }
      : {}),
    entryHash: record.entryHash,
    patchSha256: record.entry.patchSha256,
  };
}

async function runArchiveList(
  dirArg: string,
  flags: Record<string, string | boolean>,
  ctx: SubcommandCtx,
): Promise<number> {
  const dir = resolve(ctx.cwd, dirArg);
  const read = await readArchive(dir);
  const entries = read.records.map(summarizeArchiveEntry);
  if (flags.json === true) {
    stdout.write(
      `${JSON.stringify(
        {
          schema: "dirgha.redteam.cli.archive.list.v1",
          action: "archive",
          command: "list",
          pass: read.ok,
          ok: read.ok,
          reason: read.reason,
          count: entries.length,
          headEntryHash: read.headEntryHash,
          entries,
          errors: read.errors,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    stdout.write(`Archive list: ${read.ok ? "PASS" : "FAIL"}\n`);
    stdout.write(`Entries: ${entries.length}\n`);
    stdout.write(`Head: ${read.headEntryHash ?? "none"}\n`);
    for (const entry of entries) {
      const rollback = entry.rollbackOf === null ? "" : ` rollbackOf=${entry.rollbackOf}`;
      const reference =
        entry.referenceEntryId === null ? "baseline" : entry.referenceEntryId;
      stdout.write(
        `  [${entry.sequence}] ${entry.entryId} event=${entry.event} ` +
          `kind=${entry.kind} status=${entry.status} ` +
          `effective=${entry.effectiveStatus} score=${entry.score} ` +
          `delta=${entry.scoreDelta} reference=${reference}${rollback}\n`,
      );
    }
    for (const error of read.errors) stdout.write(`  reason: ${error}\n`);
  }
  return read.ok ? EXIT_OK : EXIT_FAIL;
}

interface ArchiveVerifyOutput {
  ok: boolean;
  reason: string;
  entries: number;
  verifiedEntries: number;
  headEntryHash: string | null;
  errors: string[];
}

function writeArchiveVerifyOutput(
  result: ArchiveVerifyOutput,
  trust: string,
  expectedEntries: number | null,
  expectedHeadHash: string | null,
  json: boolean,
): void {
  if (json) {
    stdout.write(
      `${JSON.stringify(
        {
          schema: "dirgha.redteam.cli.archive.verify.v1",
          action: "archive",
          command: "verify",
          pass: result.ok,
          ok: result.ok,
          reason: result.reason,
          entries: result.entries,
          verifiedEntries: result.verifiedEntries,
          headEntryHash: result.headEntryHash,
          trust,
          expectedEntries,
          expectedHeadHash,
          errors: result.errors,
        },
        null,
        2,
      )}\n`,
    );
    return;
  }
  stdout.write(`Archive verify: ${result.ok ? "PASS" : "FAIL"}\n`);
  stdout.write(
    `Entries: ${result.entries}, verified: ${result.verifiedEntries}\n`,
  );
  stdout.write(`Head: ${result.headEntryHash ?? "none"}\n`);
  stdout.write(`Trust: ${trust}\n`);
  stdout.write(`Reason: ${result.reason}\n`);
  for (const error of result.errors) stdout.write(`  reason: ${error}\n`);
}

async function runArchiveVerify(
  dirArg: string,
  flags: Record<string, string | boolean>,
  ctx: SubcommandCtx,
): Promise<number> {
  const keyFlag = archiveFlag(flags, "key");
  const trustStoreFlag = archiveFlag(flags, "trust-store");
  const expectedCountFlag = archiveFlag(flags, "expected-count");
  const expectedHeadFlag = archiveFlag(flags, "expected-head");

  if (keyFlag.present && keyFlag.value === undefined) {
    stderr.write("--key requires a public key path\n");
    return EXIT_USAGE;
  }
  if (trustStoreFlag.present && trustStoreFlag.value === undefined) {
    stderr.write("--trust-store requires a trust store path\n");
    return EXIT_USAGE;
  }

  let expectedEntries: number | undefined;
  if (expectedCountFlag.present) {
    if (
      expectedCountFlag.value === undefined ||
      !/^\d+$/.test(expectedCountFlag.value) ||
      !Number.isSafeInteger(Number(expectedCountFlag.value))
    ) {
      stderr.write("--expected-count must be a non-negative integer\n");
      return EXIT_USAGE;
    }
    expectedEntries = Number(expectedCountFlag.value);
  }
  let expectedHeadHash: string | undefined;
  if (expectedHeadFlag.present) {
    if (
      expectedHeadFlag.value === undefined ||
      !/^[0-9a-f]{64}$/.test(expectedHeadFlag.value)
    ) {
      stderr.write("--expected-head must be 64 lowercase hex characters\n");
      return EXIT_USAGE;
    }
    expectedHeadHash = expectedHeadFlag.value;
  }
  const trustParts: string[] = [];
  let publicKey: string | undefined;
  let keyResolver: ReturnType<TrustStore["resolver"]> | undefined;
  if (keyFlag.value !== undefined) {
    try {
      publicKey = readFileSync(resolve(ctx.cwd, keyFlag.value), "utf8");
      trustParts.push("key");
    } catch {
      writeArchiveVerifyOutput(
        {
          ok: false,
          reason: "archive_key_read_failed",
          entries: 0,
          verifiedEntries: 0,
          headEntryHash: null,
          errors: ["archive_key_read_failed"],
        },
        "key",
        expectedEntries ?? null,
        expectedHeadHash ?? null,
        flags.json === true,
      );
      return EXIT_FAIL;
    }
  }
  if (trustStoreFlag.value !== undefined) {
    try {
      const storeText = readFileSync(resolve(ctx.cwd, trustStoreFlag.value), "utf8");
      keyResolver = TrustStore.fromJSON(storeText).resolver();
      trustParts.push("trust-store");
    } catch {
      writeArchiveVerifyOutput(
        {
          ok: false,
          reason: "archive_trust_store_invalid",
          entries: 0,
          verifiedEntries: 0,
          headEntryHash: null,
          errors: ["archive_trust_store_invalid"],
        },
        "trust-store",
        expectedEntries ?? null,
        expectedHeadHash ?? null,
        flags.json === true,
      );
      return EXIT_FAIL;
    }
  }
  const trust = trustParts.length === 0 ? "none" : trustParts.join("+");

  const dir = resolve(ctx.cwd, dirArg);
  let verification: ArchiveVerification;
  try {
    verification = await verifyArchive(dir, {
      ...(publicKey !== undefined ? { publicKey } : {}),
      ...(keyResolver !== undefined ? { keyResolver } : {}),
      ...(expectedEntries !== undefined ? { expectedEntries } : {}),
      ...(expectedHeadHash !== undefined ? { expectedHeadHash } : {}),
    });
  } catch (err) {
    const reason = `archive_verify_failed:${
      err instanceof Error ? err.message : String(err)
    }`;
    writeArchiveVerifyOutput(
      {
        ok: false,
        reason,
        entries: 0,
        verifiedEntries: 0,
        headEntryHash: null,
        errors: [reason],
      },
      trust,
      expectedEntries ?? null,
      expectedHeadHash ?? null,
      flags.json === true,
    );
    return EXIT_FAIL;
  }
  writeArchiveVerifyOutput(
    verification,
    trust,
    expectedEntries ?? null,
    expectedHeadHash ?? null,
    flags.json === true,
  );
  return verification.ok ? EXIT_OK : EXIT_FAIL;
}

function readArchiveFlagFile(
  path: string,
  cwd: string,
): { ok: true; text: string } | { ok: false } {
  try {
    return { ok: true, text: readFileSync(resolve(cwd, path), "utf8") };
  } catch {
    return { ok: false };
  }
}

function writeArchiveWriteOutput(
  command: "record" | "rollback",
  result: RecordArchiveResult,
  json: boolean,
): void {
  if (!result.ok) {
    if (json) {
      stdout.write(
        `${JSON.stringify(
          {
            schema: `dirgha.redteam.cli.archive.${command}.v1`,
            action: "archive",
            command,
            pass: false,
            ok: false,
            refused: true,
            reason: result.reason,
            errors: [result.reason],
          },
          null,
          2,
        )}\n`,
      );
    } else {
      stdout.write(`Archive ${command}: FAIL\n`);
      stdout.write(`Reason: ${result.reason}\n`);
    }
    return;
  }
  const entry = result.entry;
  if (json) {
    stdout.write(
      `${JSON.stringify(
        {
          schema: `dirgha.redteam.cli.archive.${command}.v1`,
          action: "archive",
          command,
          pass: true,
          ok: true,
          reason: "ok",
          entryId: result.entryId,
          entryHash: result.entryHash,
          sequence: result.sequence,
          event: entry.event,
          kind: entry.kind,
          status: entry.status,
          effectiveStatus: result.effectiveStatus,
          score: result.score,
          scoreDelta: result.scoreDelta,
          referenceEntryId: entry.referenceEntryId,
          rollbackOf: entry.rollbackOf,
          errors: [],
        },
        null,
        2,
      )}\n`,
    );
    return;
  }
  stdout.write(`Archive ${command}: PASS\n`);
  stdout.write(`Sequence: ${result.sequence}\n`);
  stdout.write(`Entry: ${result.entryId}\n`);
  stdout.write(`Hash: ${result.entryHash}\n`);
  stdout.write(
    `Event: ${entry.event}, kind: ${entry.kind}, status: ${entry.status}, ` +
      `effective: ${result.effectiveStatus}\n`,
  );
  stdout.write(
    `Score: ${result.score}, delta: ${result.scoreDelta}\n`,
  );
}

async function loadOptionalTrustResolver(
  flags: Record<string, string | boolean>,
  cwd: string,
): Promise<
  | { ok: true; keyResolver?: ReturnType<TrustStore["resolver"]> }
  | { ok: false; reason: string }
> {
  const trustStoreFlag = archiveFlag(flags, "trust-store");
  if (!trustStoreFlag.present) return { ok: true };
  if (trustStoreFlag.value === undefined) {
    return { ok: false, reason: "archive_trust_store_missing" };
  }
  const file = readArchiveFlagFile(trustStoreFlag.value, cwd);
  if (!file.ok) return { ok: false, reason: "archive_trust_store_unreadable" };
  try {
    const resolver = TrustStore.fromJSON(file.text).resolver();
    return { ok: true, keyResolver: resolver };
  } catch {
    return { ok: false, reason: "archive_trust_store_invalid" };
  }
}

async function runArchiveRecord(
  dirArg: string,
  flags: Record<string, string | boolean>,
  ctx: SubcommandCtx,
): Promise<number> {
  const inputFlag = archiveFlag(flags, "input");
  const keyFlag = archiveFlag(flags, "signing-key");
  const keyIdFlag = archiveFlag(flags, "key-id");
  const atFlag = archiveFlag(flags, "at");
  const nonceFlag = archiveFlag(flags, "nonce");
  if (inputFlag.value === undefined) {
    stderr.write("Usage: dirgha redteam archive record <dir> --input=<entry.json> --signing-key=<private-key.pem> --key-id=<id> [--at=<iso>] [--nonce=<hex>] [--json]\n");
    return EXIT_USAGE;
  }
  if (keyFlag.value === undefined) {
    stderr.write("--signing-key requires a private key file\n");
    return EXIT_USAGE;
  }
  if (keyIdFlag.value === undefined) {
    stderr.write("--key-id requires a non-empty key id\n");
    return EXIT_USAGE;
  }
  let clock: Date | undefined;
  if (atFlag.present) {
    if (atFlag.value === undefined) {
      stderr.write("--at requires an ISO timestamp\n");
      return EXIT_USAGE;
    }
    clock = new Date(atFlag.value);
    if (Number.isNaN(clock.getTime())) {
      stderr.write(`Invalid --at timestamp: ${atFlag.value}\n`);
      return EXIT_USAGE;
    }
  }
  if (nonceFlag.present && (nonceFlag.value === undefined || nonceFlag.value.length < 16)) {
    stderr.write("--nonce must be at least 16 characters\n");
    return EXIT_USAGE;
  }

  const signingKey = readArchiveFlagFile(keyFlag.value, ctx.cwd);
  if (!signingKey.ok) {
    writeArchiveWriteOutput(
      "record",
      { ok: false, refused: true, reason: "archive_signing_key_read_failed" },
      flags.json === true,
    );
    return EXIT_FAIL;
  }
  const inputFile = readArchiveFlagFile(inputFlag.value, ctx.cwd);
  if (!inputFile.ok) {
    writeArchiveWriteOutput(
      "record",
      { ok: false, refused: true, reason: "archive_input_read_failed" },
      flags.json === true,
    );
    return EXIT_FAIL;
  }
  let spec: unknown;
  try {
    spec = JSON.parse(inputFile.text) as unknown;
  } catch {
    writeArchiveWriteOutput(
      "record",
      { ok: false, refused: true, reason: "archive_input_invalid_json" },
      flags.json === true,
    );
    return EXIT_FAIL;
  }
  if (!isPlainRecord(spec)) {
    writeArchiveWriteOutput(
      "record",
      { ok: false, refused: true, reason: "archive_input_invalid" },
      flags.json === true,
    );
    return EXIT_FAIL;
  }
  const trust = await loadOptionalTrustResolver(flags, ctx.cwd);
  if (!trust.ok) {
    writeArchiveWriteOutput(
      "record",
      { ok: false, refused: true, reason: trust.reason },
      flags.json === true,
    );
    return EXIT_FAIL;
  }

  const result = await recordAcceptedUpgrade({
    directory: resolve(ctx.cwd, dirArg),
    signer: { privateKey: signingKey.text, keyId: keyIdFlag.value },
    ...(trust.keyResolver !== undefined ? { keyResolver: trust.keyResolver } : {}),
    kind: spec.kind as ArchiveEntryKind,
    title: spec.title as string,
    summary: spec.summary as string,
    patchSha256: spec.patchSha256 as string,
    ...(spec.baseCommit !== undefined
      ? { baseCommit: spec.baseCommit as string }
      : {}),
    ...(spec.baseVersion !== undefined
      ? { baseVersion: spec.baseVersion as string }
      : {}),
    measurementContext: spec.measurementContext as ArchiveMeasurementContext,
    metrics: spec.metrics as ArchiveMetrics,
    ...(spec.scoreDelta !== undefined
      ? { scoreDelta: spec.scoreDelta as number }
      : {}),
    ...(spec.referenceEntryId !== undefined
      ? { referenceEntryId: spec.referenceEntryId as string }
      : {}),
    approvals: spec.approvals as ArchiveApprovalEvidenceInput,
    rollback: spec.rollback as ArchiveRollbackReference,
    ...(clock !== undefined ? { clock } : {}),
    ...(nonceFlag.value !== undefined ? { nonce: nonceFlag.value } : {}),
  });
  writeArchiveWriteOutput("record", result, flags.json === true);
  return result.ok ? EXIT_OK : EXIT_FAIL;
}

async function runArchiveRollback(
  dirArg: string,
  flags: Record<string, string | boolean>,
  ctx: SubcommandCtx,
): Promise<number> {
  const inputFlag = archiveFlag(flags, "input");
  const entryFlag = archiveFlag(flags, "entry");
  const keyFlag = archiveFlag(flags, "signing-key");
  const keyIdFlag = archiveFlag(flags, "key-id");
  const atFlag = archiveFlag(flags, "at");
  const nonceFlag = archiveFlag(flags, "nonce");
  if (entryFlag.value === undefined) {
    stderr.write("Usage: dirgha redteam archive rollback <dir> --entry=<entry-id> --input=<rollback.json> --signing-key=<private-key.pem> --key-id=<id> [--at=<iso>] [--nonce=<hex>] [--json]\n");
    return EXIT_USAGE;
  }
  if (inputFlag.value === undefined) {
    stderr.write("--input requires a rollback spec file\n");
    return EXIT_USAGE;
  }
  if (keyFlag.value === undefined) {
    stderr.write("--signing-key requires a private key file\n");
    return EXIT_USAGE;
  }
  if (keyIdFlag.value === undefined) {
    stderr.write("--key-id requires a non-empty key id\n");
    return EXIT_USAGE;
  }
  let clock: Date | undefined;
  if (atFlag.present) {
    if (atFlag.value === undefined) {
      stderr.write("--at requires an ISO timestamp\n");
      return EXIT_USAGE;
    }
    clock = new Date(atFlag.value);
    if (Number.isNaN(clock.getTime())) {
      stderr.write(`Invalid --at timestamp: ${atFlag.value}\n`);
      return EXIT_USAGE;
    }
  }
  if (nonceFlag.present && (nonceFlag.value === undefined || nonceFlag.value.length < 16)) {
    stderr.write("--nonce must be at least 16 characters\n");
    return EXIT_USAGE;
  }

  const signingKey = readArchiveFlagFile(keyFlag.value, ctx.cwd);
  if (!signingKey.ok) {
    writeArchiveWriteOutput(
      "rollback",
      { ok: false, refused: true, reason: "archive_signing_key_read_failed" },
      flags.json === true,
    );
    return EXIT_FAIL;
  }
  const inputFile = readArchiveFlagFile(inputFlag.value, ctx.cwd);
  if (!inputFile.ok) {
    writeArchiveWriteOutput(
      "rollback",
      { ok: false, refused: true, reason: "archive_input_read_failed" },
      flags.json === true,
    );
    return EXIT_FAIL;
  }
  let spec: unknown;
  try {
    spec = JSON.parse(inputFile.text) as unknown;
  } catch {
    writeArchiveWriteOutput(
      "rollback",
      { ok: false, refused: true, reason: "archive_input_invalid_json" },
      flags.json === true,
    );
    return EXIT_FAIL;
  }
  if (!isPlainRecord(spec)) {
    writeArchiveWriteOutput(
      "rollback",
      { ok: false, refused: true, reason: "archive_input_invalid" },
      flags.json === true,
    );
    return EXIT_FAIL;
  }
  const trust = await loadOptionalTrustResolver(flags, ctx.cwd);
  if (!trust.ok) {
    writeArchiveWriteOutput(
      "rollback",
      { ok: false, refused: true, reason: trust.reason },
      flags.json === true,
    );
    return EXIT_FAIL;
  }

  const result = await recordRollback({
    directory: resolve(ctx.cwd, dirArg),
    signer: { privateKey: signingKey.text, keyId: keyIdFlag.value },
    ...(trust.keyResolver !== undefined ? { keyResolver: trust.keyResolver } : {}),
    entryId: entryFlag.value,
    ...(spec.title !== undefined ? { title: spec.title as string } : {}),
    ...(spec.summary !== undefined ? { summary: spec.summary as string } : {}),
    rollback: spec.rollback as ArchiveRollbackReference,
    approvals: spec.approvals as ArchiveApprovalEvidenceInput,
    ...(clock !== undefined ? { clock } : {}),
    ...(nonceFlag.value !== undefined ? { nonce: nonceFlag.value } : {}),
  });
  writeArchiveWriteOutput("rollback", result, flags.json === true);
  return result.ok ? EXIT_OK : EXIT_FAIL;
}

async function runArchiveAction(
  argv: string[],
  ctx: SubcommandCtx,
): Promise<number> {
  const { flags, positionals } = parseFlags(argv);
  if (flags.help === true || flags.h === true) {
    printHelp();
    return EXIT_OK;
  }
  const sub = positionals[0];
  if (sub === undefined) {
    printHelp();
    return EXIT_OK;
  }
  if (!(ARCHIVE_ACTIONS as readonly string[]).includes(sub)) {
    stderr.write(
      `Unknown archive subaction "${sub}". Choose from: ${ARCHIVE_ACTIONS.join(", ")}.\n`,
    );
    return EXIT_USAGE;
  }
  const dirArg = positionals[1];
  if (dirArg === undefined) {
    stderr.write(
      `Usage: dirgha redteam archive ${sub} <dir> [options]\n`,
    );
    return EXIT_USAGE;
  }
  if (positionals.length > 2) {
    stderr.write(`Unexpected argument: ${positionals[2]}\n`);
    return EXIT_USAGE;
  }
  if (sub === "list") return runArchiveList(dirArg, flags, ctx);
  if (sub === "verify") return runArchiveVerify(dirArg, flags, ctx);
  if (sub === "record") return runArchiveRecord(dirArg, flags, ctx);
  return runArchiveRollback(dirArg, flags, ctx);
}

export const redteamSubcommand: Subcommand = {
  name: "redteam",
  description:
    "Offline RedTeam self-audit: attack-class catalog, corpus self-audit and the verified fixture campaign",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    if (argv.length === 0) {
      printHelp();
      return EXIT_OK;
    }
    const action = argv[0]!;
    const rest = argv.slice(1);
    if (action === "--help" || action === "-h" || action === "help") {
      printHelp();
      return EXIT_OK;
    }
    if (!(ACTIONS as readonly string[]).includes(action)) {
      stderr.write(
        `Unknown redteam action "${action}". Choose from: ${ACTIONS.join(", ")}.\n`,
      );
      printHelp();
      return EXIT_USAGE;
    }

    if (action === "catalog") {
      const { flags } = parseFlags(rest);
      if (flags.help === true || flags.h === true) {
        printHelp();
        return EXIT_OK;
      }
      return runCatalog(flags);
    }
    if (action === "self-audit") return runSelfAuditAction(rest, ctx);
    if (action === "campaign") return runCampaignAction(rest, ctx);
    if (action === "archive") return runArchiveAction(rest, ctx);
    return runVerifyAction(rest, ctx);
  },
};
