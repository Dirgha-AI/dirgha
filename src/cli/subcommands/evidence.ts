/**
 * `dirgha evidence export|verify|authority|path` — canonical local evidence
 * commands.
 *
 * `verify` has three modes:
 * - legacy bundle mode: `--in <bundle.json|bundle.jsonl> --key <public.pem>`
 *   verifies canonical decision receipts;
 * - release dossier mode: `verify <dossier> --profile <profile.json>
 *   --trust-store <trust.json>` verifies an `evidence.release/1` dossier
 *   offline against a profile and reports `verified` and `complete`
 *   separately (`legal_conformance` is always `NOT_ASSESSED`);
 * - release authority mode: `verify <dossier> --profile <profile.json>
 *   --authority-policy <policy.json> --authority-root <root.pem>` adds the
 *   G2 authority layer (pinned root, key lifecycle and historical trust,
 *   role/authority grants, four-eyes separation) and emits
 *   `evidence.release-authority-verification/1`.
 *
 * `authority verify <attestation>` verifies an
 * `evidence.authority-attestation/1` against a pinned authority policy and
 * root; `authority verify-dossier <dossier>` verifies only the authority
 * bindings and historical key state of a release dossier.
 *
 * `incident verify|deadlines|report` covers Trace-Safety G4: offline
 * verification of an `evidence.incident/1` case, its append-only signed
 * timeline and an optional `evidence.incident-report-pack/1` DORA draft;
 * per-regime deadline computation; and escaped DORA report pack draft
 * generation. No external filing is performed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFile, stat, writeFile } from "node:fs/promises";
import { createPublicKey, type KeyObject } from "node:crypto";
import { dirname, join } from "node:path";
import { stdout, stderr } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import {
  EvidenceLedger,
  ReleaseInputError,
  buildIncidentReportPack,
  computeIncidentDeadlines,
  createEvidenceBundle,
  evidenceLedgerPath,
  exportJsonl,
  parseEvidenceBundle,
  parseJsonl,
  renderAuthorityReportText,
  renderIncidentDeadlinesText,
  renderIncidentVerificationText,
  renderReleaseAuthorityReportText,
  renderReleaseReportText,
  verifyAuthorityAttestation,
  verifyBundle,
  verifyIncidentCase,
  verifyReleaseAuthority,
  verifyReleaseDossier,
  verifyReleaseWithAuthority,
  type IncidentReportStage,
} from "../../evidence/index.js";

const HELP = `Usage: dirgha evidence <command> [options]

Commands:
  export [--out <bundle.json>] [--format json|jsonl] [--json]
      Export the local canonical receipt ledger as an evidence bundle.
  verify [--in <bundle.json|bundle.jsonl>] [--key <public.pem>] [--format json|jsonl] [--json]
      Verify a bundle file, or every local receipt when --in is omitted.
      A trusted public key is required.
  verify <dossier> --profile <profile.json> --trust-store <trust.json>
         [--anchor <anchor.json>] [--max-anchor-age-ms <ms>]
         [--deployment <receipt.json>] [--rollback <receipt.json>]
         [--now <RFC3339>] [--out <report.json>] [--text]
      Verify an evidence.release/1 release dossier offline against a profile.
      Reports verified and complete separately; legal_conformance is always
      NOT_ASSESSED. Optional G3 inputs: --anchor verifies an evidence.anchor/1
      external anchor against the chain checkpoint and release digest (without
      it the report is not truncation-resistant); --max-anchor-age-ms fails an
      anchor older than the given age relative to the verification clock;
      --deployment verifies an evidence.deployment/1 deployed-instance receipt;
      --rollback verifies an evidence.rollback/1 rollback or safe-stop receipt.
      Exit 0 verified and complete, 1 verification or completeness failure,
      2 invalid input.
  verify <dossier> --profile <profile.json>
         --authority-policy <policy.json> --authority-root <root.pem>
         [--anchor <anchor.json>] [--max-anchor-age-ms <ms>]
         [--deployment <receipt.json>] [--rollback <receipt.json>]
         [--now <RFC3339>] [--out <report.json>] [--text]
      Verify a release dossier with the G2 authority layer: pinned root,
      authority policy signature, key lifecycle and historical trust,
      role/authority grants and four-eyes separation. Optional G3 inputs
      (--anchor, --max-anchor-age-ms, --deployment, --rollback) are verified
      with the same signing-time key-validity resolver. Emits
      evidence.release-authority-verification/1. Exit 0 verified and
      complete, 1 verification or completeness failure, 2 invalid input.
  authority verify <attestation.json> --policy <policy.json> --root <root.pem>
         [--now <RFC3339>] [--subject-digest <sha256:...>] [--out <report.json>] [--text]
      Verify an evidence.authority-attestation/1 against a pinned authority
      policy and root. Exit 0 verified, 1 verification failure, 2 invalid input.
  authority verify-dossier <dossier> --policy <policy.json> --root <root.pem>
         [--now <RFC3339>] [--out <report.json>] [--text]
      Verify only the authority bindings and historical key state of a
      release dossier (no profile or trust store). Exit 0 verified, 1
      verification failure, 2 invalid input.
  incident verify <case.json> --timeline <timeline.jsonl|timeline.json>
         --trust-store <trust.json> [--stage initial|intermediate|final]
         [--report-context <context.json>] [--report-pack <pack.json>]
         [--now <RFC3339>] [--out <report.json>] [--text]
      Verify an evidence.incident/1 case, its append-only signed timeline and
      an optional signed DORA report pack draft offline. Reports verified and
      complete separately; legal_conformance is always NOT_ASSESSED and
      externalFiling is always false. Exit 0 verified and complete, 1
      verification or completeness failure, 2 invalid input.
  incident deadlines <case.json> [--now <RFC3339>] [--out <deadlines.json>] [--text]
      Compute per-regime incident deadlines (DORA, GDPR, NIS2/BSIG, CRA,
      AI Act) from the case classification and notification records.
  incident report <case.json> --stage initial|intermediate|final
         [--report-context <context.json>] [--now <RFC3339>]
         [--out <pack.json>] [--text]
      Build an unsigned DORA report pack draft (status DRAFT, externalFiling
      false, unknowns preserved). --text prints the escaped draft report.
  path
      Print the local evidence ledger path.

Options:
  --out <path>          Write the exported bundle or verification report to this file.
  --in <path>           Verify a bundle file instead of the local ledger.
  --key <path>          Trusted Ed25519 public key PEM for bundle verification.
  --profile <path>      Release profile JSON (evidence.release-profile/1).
  --trust-store <path>  Trust store JSON (evidence.trust-store/1) for release dossiers.
  --anchor <path>       External anchor JSON (evidence.anchor/1), supplied separately
                        from the dossier package.
  --max-anchor-age-ms <ms>
                        Maximum anchor age in milliseconds relative to the
                        verification clock; an older anchor fails anchor.stale.
  --deployment <path>   Deployed-instance receipt JSON (evidence.deployment/1).
  --rollback <path>     Rollback or safe-stop receipt JSON (evidence.rollback/1).
  --timeline <path>     Incident timeline JSONL or JSON array (evidence.incident-timeline-event/1).
  --stage <stage>       Incident report stage: initial, intermediate or final.
  --report-context <path>  Customer-supplied DORA report context JSON.
  --report-pack <path>  Signed incident report pack JSON (evidence.incident-report-pack/1).
  --authority-policy <path>  Authority policy JSON (evidence.authority-policy/1) for verify.
  --authority-root <path>    Pinned root public key PEM for verify with authority policy.
  --policy <path>       Authority policy JSON for the authority command.
  --root <path>         Pinned root public key PEM for the authority command.
  --subject-digest <sha256:...>  Expected payload digest for attestation verification.
  --now <RFC3339>       Verification time (not trusted time).
  --format <fmt>        Export format, or input format for verify --in (json or jsonl).
  --text                Print the verification report as escaped text.
  --json                Print machine-readable JSON (default for export/verify).
  --help, -h            Show this help.
`;

type EvidenceFormat = "json" | "jsonl";

interface ParsedArgs {
  readonly command?: string;
  readonly positionals: string[];
  readonly out?: string;
  readonly input?: string;
  readonly key?: string;
  readonly profile?: string;
  readonly trustStore?: string;
  readonly anchor?: string;
  readonly maxAnchorAgeMs?: number;
  readonly deployment?: string;
  readonly rollback?: string;
  readonly timeline?: string;
  readonly stage?: IncidentReportStage;
  readonly reportContext?: string;
  readonly reportPack?: string;
  readonly authorityPolicy?: string;
  readonly authorityRoot?: string;
  readonly policy?: string;
  readonly root?: string;
  readonly subjectDigest?: string;
  readonly now?: string;
  readonly format?: EvidenceFormat;
  readonly text: boolean;
  readonly errors: string[];
}

function parseArgs(argv: string[]): ParsedArgs {
  let command: string | undefined;
  const positionals: string[] = [];
  let out: string | undefined;
  let input: string | undefined;
  let key: string | undefined;
  let profile: string | undefined;
  let trustStore: string | undefined;
  let anchor: string | undefined;
  let maxAnchorAgeMs: number | undefined;
  let deployment: string | undefined;
  let rollback: string | undefined;
  let timeline: string | undefined;
  let stage: IncidentReportStage | undefined;
  let reportContext: string | undefined;
  let reportPack: string | undefined;
  let authorityPolicy: string | undefined;
  let authorityRoot: string | undefined;
  let policy: string | undefined;
  let root: string | undefined;
  let subjectDigest: string | undefined;
  let now: string | undefined;
  let format: EvidenceFormat | undefined;
  let text = false;
  const errors: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument === "--help" || argument === "-h") {
      return {
        command: "help",
        positionals,
        out,
        input,
        key,
        profile,
        trustStore,
        anchor,
        maxAnchorAgeMs,
        deployment,
        rollback,
        timeline,
        stage,
        reportContext,
        reportPack,
        authorityPolicy,
        authorityRoot,
        policy,
        root,
        subjectDigest,
        now,
        format,
        text,
        errors,
      };
    }
    if (argument === "--json") continue;
    if (argument === "--text") {
      text = true;
      continue;
    }
    if (argument === "--out") {
      out = argv[++index];
      if (!out) errors.push("--out requires a path");
      continue;
    }
    if (argument === "--in") {
      input = argv[++index];
      if (!input) errors.push("--in requires a path");
      continue;
    }
    if (argument === "--key") {
      key = argv[++index];
      if (!key) errors.push("--key requires a path");
      continue;
    }
    if (argument === "--profile") {
      profile = argv[++index];
      if (!profile) errors.push("--profile requires a path");
      continue;
    }
    if (argument === "--trust-store") {
      trustStore = argv[++index];
      if (!trustStore) errors.push("--trust-store requires a path");
      continue;
    }
    if (argument === "--anchor") {
      anchor = argv[++index];
      if (!anchor) errors.push("--anchor requires a path");
      continue;
    }
    if (argument === "--max-anchor-age-ms") {
      const value = argv[++index];
      const parsedValue = value === undefined ? Number.NaN : Number(value);
      if (!Number.isSafeInteger(parsedValue) || parsedValue < 0) {
        errors.push("--max-anchor-age-ms must be a non-negative integer");
      } else {
        maxAnchorAgeMs = parsedValue;
      }
      continue;
    }
    if (argument === "--deployment") {
      deployment = argv[++index];
      if (!deployment) errors.push("--deployment requires a path");
      continue;
    }
    if (argument === "--rollback") {
      rollback = argv[++index];
      if (!rollback) errors.push("--rollback requires a path");
      continue;
    }
    if (argument === "--timeline") {
      timeline = argv[++index];
      if (!timeline) errors.push("--timeline requires a path");
      continue;
    }
    if (argument === "--stage") {
      const value = argv[++index];
      if (value === "initial" || value === "intermediate" || value === "final") stage = value;
      else errors.push("--stage must be initial, intermediate or final");
      continue;
    }
    if (argument === "--report-context") {
      reportContext = argv[++index];
      if (!reportContext) errors.push("--report-context requires a path");
      continue;
    }
    if (argument === "--report-pack") {
      reportPack = argv[++index];
      if (!reportPack) errors.push("--report-pack requires a path");
      continue;
    }
    if (argument === "--authority-policy") {
      authorityPolicy = argv[++index];
      if (!authorityPolicy) errors.push("--authority-policy requires a path");
      continue;
    }
    if (argument === "--authority-root") {
      authorityRoot = argv[++index];
      if (!authorityRoot) errors.push("--authority-root requires a path");
      continue;
    }
    if (argument === "--policy") {
      policy = argv[++index];
      if (!policy) errors.push("--policy requires a path");
      continue;
    }
    if (argument === "--root") {
      root = argv[++index];
      if (!root) errors.push("--root requires a path");
      continue;
    }
    if (argument === "--subject-digest") {
      subjectDigest = argv[++index];
      if (!subjectDigest) errors.push("--subject-digest requires a sha256:<64 hex> digest");
      continue;
    }
    if (argument === "--now") {
      now = argv[++index];
      if (!now) errors.push("--now requires an RFC 3339 timestamp");
      continue;
    }
    if (argument === "--format") {
      const value = argv[++index];
      if (value === "json" || value === "jsonl") format = value;
      else errors.push("--format must be json or jsonl");
      continue;
    }
    if (argument.startsWith("--")) {
      errors.push(`unknown option: ${argument}`);
      continue;
    }
    if (command === undefined) command = argument;
    else positionals.push(argument);
  }
  return {
    command,
    positionals,
    out,
    input,
    key,
    profile,
    trustStore,
    anchor,
    maxAnchorAgeMs,
    deployment,
    rollback,
    timeline,
    stage,
    reportContext,
    reportPack,
    authorityPolicy,
    authorityRoot,
    policy,
    root,
    subjectDigest,
    now,
    format,
    text,
    errors,
  };
}

async function loadPublicKey(path: string): Promise<KeyObject> {
  return createPublicKey(await readFile(path, "utf8"));
}

async function readTextFile(path: string, label: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    throw new ReleaseInputError(
      `cannot read ${label} ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function readJsonFile(path: string, label: string): Promise<unknown> {
  const text = await readTextFile(path, label);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ReleaseInputError(`malformed ${label} JSON: ${path}`);
  }
}

async function readDossierPackage(
  path: string,
): Promise<{ data: unknown; dir: string; displayPath: string }> {
  let info;
  try {
    info = await stat(path);
  } catch {
    throw new ReleaseInputError(`dossier path not found: ${path}`);
  }
  if (info.isDirectory()) {
    const file = join(path, "dossier.json");
    return { data: await readJsonFile(file, "dossier"), dir: path, displayPath: path };
  }
  if (!info.isFile()) {
    throw new ReleaseInputError(`dossier path is not a file or directory: ${path}`);
  }
  return { data: await readJsonFile(path, "dossier"), dir: dirname(path), displayPath: path };
}

export const evidenceSubcommand: Subcommand = {
  name: "evidence",
  description:
    "Export and offline-verify canonical Dirgha decision receipts, release dossiers and authority attestations",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    const parsed = parseArgs(argv);
    if (parsed.errors.length > 0) {
      stderr.write(`${parsed.errors.join("; ")}\n`);
      return 2;
    }
    if (!parsed.command || parsed.command === "help") {
      stdout.write(HELP);
      return 0;
    }

    const ledger = new EvidenceLedger(evidenceLedgerPath(ctx.cwd));
    try {
      if (parsed.command === "path") {
        stdout.write(`${ledger.path}\n`);
        return 0;
      }
      if (parsed.command === "export") {
        const bundle = await ledger.export({ scope: ctx.cwd });
        const json = parsed.format === "jsonl"
          ? exportJsonl(bundle)
          : `${JSON.stringify(bundle, null, 2)}\n`;
        if (parsed.out) await writeFile(parsed.out, json, "utf8");
        else stdout.write(json);
        return 0;
      }
      if (parsed.command === "incident") {
        const subcommand = parsed.positionals[0];
        if (subcommand === "verify") {
          if (parsed.positionals.length !== 2) {
            stderr.write("dirgha evidence incident verify requires <case.json>\n");
            return 2;
          }
          if (!parsed.timeline) {
            stderr.write(
              "dirgha evidence incident verify requires --timeline <timeline.jsonl|timeline.json>\n",
            );
            return 2;
          }
          if (!parsed.trustStore) {
            stderr.write("dirgha evidence incident verify requires --trust-store <trust.json>\n");
            return 2;
          }
          const caseData = await readJsonFile(parsed.positionals[1]!, "incident case");
          const timelineText = await readTextFile(parsed.timeline, "incident timeline");
          const trustStoreData = await readJsonFile(parsed.trustStore, "trust store");
          const reportContextData = parsed.reportContext
            ? await readJsonFile(parsed.reportContext, "report context")
            : undefined;
          const reportPackData = parsed.reportPack
            ? await readJsonFile(parsed.reportPack, "report pack")
            : undefined;
          const report = verifyIncidentCase(caseData, timelineText, trustStoreData, {
            now: parsed.now,
            stage: parsed.stage,
            reportContext: reportContextData,
            reportPack: reportPackData,
          });
          const output = parsed.text
            ? renderIncidentVerificationText(report)
            : `${JSON.stringify(report, null, 2)}\n`;
          if (parsed.out) await writeFile(parsed.out, output, "utf8");
          else stdout.write(output);
          return report.verified && report.complete ? 0 : 1;
        }
        if (subcommand === "deadlines") {
          if (parsed.positionals.length !== 2) {
            stderr.write("dirgha evidence incident deadlines requires <case.json>\n");
            return 2;
          }
          const caseData = await readJsonFile(parsed.positionals[1]!, "incident case");
          const deadlines = computeIncidentDeadlines(caseData, { now: parsed.now });
          const output = parsed.text
            ? renderIncidentDeadlinesText(deadlines)
            : `${JSON.stringify(deadlines, null, 2)}\n`;
          if (parsed.out) await writeFile(parsed.out, output, "utf8");
          else stdout.write(output);
          return 0;
        }
        if (subcommand === "report") {
          if (parsed.positionals.length !== 2) {
            stderr.write("dirgha evidence incident report requires <case.json>\n");
            return 2;
          }
          if (!parsed.stage) {
            stderr.write(
              "dirgha evidence incident report requires --stage initial|intermediate|final\n",
            );
            return 2;
          }
          const caseData = await readJsonFile(parsed.positionals[1]!, "incident case");
          const reportContextData = parsed.reportContext
            ? await readJsonFile(parsed.reportContext, "report context")
            : undefined;
          const pack = buildIncidentReportPack(caseData, {
            stage: parsed.stage,
            reportContext: reportContextData,
            now: parsed.now,
          });
          const output = parsed.text ? pack.draftText : `${JSON.stringify(pack, null, 2)}\n`;
          if (parsed.out) await writeFile(parsed.out, output, "utf8");
          else stdout.write(output);
          return 0;
        }
        stderr.write(`Unknown incident command: ${subcommand ?? "(missing)"}\n${HELP}`);
        return 2;
      }
      if (parsed.command === "authority") {
        const subcommand = parsed.positionals[0];
        if (subcommand === "verify") {
          if (parsed.positionals.length !== 2) {
            stderr.write("dirgha evidence authority verify requires <attestation.json>\n");
            return 2;
          }
          if (!parsed.policy) {
            stderr.write("dirgha evidence authority verify requires --policy <policy.json>\n");
            return 2;
          }
          if (!parsed.root) {
            stderr.write("dirgha evidence authority verify requires --root <root.pem>\n");
            return 2;
          }
          const attestationData = await readJsonFile(parsed.positionals[1]!, "attestation");
          const policyData = await readJsonFile(parsed.policy, "authority policy");
          const rootPem = await readTextFile(parsed.root, "authority root key");
          const report = verifyAuthorityAttestation(attestationData, policyData, {
            rootPublicKeyPem: rootPem,
            now: parsed.now,
            expectedSubjectDigest: parsed.subjectDigest,
          });
          const output = parsed.text
            ? renderAuthorityReportText(report)
            : `${JSON.stringify(report, null, 2)}\n`;
          if (parsed.out) await writeFile(parsed.out, output, "utf8");
          else stdout.write(output);
          return report.verified ? 0 : 1;
        }
        if (subcommand === "verify-dossier") {
          if (parsed.positionals.length !== 2) {
            stderr.write("dirgha evidence authority verify-dossier requires <dossier>\n");
            return 2;
          }
          if (!parsed.policy) {
            stderr.write("dirgha evidence authority verify-dossier requires --policy <policy.json>\n");
            return 2;
          }
          if (!parsed.root) {
            stderr.write("dirgha evidence authority verify-dossier requires --root <root.pem>\n");
            return 2;
          }
          const dossierPackage = await readDossierPackage(parsed.positionals[1]!);
          const policyData = await readJsonFile(parsed.policy, "authority policy");
          const rootPem = await readTextFile(parsed.root, "authority root key");
          const report = verifyReleaseAuthority(dossierPackage.data, policyData, {
            rootPublicKeyPem: rootPem,
            now: parsed.now,
          });
          const output = parsed.text
            ? renderAuthorityReportText(report)
            : `${JSON.stringify(report, null, 2)}\n`;
          if (parsed.out) await writeFile(parsed.out, output, "utf8");
          else stdout.write(output);
          return report.verified ? 0 : 1;
        }
        stderr.write(`Unknown authority command: ${subcommand ?? "(missing)"}\n${HELP}`);
        return 2;
      }
      if (parsed.command === "verify") {
        const authorityMode =
          parsed.authorityPolicy !== undefined || parsed.authorityRoot !== undefined;
        const releaseMode =
          parsed.profile !== undefined ||
          parsed.positionals.length > 0 ||
          parsed.trustStore !== undefined ||
          parsed.anchor !== undefined ||
          parsed.maxAnchorAgeMs !== undefined ||
          parsed.deployment !== undefined ||
          parsed.rollback !== undefined ||
          parsed.now !== undefined ||
          authorityMode;
        if (releaseMode) {
          if (parsed.key) {
            stderr.write("--key cannot be combined with --profile; use --trust-store for release dossiers\n");
            return 2;
          }
          if (parsed.positionals.length > 1) {
            stderr.write(`unexpected argument: ${parsed.positionals[1]}\n`);
            return 2;
          }
          const positional = parsed.positionals[0];
          if (positional && parsed.input) {
            stderr.write("pass the dossier either positionally or with --in, not both\n");
            return 2;
          }
          const dossierPath = positional ?? parsed.input;
          if (!dossierPath) {
            stderr.write("dirgha evidence verify requires <dossier> when --profile is used\n");
            return 2;
          }
          if (!parsed.profile) {
            stderr.write("dirgha evidence verify <dossier> requires --profile <profile.json>\n");
            return 2;
          }
          if (authorityMode) {
            if (parsed.trustStore) {
              stderr.write(
                "--trust-store cannot be combined with --authority-policy; the authority policy supplies the key lifecycle\n",
              );
              return 2;
            }
            if (!parsed.authorityPolicy) {
              stderr.write("--authority-root requires --authority-policy <policy.json>\n");
              return 2;
            }
            if (!parsed.authorityRoot) {
              stderr.write("--authority-policy requires --authority-root <root.pem>\n");
              return 2;
            }
            const dossierPackage = await readDossierPackage(dossierPath);
            const profileData = await readJsonFile(parsed.profile, "profile");
            const policyData = await readJsonFile(parsed.authorityPolicy, "authority policy");
            const rootPem = await readTextFile(parsed.authorityRoot, "authority root key");
            const anchorData = parsed.anchor
              ? await readJsonFile(parsed.anchor, "anchor")
              : undefined;
            const deploymentData = parsed.deployment
              ? await readJsonFile(parsed.deployment, "deployment receipt")
              : undefined;
            const rollbackData = parsed.rollback
              ? await readJsonFile(parsed.rollback, "rollback receipt")
              : undefined;
            const report = await verifyReleaseWithAuthority(
              dossierPackage.data,
              profileData,
              policyData,
              {
                dossierDir: dossierPackage.dir,
                dossierPath: dossierPackage.displayPath,
                rootPublicKeyPem: rootPem,
                now: parsed.now,
                anchor: anchorData,
                anchorPath: parsed.anchor,
                maxAnchorAgeMs: parsed.maxAnchorAgeMs,
                deployment: deploymentData,
                rollback: rollbackData,
              },
            );
            const output = parsed.text
              ? renderReleaseAuthorityReportText(report)
              : `${JSON.stringify(report, null, 2)}\n`;
            if (parsed.out) await writeFile(parsed.out, output, "utf8");
            else stdout.write(output);
            return report.verified && report.complete ? 0 : 1;
          }
          if (!parsed.trustStore) {
            stderr.write(
              "dirgha evidence verify <dossier> --profile <profile.json> requires --trust-store <trust.json>\n",
            );
            return 2;
          }
          const dossierPackage = await readDossierPackage(dossierPath);
          const profileData = await readJsonFile(parsed.profile, "profile");
          const trustStoreData = await readJsonFile(parsed.trustStore, "trust store");
          const anchorData = parsed.anchor
            ? await readJsonFile(parsed.anchor, "anchor")
            : undefined;
          const deploymentData = parsed.deployment
            ? await readJsonFile(parsed.deployment, "deployment receipt")
            : undefined;
          const rollbackData = parsed.rollback
            ? await readJsonFile(parsed.rollback, "rollback receipt")
            : undefined;
          const report = await verifyReleaseDossier(
            dossierPackage.data,
            profileData,
            trustStoreData,
            {
              dossierDir: dossierPackage.dir,
              dossierPath: dossierPackage.displayPath,
              now: parsed.now,
              anchor: anchorData,
              anchorPath: parsed.anchor,
              maxAnchorAgeMs: parsed.maxAnchorAgeMs,
              deployment: deploymentData,
              rollback: rollbackData,
            },
          );
          const output = parsed.text
            ? renderReleaseReportText(report)
            : `${JSON.stringify(report, null, 2)}\n`;
          if (parsed.out) await writeFile(parsed.out, output, "utf8");
          else stdout.write(output);
          return report.verified && report.complete ? 0 : 1;
        }
        if (!parsed.key) {
          stderr.write("dirgha evidence verify requires --key <public.pem>\n");
          return 2;
        }
        if (parsed.format === "jsonl" && !parsed.input) {
          stderr.write("--format jsonl requires --in <bundle.jsonl>\n");
          return 2;
        }
        const publicKey = await loadPublicKey(parsed.key);
        let result;
        if (parsed.input) {
          const text = await readFile(parsed.input, "utf8");
          const bundle = parsed.format === "jsonl"
            ? createEvidenceBundle(parseJsonl(text))
            : parseEvidenceBundle(text);
          result = verifyBundle(bundle, publicKey);
        } else {
          result = await ledger.verify(publicKey);
        }
        stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return result.ok ? 0 : 1;
      }
      stderr.write(`Unknown evidence command: ${parsed.command}\n${HELP}`);
      return 2;
    } catch (error) {
      if (error instanceof ReleaseInputError) {
        stderr.write(`EVIDENCE_INPUT_INVALID: ${error.message}\n`);
        return 2;
      }
      stderr.write(`EVIDENCE_ERROR: ${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
  },
};
