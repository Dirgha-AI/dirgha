/**
 * `dirgha scan` — Opt-in Arniko security scan subcommand, plus the
 * findings → Guard rule proposal surface.
 *
 * Scanning executes through the arniko module's local scan engine
 * (`src/modules/arniko/local-scan.ts`, lane L4) with the scanner set
 * resolved from the single scan-profile definition
 * (`src/modules/arniko/scan-profile.ts`). The retired
 * `src/security/arniko-bridge.ts` path no longer exists.
 *
 * Proposal surface (library: `src/security/findings-to-rule.ts`):
 *   dirgha scan propose [input|-] [--out=<file>] [--json]
 *   dirgha scan apply <proposals-file> --proposal=<id> --approval=<id>
 *         [--rules-file=<file>] [--receipts=<file>] [--json]
 *
 * `propose` never writes a permissions file: it only maps findings to
 * proposals and prints stable ids/digests plus the exact apply command.
 * `apply` writes only through the library's approval-gated path and fails
 * closed on a missing/pending/denied/expired/mismatched approval or a
 * tampered proposal.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { stdin, stdout, stderr } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { parseFlags } from "../flags.js";
import { loadConfig } from "../config.js";
import { resolveModulesConfig } from "../../safety/modules-config.js";
import {
  runArnikoScan,
  toSarifV210,
  type ArnikoScannerName,
} from "../../modules/arniko/local-scan.js";
import {
  ARNIKO_LOCAL_SCANNERS,
  isArnikoLocalScanner,
  resolveArnikoScanProfile,
} from "../../modules/arniko/scan-profile.js";
import { createLocalApprovalStore } from "../../approvals/store.js";
import { sha256Hex } from "../../receipts/canonical.js";
import {
  GUARD_RULE_PROPOSAL_SCHEMA,
  applyApprovedRule,
  proposeGuardRule,
  type GuardRuleProposal,
} from "../../security/findings-to-rule.js";
import { collectScanFindings } from "../../security/scan-proposal-input.js";
import { loadGuardSigner } from "./guard.js";

const PROFILE_NAMES = "local, service";

/** Envelope written by `scan propose` and read by `scan apply`. */
export const GUARD_RULE_PROPOSALS_FILE_SCHEMA = "dirgha.guard.rule-proposals.v1" as const;

const EXIT_REFUSED = 1;
const EXIT_USAGE = 2;

function stringFlag(
  flags: Record<string, string | boolean>,
  name: string,
): string | undefined {
  const value = flags[name];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function shellArg(value: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : JSON.stringify(value);
}

async function readAllStdin(): Promise<string> {
  let text = "";
  for await (const chunk of stdin) text += String(chunk);
  return text;
}

async function readInputJson(
  path: string | undefined,
): Promise<{ ok: true; value: unknown } | { ok: false; reason: string }> {
  let text: string;
  if (path === undefined || path === "-") {
    if (stdin.isTTY) {
      return {
        ok: false,
        reason: "no input: pass a file path or '-' with JSON on stdin",
      };
    }
    text = await readAllStdin();
  } else {
    try {
      text = readFileSync(resolve(path), "utf8");
    } catch (err) {
      return {
        ok: false,
        reason: `cannot read ${path}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  if (text.trim().length === 0) {
    return { ok: false, reason: "input is empty" };
  }
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (err) {
    return {
      ok: false,
      reason: `input is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function applyCommandFor(outPath: string, proposalId: string): string {
  return `dirgha scan apply ${shellArg(outPath)} --proposal=${proposalId} --approval=<approval-id>`;
}

interface PrintProposeOptions {
  json: boolean;
  outPath?: string;
}

function printProposals(
  proposals: GuardRuleProposal[],
  refusals: Array<{ index: number; reason: string }>,
  options: PrintProposeOptions,
): void {
  const sorted = [...proposals].sort((a, b) =>
    a.proposalId < b.proposalId ? -1 : a.proposalId > b.proposalId ? 1 : 0,
  );
  const displayOut = options.outPath ?? "<proposals.json>";
  const applyCommands = Object.fromEntries(
    sorted.map((proposal) => [
      proposal.proposalId,
      applyCommandFor(displayOut, proposal.proposalId),
    ]),
  );

  if (options.json) {
    stdout.write(
      `${JSON.stringify(
        {
          schema: GUARD_RULE_PROPOSALS_FILE_SCHEMA,
          proposals: sorted,
          refusals,
          applyCommands,
        },
        null,
        2,
      )}\n`,
    );
    return;
  }

  stdout.write(
    `Guard rule proposals — ${sorted.length} proposal(s), ${refusals.length} refused\n\n`,
  );
  for (const proposal of sorted) {
    const finding = proposal.finding;
    const location = finding.file
      ? ` @ ${finding.file}${finding.line ? `:${finding.line}` : ""}`
      : ` @ ${finding.target ?? "(no target)"}`;
    stdout.write(
      `${proposal.proposalId}  ${proposal.effect} ${proposal.rule.action} ${proposal.rule.resource}\n`,
    );
    stdout.write(
      `  finding: ${finding.scanner}/${finding.ruleId} (${finding.severity})${location}\n`,
    );
    stdout.write(`  digest:  ${proposal.proposalDigest}\n`);
    stdout.write(`  apply:   ${applyCommands[proposal.proposalId]}\n`);
  }
  for (const refusal of refusals) {
    stdout.write(`refused[${refusal.index}]: ${refusal.reason}\n`);
  }
  if (!options.outPath && sorted.length > 0) {
    stdout.write(
      "\nNo file was written. Re-run with --out=<file> to persist these proposals; " +
        "they are drafts until an approval is granted.\n",
    );
  }
  stdout.write("\nNo permissions file was modified.\n");
}

interface ProposalsFile {
  proposals: GuardRuleProposal[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractProposals(
  value: unknown,
): { ok: true; file: ProposalsFile } | { ok: false; reason: string } {
  if (isRecord(value) && Array.isArray(value.proposals)) {
    const proposals = value.proposals.filter(
      (item): item is GuardRuleProposal =>
        isRecord(item) && item.schema === GUARD_RULE_PROPOSAL_SCHEMA,
    );
    if (proposals.length !== value.proposals.length) {
      return { ok: false, reason: "proposals file contains a non-proposal entry" };
    }
    return { ok: true, file: { proposals } };
  }
  if (isRecord(value) && value.schema === GUARD_RULE_PROPOSAL_SCHEMA) {
    return { ok: true, file: { proposals: [value as unknown as GuardRuleProposal] } };
  }
  if (Array.isArray(value)) {
    const proposals = value.filter(
      (item): item is GuardRuleProposal =>
        isRecord(item) && item.schema === GUARD_RULE_PROPOSAL_SCHEMA,
    );
    if (proposals.length !== value.length) {
      return { ok: false, reason: "proposals array contains a non-proposal entry" };
    }
    return { ok: true, file: { proposals } };
  }
  return {
    ok: false,
    reason:
      "unrecognized proposals file: expected an object with a proposals array or a single proposal",
  };
}

function fileSha256(path: string): string | null {
  if (!existsSync(path)) return null;
  return sha256Hex(readFileSync(path, "utf8"));
}

async function runPropose(argv: string[], _ctx: SubcommandCtx): Promise<number> {
  const { flags, positionals } = parseFlags(argv);
  const asJson = flags.json === true;
  if (flags.help === true || flags.h === true) {
    stdout.write(`Usage: dirgha scan propose [input|-] [options]

Map scan findings to proposed Guard rules without modifying any permissions
file. Accepts an Arniko scan report (dirgha scan --json), a {findings:[...]}
envelope, AppSec receipts, or a normalized finding. Reads stdin when the
input is '-' or omitted on a pipe.

Options:
  --out=<file>   Write the proposals envelope to <file> (used by apply)
  --json         Emit the proposals envelope as JSON to stdout
  -h, --help     Show this help

Proposals are deterministic drafts: the same finding always yields the same
id and digests. Nothing changes Guard until an approved proposal is applied
with 'dirgha scan apply'.

Exit codes: 0 = parsed input, no refusals · 1 = a finding was refused or a
parse error occurred · 2 = usage, unreadable or empty input.
`);
    return 0;
  }

  const inputPath = positionals[1];
  const parsed = await readInputJson(inputPath);
  if (!parsed.ok) {
    stderr.write(`error: ${parsed.reason}\n`);
    return EXIT_USAGE;
  }

  const collected = collectScanFindings(parsed.value);
  const proposals: GuardRuleProposal[] = [];
  const refusals: Array<{ index: number; reason: string }> = collected.errors.map(
    (error) => ({ index: error.index, reason: `input: ${error.reason}` }),
  );

  collected.findings.forEach((finding, index) => {
    const result = proposeGuardRule(finding);
    if (result.ok) proposals.push(result.proposal);
    else refusals.push({ index, reason: `${result.code}: ${result.reason}` });
  });

  const outPath = stringFlag(flags, "out");
  if (outPath) {
    const body = {
      schema: GUARD_RULE_PROPOSALS_FILE_SCHEMA,
      proposals: [...proposals].sort((a, b) => (a.proposalId < b.proposalId ? -1 : 1)),
      refusals,
    };
    try {
      writeFileSync(resolve(outPath), `${JSON.stringify(body, null, 2)}\n`, "utf8");
    } catch (err) {
      stderr.write(
        `error: cannot write ${outPath}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      return EXIT_USAGE;
    }
  }

  printProposals(proposals, refusals, { json: asJson, ...(outPath ? { outPath } : {}) });

  if (refusals.length > 0) return EXIT_REFUSED;
  return 0;
}

async function runApply(argv: string[], _ctx: SubcommandCtx): Promise<number> {
  const { flags, positionals } = parseFlags(argv);
  const asJson = flags.json === true;
  if (flags.help === true || flags.h === true) {
    stdout.write(`Usage: dirgha scan apply <proposals-file> --proposal=<id> --approval=<id> [options]

Apply one approved rule proposal to the local Guard rules file. Refuses
unless the approval exists, is approved and unexpired, and is bound to the
proposal's exact tool/action/target/digest. A tampered proposal is refused
before any read of the rules file.

Options:
  --proposal=<id>     Proposal id to apply (required)
  --approval=<id>     Approved approval id (required)
  --rules-file=<file> Rules file to extend (default: <home>/.dirgha/permissions.json)
  --receipts=<file>   Write the guard.rule-approved / guard.rule-applied receipts
  --json              Emit a JSON result (including receipts)
  -h, --help          Show this help

Exit codes: 0 = applied (or already present) · 1 = refused, fail-closed (no
approval, wrong approval, tampered proposal, invalid/conflicting rules file,
receipt signing failure) · 2 = usage, unreadable proposals file or unknown
proposal id.

With a local Dirgha ID key (DIRGHA_IDENTITY_DIR or ~/.dirgha/identity), both
receipts are signed and can be verified offline; without a key nothing is
signed and the result says so.
`);
    return 0;
  }

  const proposalsPath = positionals[1];
  const proposalId = stringFlag(flags, "proposal");
  const approvalId = stringFlag(flags, "approval");
  if (!proposalsPath || !proposalId || !approvalId) {
    stderr.write(
      "error: usage: dirgha scan apply <proposals-file> --proposal=<id> --approval=<id>\n",
    );
    return EXIT_USAGE;
  }

  const parsed = await readInputJson(proposalsPath);
  if (!parsed.ok) {
    stderr.write(`error: ${parsed.reason}\n`);
    return EXIT_USAGE;
  }
  const extracted = extractProposals(parsed.value);
  if (!extracted.ok) {
    stderr.write(`error: ${extracted.reason}\n`);
    return EXIT_USAGE;
  }
  const matches = extracted.file.proposals.filter(
    (proposal) => proposal.proposalId === proposalId,
  );
  if (matches.length !== 1) {
    stderr.write(
      matches.length === 0
        ? `error: proposal ${proposalId} not found in ${proposalsPath}\n`
        : `error: proposal ${proposalId} appears more than once in ${proposalsPath}\n`,
    );
    return EXIT_USAGE;
  }
  const proposal = matches[0];

  const rulesFile = stringFlag(flags, "rules-file")
    ? resolve(stringFlag(flags, "rules-file")!)
    : join(homedir(), ".dirgha", "permissions.json");

  let signer;
  try {
    signer = loadGuardSigner();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (asJson) {
      stdout.write(
        `${JSON.stringify({ ok: false, error: { code: "receipt_failed", message } }, null, 2)}\n`,
      );
    } else {
      stderr.write(`error: receipt_failed: ${message}\n`);
    }
    return EXIT_REFUSED;
  }

  const beforeDigest = fileSha256(rulesFile);
  const result = await applyApprovedRule({
    proposal,
    approvalId,
    store: createLocalApprovalStore(),
    rulesFile,
    ...(signer ? { signer } : {}),
  });

  if (!result.ok) {
    if (asJson) {
      stdout.write(
        `${JSON.stringify({ ok: false, error: { code: result.code, message: result.reason } }, null, 2)}\n`,
      );
    } else {
      stderr.write(`error: ${result.code}: ${result.reason}\n`);
    }
    return EXIT_REFUSED;
  }

  const afterDigest = fileSha256(rulesFile);
  const applied = {
    applied: result.applied,
    rulesFileSha256Before: beforeDigest,
    rulesFileSha256After: afterDigest,
  };
  const receiptsPath = stringFlag(flags, "receipts");
  if (receiptsPath && result.receipts) {
    try {
      writeFileSync(
        resolve(receiptsPath),
        `${JSON.stringify(
          {
            schema: "dirgha.guard.rule-receipts.v1",
            proposalId: proposal.proposalId,
            proposalDigest: proposal.proposalDigest,
            approvalId: result.approvalId,
            applied,
            receipts: result.receipts,
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
    } catch (err) {
      stderr.write(
        `error: cannot write ${receiptsPath}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      return EXIT_USAGE;
    }
  }

  if (asJson) {
    stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          applied: result.applied,
          idempotent: result.idempotent,
          ruleId: result.ruleId,
          rulesFile: result.rulesFile,
          approvalId: result.approvalId,
          receipts: result.receipts,
          appliedDetails: applied,
        },
        null,
        2,
      )}\n`,
    );
  } else if (result.idempotent) {
    stdout.write(
      `Rule ${result.ruleId} is already present in ${result.rulesFile}; nothing written (idempotent).\n`,
    );
  } else {
    stdout.write(`Applied ${proposal.effect} rule ${result.ruleId} to ${result.rulesFile}\n`);
    if (result.receipts) {
      stdout.write(`  ${result.receipts.approval.kind}: ${result.receipts.approval.payload_sha256}\n`);
      stdout.write(`  ${result.receipts.applied.kind}: ${result.receipts.applied.payload_sha256}\n`);
      stdout.write(
        "  Verify offline with verifyGuardRuleReceipt(receipt, { keyResolver, proposal, approval, applied }).\n",
      );
    } else {
      stdout.write(
        "  No local Dirgha ID key found, so no receipts were signed; create one with `dirgha keys`.\n",
      );
    }
    if (receiptsPath) stdout.write(`  receipts written to ${receiptsPath}\n`);
  }
  return 0;
}

export const scanSubcommand: Subcommand = {
  name: "scan",
  aliases: ["arniko"],
  description:
    "Opt-in Arniko security scan (local profile), rule proposals and approval-gated apply",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    if (argv[0] === "propose") return runPropose(argv, ctx);
    if (argv[0] === "apply") return runApply(argv, ctx);

    const { flags, positionals } = parseFlags(argv);

    if (flags.help || flags.h) {
      stdout.write(`Usage: dirgha scan [path] [options]
       dirgha scan propose [input|-] [--out=<file>] [--json]
       dirgha scan apply <proposals-file> --proposal=<id> --approval=<id> [options]

Opt-in Arniko security scanner (local profile). Runs the locally installed
scanners resolved from the single scan-profile definition and reports
missing binaries honestly (never mocked, never clean-from-missing).

Options:
  --profile=<name>    Scan profile (local only for this command; service
                      runs against the Arniko service via the module/HTTP
                      surface). Default: local
  --scanners=<list>   Comma-separated subset of:
                      ${ARNIKO_LOCAL_SCANNERS.join(", ")}
  --builtin           Run only the built-in zero-dependency secret scanner
                      (dirgha-builtin-secrets)
  --sarif             Emit OASIS SARIF v2.1.0 JSON to stdout
  --json              Emit structured JSON report to stdout
  -h, --help          Show this help

Findings → Guard rule proposals:
  dirgha scan --json | dirgha scan propose - --out=proposals.json
  dirgha scan propose proposals.json --out=proposals.json
  dirgha scan apply proposals.json --proposal=<id> --approval=<id>

  propose maps findings to deny/ask draft rules and writes no permissions
  file. apply requires an approved guard/apply-rule approval bound to the
  proposal digest and emits guard.rule-approved / guard.rule-applied
  receipts when a local Dirgha ID key exists.

Exit codes: 0 = a scanner completed, no findings · 1 = findings (or an
error) · 2 = no scanner completed, nothing proven about the target.
`);
      return 0;
    }

    const config = await loadConfig(ctx.cwd);
    const modRes = resolveModulesConfig({
      profile: config.profile,
      configured: config.modules,
      flags,
    });
    if (modRes.errors.length > 0) {
      for (const e of modRes.errors) stderr.write(`[dirgha] policy error: ${e}\n`);
      return 1;
    }

    const profileName = typeof flags.profile === "string" ? flags.profile : "local";
    const profile = resolveArnikoScanProfile(profileName);
    if (!profile) {
      stderr.write(
        `Unknown scan profile "${profileName}". Choose from: ${PROFILE_NAMES}\n`,
      );
      return 1;
    }
    if (profile.name !== "local") {
      stderr.write(
        `Scan profile "${profile.name}" runs against the Arniko service, not local binaries; ` +
          "use the arniko module backend or the HTTP integration client for it.\n",
      );
      return 1;
    }

    const targetDir = positionals[0] ?? ctx.cwd;
    // Precedence: explicit --scanners > --builtin > modules config > profile.
    let scanners: ArnikoScannerName[] = [...profile.scanners];
    const configuredScanners = modRes.modules.arniko.scanners;
    if (Array.isArray(configuredScanners) && configuredScanners.length > 0) {
      const configured = configuredScanners.filter(isArnikoLocalScanner);
      if (configured.length > 0) scanners = configured;
    }
    if (flags.builtin === true) {
      scanners = ["dirgha-builtin-secrets"];
    }
    if (typeof flags.scanners === "string" && flags.scanners.trim().length > 0) {
      const requested = flags.scanners
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(isArnikoLocalScanner);
      if (requested.length === 0) {
        stderr.write(
          `No valid scanners specified. Choose from: ${ARNIKO_LOCAL_SCANNERS.join(", ")}\n`,
        );
        return 1;
      }
      scanners = requested;
    }

    const report = await runArnikoScan({ targetDir, scanners });

    if (flags.sarif === true) {
      stdout.write(JSON.stringify(toSarifV210(report), null, 2) + "\n");
    } else if (flags.json === true) {
      stdout.write(JSON.stringify(report, null, 2) + "\n");
    } else {
      stdout.write(`Arniko Security Scan — ${report.targetDir}\n\n`);
      for (const r of report.results) {
        const version = r.version ? ` v${r.version}` : "";
        stdout.write(`  [${r.status.toUpperCase()}] ${r.scanner}${version}: ${r.detail}\n`);
        for (const f of r.findings.slice(0, 10)) {
          stdout.write(
            `    - (${f.severity}) ${f.ruleId}${f.file ? ` @ ${f.file}${f.line ? `:${f.line}` : ""}` : ""}: ${f.message}\n`,
          );
        }
      }
      stdout.write(
        `\nSummary: ${report.executedCount} executed, ${report.skippedCount} skipped (CLI missing), ${report.failedCount} failed, ${report.totalFindings} finding(s).\n`,
      );
    }

    if (report.totalFindings > 0) return 1;
    if (report.executedCount === 0) return 2;
    return 0;
  },
};
