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
 * `bridge emit|verify` covers Trace-Safety G6: mapping Savvy signed-v1
 * receipts, Savvy legacy hash-only records, Dirgha decision receipts and
 * Abundance order/escrow receipts into canonical
 * `dirgha.receipt-chain-entry/v1` entries, and offline verification of the
 * chain, source digest binding, kind/meaning validation and native source
 * verification. Legacy or unsigned sources stay `legacy-unchecked`.
 * `ai-incident verify|deadlines|draft|role` and `ai-log adapt|export|verify`
 * cover Trace-Safety G13: the AI incident record, role classification per
 * intended purpose, AI Act Art. 73 deadlines (via the G4 engine), the
 * notification draft (always DRAFT, externalFiling false), and the
 * logging/records adapter with controlled retention and reissue persistence.
 * No external filing is performed.
 *
 * `ai verify <pack.json>` verifies an `evidence.ai-governance-pack/1` pack
 * offline (AI system record, GPAI model record, oversight events, change
 * binding); `ai classify <input.json>` classifies one real deployment; and
 * `ai applicability --deployment-profile <profile>` reports obligation
 * applicability dates. `legal_conformance` is always `NOT_ASSESSED`.
 * `vulnerability intake|support|deadlines|advisory|report|verify` covers
 * Trace-Safety G12: CRA vulnerability report intake, support-period
 * evaluation, CRA Art. 14 deadline computation, escaped security advisory
 * drafts, CRA report pack drafts and offline verification. No external
 * filing or public disclosure is performed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFile, stat, writeFile } from "node:fs/promises";
import { createPublicKey, type KeyObject } from "node:crypto";
import { dirname, join } from "node:path";
import { stdout, stderr } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import {
  AI_DEPLOYMENT_PROFILES,
  BRIDGE_SOURCE_FORMATS,
  BridgeInputError,
  EvidenceLedger,
  ReleaseInputError,
  adaptAiLogRecord,
  aiActApplicability,
  aiLogBindingFromIncident,
  buildAiIncidentDraft,
  buildCraReportPack,
  buildIncidentReportPack,
  buildSecurityAdvisory,
  classifyAiDeployment,
  computeAiIncidentDeadlines,
  computeIncidentDeadlines,
  computeVulnerabilityDeadlines,
  createAiLogExport,
  createEvidenceBundle,
  createVulnerabilityReport,
  detectBridgeSource,
  emitBridgeEntry,
  escapeReleaseReportText,
  evidenceLedgerPath,
  exportBridgeEntries,
  exportJsonl,
  evaluateSupportPeriod,
  parseBridgeEntries,
  parseAiRoleClassification,
  parseDoraExtensionOptions,
  parseEvidenceBundle,
  parseJsonl,
  releaseKeyValidityError,
  renderAiGovernanceReportText,
  renderAiIncidentVerificationText,
  renderAiLogVerificationText,
  renderAiRoleClassificationText,
  renderAuthorityReportText,
  renderBridgeReportText,
  renderIncidentDeadlinesText,
  renderIncidentVerificationText,
  renderReleaseAuthorityReportText,
  renderReleaseReportText,
  renderVulnerabilityVerificationText,
  signAiIncidentDraft,
  signAiLogExport,
  signAiRoleClassification,
  verifyAiGovernancePack,
  verifyAiIncident,
  verifyAiLogExport,
  verifyAuthorityAttestation,
  verifyBridgeChain,
  verifyBundle,
  verifyIncidentCase,
  verifyReleaseAuthority,
  verifyReleaseDossier,
  verifyReleaseWithAuthority,
  verifyVulnerabilityCase,
  timestampMs,
  type AdvisoryPublicationState,
  type AiDeploymentProfile,
  type AiLogAdaptOptions,
  type AiLogBinding,
  type AiLogSourceFormat,
  type BridgeSourceFormat,
  type CraReportStage,
  type DoraExtensionOptions,
  type IncidentReportStage,
} from "../../evidence/index.js";
import { canonicalizeJcs } from "../../evidence/canonical.js";
import type { ChainEntry } from "../../receipts/schema.js";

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
         [--dora-extension <path> | --dora-extension-eligible <all|none|stages>
          [--dora-extension-holidays <YYYY-MM-DD,...>] [--dora-extension-utc-offset <minutes>]]
         [--key-validity-at-signing] [--now <RFC3339>] [--out <report.json>] [--text]
      Verify an evidence.incident/1 case, its append-only signed timeline and
      an optional signed DORA report pack draft offline. Reports verified and
      complete separately; legal_conformance is always NOT_ASSESSED and
      externalFiling is always false. A signed pack's recorded report context
      and DORA extension inputs are used for verification; supplied
      --report-context/--dora-extension-* options are compared against them.
      Exit 0 verified and complete, 1 verification or completeness failure,
      2 invalid input.
  incident deadlines <case.json> [--dora-extension <path> | --dora-extension-eligible <all|none|stages>
         [--dora-extension-holidays <YYYY-MM-DD,...>] [--dora-extension-utc-offset <minutes>]]
         [--now <RFC3339>] [--out <deadlines.json>] [--text]
      Compute per-regime incident deadlines (DORA, GDPR, NIS2/BSIG, CRA,
      AI Act) from the case classification and notification records. DORA
      Art. 5(4)-(6) extension options apply to the operative deadline status.
  incident report <case.json> --stage initial|intermediate|final
         [--report-context <context.json>]
         [--dora-extension <path> | --dora-extension-eligible <all|none|stages>
          [--dora-extension-holidays <YYYY-MM-DD,...>] [--dora-extension-utc-offset <minutes>]]
         [--now <RFC3339>] [--out <pack.json>] [--text]
      Build an unsigned DORA report pack draft (status DRAFT, externalFiling
      false, unknowns preserved) recording any DORA extension inputs.
      --text prints the escaped draft report.
  bridge emit <source.json|source.jsonl> --source <format>
         --bridge-key <private.pem> --bridge-key-id <id>
         [--source-trust-store <trust.json>] [--now <RFC3339>]
         [--seq <n>] [--prev-hash <hex>] [--out <entries.jsonl>]
      Map source record(s) into canonical dirgha.receipt-chain-entry/v1
      entries (kind evidence.bridge). --source is one of savvy.signed-v1,
      savvy.legacy-hash-chain, dirgha.decision-receipt or
      abundance.order-receipt. Savvy inputs are JSONL (signed-v1 lines must
      equal their RFC 8785 canonical encoding); Dirgha and Abundance inputs
      are JSON objects or arrays. Native verification runs before emitting;
      an unverifiable source is refused. Exit 0 emitted, 2 invalid input.
  bridge verify <entries.jsonl> (--trust-store <bridge-trust.json> | --bridge-public-key <public.pem>)
         [--source-trust-store <trust.json>] [--now <RFC3339>]
         [--out <report.json>] [--text]
      Verify canonical bridge entries offline: chain linkage, canonical
      receipt signatures, source digest binding, kind/meaning validation and
      native source verification. Reports per-entry state verified |
      legacy-unchecked | failed; legal_conformance is always NOT_ASSESSED.
      Exit 0 every entry verified, 1 any legacy-unchecked or failed, 2
      invalid input.
  ai verify <pack.json> --trust-store <trust.json>
         [--key-validity-at-signing] [--now <RFC3339>] [--out <report.json>] [--text]
      Verify an evidence.ai-governance-pack/1 pack offline: AI system record,
      GPAI model record, oversight events and change binding. Reports
      verified and complete separately; legal_conformance is always
      NOT_ASSESSED. --key-validity-at-signing evaluates each signing key at
      its signature's signing time (historical trust) instead of the
      verification clock. Exit 0 verified and complete, 1 verification or
      completeness failure, 2 invalid input.
  ai classify <input.json> [--out <classification.json>] [--text]
      Classify one real deployment (evidence.ai-system/1 classification):
      GPAI-only, Annex III hiring, Art. 6(3) exempt or transparency-only.
      A deploymentId is required; a target sector is not a classification
      basis. Exit 0 on success, 2 invalid input.
  ai applicability --deployment-profile <profile> [--now <RFC3339>]
         [--out <applicability.json>] [--text]
      Report AI Act obligation applicability dates for a deployment profile
      (GPAI 2025-08-02, Art. 50 transparency 2026-08-02, Annex III high-risk
      2027-12-02). Exit 0 on success, 2 invalid input.
  vulnerability intake <input.json> [--out <report.json>] [--text]
      Build an unsigned evidence.vulnerability-report/1 intake record from a
      JSON input (optionally including a supportPeriod object). A report
      outside the support period is recorded with support.flagged true.
  vulnerability support <support-period.json> [--at <RFC3339>] [--now <RFC3339>] [--text]
      Evaluate an evidence.support-period/1 commitment at a time (default
      --at, then --now, then the local clock). Reports IN_SUPPORT,
      OUT_OF_SUPPORT, NOT_YET_IN_SUPPORT and CRA Art. 13(8) warnings.
  vulnerability deadlines <report.json> [--now <RFC3339>] [--out <deadlines.json>] [--text]
      Compute the CRA Art. 14 clocks (24h early warning, 72h notification,
      14-day vulnerability final after a remedy is available, or one-month
      severe-incident final after the 72h notification) by reusing the G4
      deadline engine. Art. 14(2) clocks are NOT_APPLICABLE unless the
      vulnerability is actively exploited.
  vulnerability advisory <report.json> [--advisory-id <id>]
         [--publication-state DRAFT|PUBLISHED] [--published-at <RFC3339>]
         [--not-affected-statement <text> --not-affected-evidence <id,...>]
         [--now <RFC3339>] [--out <advisory.json>] [--text]
      Build an unsigned escaped evidence.security-advisory/1 draft (DRAFT by
      default). A NOT_AFFECTED statement requires both an explicit statement
      and evidence refs that resolve to the report's evidenceRefs.
  vulnerability report <report.json> --stage early_warning|notification_72h|final
         [--now <RFC3339>] [--out <pack.json>] [--text]
      Build an unsigned evidence.cra-report-pack/1 draft (status DRAFT,
      externalFiling false, legal_conformance NOT_ASSESSED, escaped text and
      HTML). Missing customer evidence blocks the final report.
  vulnerability verify <report.json> --trust-store <trust.json>
         [--support-period <support.json>] [--advisory <advisory.json>]
         [--report-pack <pack.json>] [--stage early_warning|notification_72h|final]
         [--key-validity-at-signing] [--now <RFC3339>] [--out <report.json>] [--text]
      Verify an evidence.vulnerability-report/1 record and optional signed
      support-period, advisory and CRA report pack drafts offline. Reports
      verified and complete separately; legal_conformance is always
      NOT_ASSESSED and externalFiling is always false. Exit 0 verified and
      complete, 1 verification or completeness failure, 2 invalid input.
  ai-incident verify <record.json> --trust-store <trust.json>
         [--log-export <export.json>] [--case <g4-case.json>]
         [--timeline <timeline.jsonl|timeline.json>] [--draft <draft.json>]
         [--key-validity-at-signing] [--now <RFC3339>] [--out <report.json>] [--text]
      Verify an evidence.ai-incident/1 record, its role classification and
      optional linked G4 case/timeline, signed log export and signed Art. 73
      notification draft offline. Reports verified and complete separately;
      legal_conformance is always NOT_ASSESSED and externalFiling is always
      false. Exit 0 verified and complete, 1 verification or completeness
      failure, 2 invalid input.
  ai-incident deadlines <record.json> [--now <RFC3339>] [--out <deadlines.json>] [--text]
      Compute AI Act Art. 73 deadlines (15 days normally, 2 days widespread
      or critical-infrastructure disruption, 10 days death) via the G4 engine.
  ai-incident draft <record.json> [--key <private.pem> --key-id <id>]
         [--now <RFC3339>] [--out <draft.json>] [--text]
      Build an AI Act serious-incident notification draft (status DRAFT,
      externalFiling false, legal_conformance NOT_ASSESSED, unknowns
      preserved). --text prints the escaped draft.
  ai-incident role <role.json> [--key <private.pem> --key-id <id>]
         [--out <role.json>] [--text]
      Validate (and optionally sign) an evidence.ai-role-classification/1
      record asserting provider or deployer per intended purpose.
  ai-log adapt <source.json> --source <format> --retention <policy>
         [--logical-id <id>] [--options <options.json>] [--incident <record.json>]
         [--supersedes <previous-record.json>] [--reissue-reason <text>]
         [--now <RFC3339>] [--out <record.json>]
      Adapt a source log record (savvy.signed-v1, savvy.legacy-hash-chain,
      dirgha.decision-receipt, model-version-record, policy-version-record,
      other) into an evidence.ai-log-record/1 record preserving required
      fields and provenance, with controlled retention (ART_19_PROVIDER,
      ART_26_DEPLOYER or CUSTOM; at least six months for high-risk logs).
  ai-log export <records.json|records.jsonl> --export-id <id>
         [--incident <record.json>] [--key <private.pem> --key-id <id>]
         [--now <RFC3339>] [--out <export.json>]
      Build (and optionally sign) an evidence.ai-log-export/1 export with a
      hash chain, retention summary and reissue persistence.
  ai-log verify <export.json> --trust-store <trust.json>
         [--incident <record.json>] [--key-validity-at-signing]
         [--now <RFC3339>] [--out <report.json>] [--text]
      Verify an evidence.ai-log-export/1 export offline: signature, chain,
      source digests, field provenance, retention minimums, reissue
      persistence and optional incident binding. Exit 0 verified and
      complete, 1 verification or completeness failure, 2 invalid input.
  path
      Print the local evidence ledger path.

Options:
  --out <path>          Write the exported bundle or verification report to this file.
  --in <path>           Verify a bundle file instead of the local ledger.
  --key <path>          Trusted Ed25519 public key PEM for bundle verification.
  --profile <path>      Release profile JSON (evidence.release-profile/1).
  --trust-store <path>  Trust store JSON (evidence.trust-store/1) for release dossiers
                        and bridge verify.
  --anchor <path>       External anchor JSON (evidence.anchor/1), supplied separately
                        from the dossier package.
  --max-anchor-age-ms <ms>
                        Maximum anchor age in milliseconds relative to the
                        verification clock; an older anchor fails anchor.stale.
  --deployment <path>   Deployed-instance receipt JSON (evidence.deployment/1).
  --rollback <path>     Rollback or safe-stop receipt JSON (evidence.rollback/1).
  --timeline <path>     Incident timeline JSONL or JSON array (evidence.incident-timeline-event/1).
  --stage <stage>       Report stage: initial, intermediate, final (incident)
                        or early_warning, notification_72h, final (CRA).
  --report-context <path>  Customer-supplied DORA report context JSON.
  --report-pack <path>  Signed report pack JSON (evidence.incident-report-pack/1
                        or evidence.cra-report-pack/1).
  --support-period <path>  Signed support-period JSON (evidence.support-period/1).
  --advisory <path>     Signed security advisory JSON (evidence.security-advisory/1).
  --advisory-id <id>    Advisory identifier for vulnerability advisory.
  --publication-state <DRAFT|PUBLISHED>  Advisory publication state (default DRAFT).
  --published-at <RFC3339>  Publication time; required when state is PUBLISHED.
  --not-affected-statement <text>  Explicit not-affected statement (requires evidence).
  --not-affected-evidence <id,...>  Evidence refs justifying a not-affected statement.
  --at <RFC3339>        Evaluation time for vulnerability support.
  --dora-extension <path>  DORA RTS 2025/301 Art. 5(4)-(6) extension options JSON.
  --dora-extension-eligible <all|none|stages>
                        Eligible stages: all, none, or a comma-separated list of
                        initial, intermediate, final (Art. 5(5)/(6) carve-outs).
  --dora-extension-holidays <YYYY-MM-DD,...>
                        Bank holidays in the reporting entity's Member State.
  --dora-extension-utc-offset <minutes>
                        Fixed UTC offset in minutes for noon of the next working day.
  --key-validity-at-signing
                        Evaluate signing keys at each signature's signing time
                        (historical trust) instead of the verification clock.
  --key-id <id>         Signing key id for ai-incident draft|role and ai-log export.
  --log-export <path>   Signed AI log export JSON (evidence.ai-log-export/1).
  --case <path>         Linked G4 incident case JSON (evidence.incident/1).
  --draft <path>        Signed AI Act notification draft JSON (evidence.ai-incident-draft/1).
  --incident <path>     AI incident record JSON (evidence.ai-incident/1).
  --source <format>     Source format. Bridge: savvy.signed-v1, savvy.legacy-hash-chain,
                        dirgha.decision-receipt or abundance.order-receipt. AI log:
                        savvy.signed-v1, savvy.legacy-hash-chain, dirgha.decision-receipt,
                        model-version-record, policy-version-record or other.
  --logical-id <id>     Stable logical id for a log record across reissues.
  --retention <policy>  Log retention policy: ART_19_PROVIDER, ART_26_DEPLOYER or CUSTOM.
  --options <path>      Log adapt options JSON (binding, retention, reissueReason, unknowns).
  --supersedes <path>   Previous log record JSON when reissuing a log.
  --reissue-reason <text>  Reason for reissuing a log record.
  --export-id <id>      Export id for ai-log export.
  --authority-policy <path>  Authority policy JSON (evidence.authority-policy/1) for verify.
  --authority-root <path>    Pinned root public key PEM for verify with authority policy.
  --policy <path>       Authority policy JSON for the authority command.
  --root <path>         Pinned root public key PEM for the authority command.
  --bridge-key <path>   Bridge Ed25519 private key PEM for bridge emit.
  --bridge-key-id <id>  Bridge signing key id for bridge emit.
  --bridge-public-key <path>  Pinned bridge Ed25519 public key PEM for bridge verify
                        (instead of --trust-store).
  --source-trust-store <path>  Source trust store JSON (evidence.trust-store/1 or
                        dirgha.trace-safety-trust-store/v1) for native source verification.
  --seq <n>             Starting chain sequence for bridge emit (default 0).
  --prev-hash <hex>     Previous entry hash when appending to an existing bridge chain.
  --deployment-profile <profile>  Deployment profile for ai applicability:
                        gpai-only, annex-iii-hiring, annex-iii-exempt or
                        transparency-only.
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
  readonly stage?: string;
  readonly reportContext?: string;
  readonly reportPack?: string;
  readonly supportPeriod?: string;
  readonly advisory?: string;
  readonly advisoryId?: string;
  readonly publicationState?: string;
  readonly publishedAt?: string;
  readonly notAffectedStatement?: string;
  readonly notAffectedEvidence?: string;
  readonly at?: string;
  readonly doraExtension?: string;
  readonly doraExtensionEligible?: string;
  readonly doraExtensionHolidays?: string;
  readonly doraExtensionUtcOffset?: number;
  readonly keyValidityAtSigning: boolean;
  readonly keyId?: string;
  readonly logExport?: string;
  readonly casePath?: string;
  readonly draft?: string;
  readonly incident?: string;
  readonly source?: string;
  readonly logicalId?: string;
  readonly retention?: string;
  readonly options?: string;
  readonly supersedes?: string;
  readonly reissueReason?: string;
  readonly exportId?: string;
  readonly authorityPolicy?: string;
  readonly authorityRoot?: string;
  readonly policy?: string;
  readonly root?: string;
  readonly deploymentProfile?: string;
  readonly subjectDigest?: string;
  readonly bridgeKey?: string;
  readonly bridgeKeyId?: string;
  readonly bridgePublicKey?: string;
  readonly sourceTrustStore?: string;
  readonly seq?: number;
  readonly prevHash?: string;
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
  let stage: string | undefined;
  let reportContext: string | undefined;
  let reportPack: string | undefined;
  let supportPeriod: string | undefined;
  let advisory: string | undefined;
  let advisoryId: string | undefined;
  let publicationState: string | undefined;
  let publishedAt: string | undefined;
  let notAffectedStatement: string | undefined;
  let notAffectedEvidence: string | undefined;
  let at: string | undefined;
  let doraExtension: string | undefined;
  let doraExtensionEligible: string | undefined;
  let doraExtensionHolidays: string | undefined;
  let doraExtensionUtcOffset: number | undefined;
  let keyValidityAtSigning = false;
  let keyId: string | undefined;
  let logExport: string | undefined;
  let casePath: string | undefined;
  let draft: string | undefined;
  let incident: string | undefined;
  let source: string | undefined;
  let logicalId: string | undefined;
  let retention: string | undefined;
  let options: string | undefined;
  let supersedes: string | undefined;
  let reissueReason: string | undefined;
  let exportId: string | undefined;
  let authorityPolicy: string | undefined;
  let authorityRoot: string | undefined;
  let policy: string | undefined;
  let root: string | undefined;
  let deploymentProfile: string | undefined;
  let subjectDigest: string | undefined;
  let bridgeKey: string | undefined;
  let bridgeKeyId: string | undefined;
  let bridgePublicKey: string | undefined;
  let sourceTrustStore: string | undefined;
  let seq: number | undefined;
  let prevHash: string | undefined;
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
        supportPeriod,
        advisory,
        advisoryId,
        publicationState,
        publishedAt,
        notAffectedStatement,
        notAffectedEvidence,
        at,
        doraExtension,
        doraExtensionEligible,
        doraExtensionHolidays,
        doraExtensionUtcOffset,
        keyValidityAtSigning,
        keyId,
        logExport,
        casePath,
        draft,
        incident,
        source,
        logicalId,
        retention,
        options,
        supersedes,
        reissueReason,
        exportId,
        authorityPolicy,
        authorityRoot,
        policy,
        root,
        deploymentProfile,
        subjectDigest,
        bridgeKey,
        bridgeKeyId,
        bridgePublicKey,
        sourceTrustStore,
        seq,
        prevHash,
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
      if (
        value === "initial" ||
        value === "intermediate" ||
        value === "final" ||
        value === "early_warning" ||
        value === "notification_72h"
      ) {
        stage = value;
      } else {
        errors.push(
          "--stage must be initial, intermediate or final (incident) or early_warning, notification_72h, final (CRA)",
        );
      }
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
    if (argument === "--support-period") {
      supportPeriod = argv[++index];
      if (!supportPeriod) errors.push("--support-period requires a path");
      continue;
    }
    if (argument === "--advisory") {
      advisory = argv[++index];
      if (!advisory) errors.push("--advisory requires a path");
      continue;
    }
    if (argument === "--advisory-id") {
      advisoryId = argv[++index];
      if (!advisoryId) errors.push("--advisory-id requires a value");
      continue;
    }
    if (argument === "--publication-state") {
      const value = argv[++index];
      if (value === "DRAFT" || value === "PUBLISHED") publicationState = value;
      else errors.push("--publication-state must be DRAFT or PUBLISHED");
      continue;
    }
    if (argument === "--published-at") {
      publishedAt = argv[++index];
      if (!publishedAt) errors.push("--published-at requires an RFC 3339 timestamp");
      continue;
    }
    if (argument === "--not-affected-statement") {
      notAffectedStatement = argv[++index];
      if (!notAffectedStatement) errors.push("--not-affected-statement requires text");
      continue;
    }
    if (argument === "--not-affected-evidence") {
      notAffectedEvidence = argv[++index];
      if (!notAffectedEvidence) {
        errors.push("--not-affected-evidence requires a comma-separated list of evidence ids");
      }
      continue;
    }
    if (argument === "--at") {
      at = argv[++index];
      if (!at) errors.push("--at requires an RFC 3339 timestamp");
      continue;
    }
    if (argument === "--dora-extension") {
      doraExtension = argv[++index];
      if (!doraExtension) errors.push("--dora-extension requires a path");
      continue;
    }
    if (argument === "--dora-extension-eligible") {
      const value = argv[++index];
      if (!value) {
        errors.push("--dora-extension-eligible requires all, none or a stage list");
      } else if (value === "all" || value === "none") {
        doraExtensionEligible = value;
      } else {
        const tokens = value.split(",").map((token) => token.trim()).filter((token) => token.length > 0);
        if (
          tokens.length === 0 ||
          tokens.some((token) => token !== "initial" && token !== "intermediate" && token !== "final")
        ) {
          errors.push(
            "--dora-extension-eligible must be all, none or a comma-separated list of initial, intermediate, final",
          );
        } else {
          doraExtensionEligible = value;
        }
      }
      continue;
    }
    if (argument === "--dora-extension-holidays") {
      const value = argv[++index];
      if (!value) {
        errors.push("--dora-extension-holidays requires a comma-separated list of YYYY-MM-DD dates");
      } else {
        const days = value.split(",").map((day) => day.trim()).filter((day) => day.length > 0);
        if (days.length === 0 || days.some((day) => !/^\d{4}-\d{2}-\d{2}$/.test(day))) {
          errors.push("--dora-extension-holidays must be a comma-separated list of YYYY-MM-DD dates");
        } else {
          doraExtensionHolidays = value;
        }
      }
      continue;
    }
    if (argument === "--dora-extension-utc-offset") {
      const value = argv[++index];
      const parsedValue = value === undefined ? Number.NaN : Number(value);
      if (!Number.isSafeInteger(parsedValue) || parsedValue < -720 || parsedValue > 840) {
        errors.push("--dora-extension-utc-offset must be an integer between -720 and 840");
      } else {
        doraExtensionUtcOffset = parsedValue;
      }
      continue;
    }
    if (argument === "--key-validity-at-signing") {
      keyValidityAtSigning = true;
      continue;
    }
    if (argument === "--key-id") {
      keyId = argv[++index];
      if (!keyId) errors.push("--key-id requires an id");
      continue;
    }
    if (argument === "--log-export") {
      logExport = argv[++index];
      if (!logExport) errors.push("--log-export requires a path");
      continue;
    }
    if (argument === "--case") {
      casePath = argv[++index];
      if (!casePath) errors.push("--case requires a path");
      continue;
    }
    if (argument === "--draft") {
      draft = argv[++index];
      if (!draft) errors.push("--draft requires a path");
      continue;
    }
    if (argument === "--incident") {
      incident = argv[++index];
      if (!incident) errors.push("--incident requires a path");
      continue;
    }
    if (argument === "--source") {
      source = argv[++index];
      if (!source) errors.push("--source requires a format");
      continue;
    }
    if (argument === "--logical-id") {
      logicalId = argv[++index];
      if (!logicalId) errors.push("--logical-id requires an id");
      continue;
    }
    if (argument === "--retention") {
      retention = argv[++index];
      if (!retention) errors.push("--retention requires a policy");
      continue;
    }
    if (argument === "--options") {
      options = argv[++index];
      if (!options) errors.push("--options requires a path");
      continue;
    }
    if (argument === "--supersedes") {
      supersedes = argv[++index];
      if (!supersedes) errors.push("--supersedes requires a path");
      continue;
    }
    if (argument === "--reissue-reason") {
      reissueReason = argv[++index];
      if (!reissueReason) errors.push("--reissue-reason requires text");
      continue;
    }
    if (argument === "--export-id") {
      exportId = argv[++index];
      if (!exportId) errors.push("--export-id requires an id");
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
    if (argument === "--deployment-profile") {
      const value = argv[++index];
      if (!value) {
        errors.push("--deployment-profile requires a profile name");
      } else if (!(AI_DEPLOYMENT_PROFILES as readonly string[]).includes(value)) {
        errors.push(`--deployment-profile must be one of ${AI_DEPLOYMENT_PROFILES.join(", ")}`);
      } else {
        deploymentProfile = value;
      }
      continue;
    }
    if (argument === "--subject-digest") {
      subjectDigest = argv[++index];
      if (!subjectDigest) errors.push("--subject-digest requires a sha256:<64 hex> digest");
      continue;
    }
    if (argument === "--bridge-key") {
      bridgeKey = argv[++index];
      if (!bridgeKey) errors.push("--bridge-key requires a path");
      continue;
    }
    if (argument === "--bridge-key-id") {
      bridgeKeyId = argv[++index];
      if (!bridgeKeyId) errors.push("--bridge-key-id requires a key id");
      continue;
    }
    if (argument === "--bridge-public-key") {
      bridgePublicKey = argv[++index];
      if (!bridgePublicKey) errors.push("--bridge-public-key requires a path");
      continue;
    }
    if (argument === "--source-trust-store") {
      sourceTrustStore = argv[++index];
      if (!sourceTrustStore) errors.push("--source-trust-store requires a path");
      continue;
    }
    if (argument === "--seq") {
      const value = argv[++index];
      const parsedValue = value === undefined ? Number.NaN : Number(value);
      if (!Number.isSafeInteger(parsedValue) || parsedValue < 0) {
        errors.push("--seq must be a non-negative integer");
      } else {
        seq = parsedValue;
      }
      continue;
    }
    if (argument === "--prev-hash") {
      prevHash = argv[++index];
      if (!prevHash) errors.push("--prev-hash requires a 64-character hex hash");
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
    supportPeriod,
    advisory,
    advisoryId,
    publicationState,
    publishedAt,
    notAffectedStatement,
    notAffectedEvidence,
    at,
    doraExtension,
    doraExtensionEligible,
    doraExtensionHolidays,
    doraExtensionUtcOffset,
    keyValidityAtSigning,
    keyId,
    logExport,
    casePath,
    draft,
    incident,
    source,
    logicalId,
    retention,
    options,
    supersedes,
    reissueReason,
    exportId,
    authorityPolicy,
    authorityRoot,
    policy,
    root,
    deploymentProfile,
    subjectDigest,
    bridgeKey,
    bridgeKeyId,
    bridgePublicKey,
    sourceTrustStore,
    seq,
    prevHash,
    now,
    format,
    text,
    errors,
  };
}

const INCIDENT_STAGES = ["initial", "intermediate", "final"] as const;
const CRA_STAGES = ["early_warning", "notification_72h", "final"] as const;

function incidentStage(value: string | undefined): IncidentReportStage | undefined {
  if (value === undefined) return undefined;
  if ((INCIDENT_STAGES as readonly string[]).includes(value)) {
    return value as IncidentReportStage;
  }
  throw new ReleaseInputError(
    `--stage ${value} is not an incident stage (initial, intermediate, final)`,
  );
}

function craStage(value: string | undefined): CraReportStage | undefined {
  if (value === undefined) return undefined;
  if ((CRA_STAGES as readonly string[]).includes(value)) return value as CraReportStage;
  throw new ReleaseInputError(
    `--stage ${value} is not a CRA report stage (early_warning, notification_72h, final)`,
  );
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseLogRecordsInput(text: string): unknown[] {
  const trimmed = text.trim();
  if (trimmed.length === 0) return [];
  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      throw new ReleaseInputError("malformed log records JSON");
    }
    if (!Array.isArray(parsed)) {
      throw new ReleaseInputError("log records must be an array or JSONL");
    }
    return parsed;
  }
  return trimmed
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line, index) => {
      try {
        return JSON.parse(line) as unknown;
      } catch {
        throw new ReleaseInputError(`malformed log records JSONL at line ${index + 1}`);
      }
    });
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

async function resolveDoraExtension(
  parsed: ParsedArgs,
): Promise<DoraExtensionOptions | undefined> {
  const flagUsed =
    parsed.doraExtensionEligible !== undefined ||
    parsed.doraExtensionHolidays !== undefined ||
    parsed.doraExtensionUtcOffset !== undefined;
  if (parsed.doraExtension !== undefined) {
    if (flagUsed) {
      throw new ReleaseInputError(
        "--dora-extension cannot be combined with --dora-extension-eligible/--dora-extension-holidays/--dora-extension-utc-offset",
      );
    }
    const data = await readJsonFile(parsed.doraExtension, "DORA extension options");
    return parseDoraExtensionOptions(data);
  }
  if (!flagUsed) return undefined;
  if (parsed.doraExtensionEligible === undefined) {
    throw new ReleaseInputError(
      "--dora-extension-eligible is required when using --dora-extension-* flags",
    );
  }
  let eligible: boolean | { initial: boolean; intermediate: boolean; final: boolean };
  if (parsed.doraExtensionEligible === "all") {
    eligible = true;
  } else if (parsed.doraExtensionEligible === "none") {
    eligible = false;
  } else {
    const tokens = parsed.doraExtensionEligible
      .split(",")
      .map((token) => token.trim())
      .filter((token) => token.length > 0);
    eligible = {
      initial: tokens.includes("initial"),
      intermediate: tokens.includes("intermediate"),
      final: tokens.includes("final"),
    };
  }
  const options: Record<string, unknown> = { eligible };
  if (parsed.doraExtensionHolidays !== undefined) {
    options.holidays = parsed.doraExtensionHolidays
      .split(",")
      .map((day) => day.trim())
      .filter((day) => day.length > 0);
  }
  if (parsed.doraExtensionUtcOffset !== undefined) {
    options.utcOffsetMinutes = parsed.doraExtensionUtcOffset;
  }
  return parseDoraExtensionOptions(options);
}

function parseBridgeSourceInput(format: BridgeSourceFormat, text: string): unknown[] {
  if (format === "savvy.signed-v1" || format === "savvy.legacy-hash-chain") {
    const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
    if (lines.length === 0) throw new BridgeInputError("source file has no records");
    return lines.map((line, index) => {
      let record: unknown;
      try {
        record = JSON.parse(line) as unknown;
      } catch {
        throw new BridgeInputError(`malformed source JSON at line ${index + 1}`);
      }
      if (format === "savvy.signed-v1") {
        let canonical: string;
        try {
          canonical = canonicalizeJcs(record);
        } catch (error) {
          throw new BridgeInputError(
            `savvy.signed-v1 line ${index + 1} is not canonical JSON: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (canonical !== line) {
          throw new BridgeInputError(
            `savvy.signed-v1 line ${index + 1} is not canonical RFC 8785 JSON`,
          );
        }
      }
      return record;
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new BridgeInputError("malformed source JSON");
  }
  if (Array.isArray(parsed)) {
    if (parsed.length === 0) throw new BridgeInputError("source array is empty");
    return parsed;
  }
  return [parsed];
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
          const doraExtension = await resolveDoraExtension(parsed);
          const report = verifyIncidentCase(caseData, timelineText, trustStoreData, {
            now: parsed.now,
            stage: incidentStage(parsed.stage),
            reportContext: reportContextData,
            reportPack: reportPackData,
            doraExtension,
            keyValidityAt: parsed.keyValidityAtSigning
              ? (key, signedAt) => releaseKeyValidityError(key, timestampMs(signedAt) * 1000)
              : undefined,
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
          const doraExtension = await resolveDoraExtension(parsed);
          const deadlines = computeIncidentDeadlines(caseData, {
            now: parsed.now,
            doraExtension,
          });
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
          const incidentReportStage = incidentStage(parsed.stage);
          if (!incidentReportStage) {
            stderr.write(
              "dirgha evidence incident report requires --stage initial|intermediate|final\n",
            );
            return 2;
          }
          const caseData = await readJsonFile(parsed.positionals[1]!, "incident case");
          const reportContextData = parsed.reportContext
            ? await readJsonFile(parsed.reportContext, "report context")
            : undefined;
          const doraExtension = await resolveDoraExtension(parsed);
          const pack = buildIncidentReportPack(caseData, {
            stage: incidentReportStage,
            reportContext: reportContextData,
            now: parsed.now,
            doraExtension,
          });
          const output = parsed.text ? pack.draftText : `${JSON.stringify(pack, null, 2)}\n`;
          if (parsed.out) await writeFile(parsed.out, output, "utf8");
          else stdout.write(output);
          return 0;
        }
        stderr.write(`Unknown incident command: ${subcommand ?? "(missing)"}\n${HELP}`);
        return 2;
      }
      if (parsed.command === "vulnerability") {
        const subcommand = parsed.positionals[0];
        if (subcommand === "intake") {
          if (parsed.positionals.length !== 2) {
            stderr.write("dirgha evidence vulnerability intake requires <input.json>\n");
            return 2;
          }
          const inputData = await readJsonFile(parsed.positionals[1]!, "vulnerability input");
          const report = createVulnerabilityReport(inputData as never);
          const output = parsed.text
            ? `Vulnerability report ${report.reportId}\nSupport status: ${report.support.status} (flagged: ${report.support.flagged ? "true" : "false"})\nSeverity: ${report.severity} · Exploitation: ${report.exploitation}\n`
            : `${JSON.stringify(report, null, 2)}\n`;
          if (parsed.out) await writeFile(parsed.out, output, "utf8");
          else stdout.write(output);
          return 0;
        }
        if (subcommand === "support") {
          if (parsed.positionals.length !== 2) {
            stderr.write(
              "dirgha evidence vulnerability support requires <support-period.json>\n",
            );
            return 2;
          }
          const supportData = await readJsonFile(
            parsed.positionals[1]!,
            "support period",
          );
          const at = parsed.at ?? parsed.now ?? new Date().toISOString();
          const evaluation = evaluateSupportPeriod(supportData, at);
          const output = parsed.text
            ? `Support period ${evaluation.supportPeriodId}\nAt: ${evaluation.at}\nStatus: ${evaluation.status} (flagged: ${evaluation.flagged ? "true" : "false"})\nSupport: ${evaluation.supportStart} .. ${evaluation.supportEnd}\nFive-year baseline end: ${evaluation.fiveYearBaselineEnd} (met: ${evaluation.meetsFiveYearBaseline ? "true" : "false"})\nWarnings:\n${evaluation.warnings.length === 0 ? "  (none)" : evaluation.warnings.map((warning) => `  - ${warning}`).join("\n")}\n`
            : `${JSON.stringify(evaluation, null, 2)}\n`;
          if (parsed.out) await writeFile(parsed.out, output, "utf8");
          else stdout.write(output);
          return 0;
        }
        if (subcommand === "deadlines") {
          if (parsed.positionals.length !== 2) {
            stderr.write(
              "dirgha evidence vulnerability deadlines requires <report.json>\n",
            );
            return 2;
          }
          const reportData = await readJsonFile(parsed.positionals[1]!, "vulnerability report");
          const deadlines = computeVulnerabilityDeadlines(reportData, { now: parsed.now });
          const output = parsed.text
            ? renderIncidentDeadlinesText(deadlines)
            : `${JSON.stringify(deadlines, null, 2)}\n`;
          if (parsed.out) await writeFile(parsed.out, output, "utf8");
          else stdout.write(output);
          return 0;
        }
        if (subcommand === "advisory") {
          if (parsed.positionals.length !== 2) {
            stderr.write("dirgha evidence vulnerability advisory requires <report.json>\n");
            return 2;
          }
          const reportData = await readJsonFile(parsed.positionals[1]!, "vulnerability report");
          const options: Record<string, unknown> = { now: parsed.now };
          if (parsed.advisoryId !== undefined) options.advisoryId = parsed.advisoryId;
          if (parsed.publicationState !== undefined) {
            options.publicationState = parsed.publicationState as AdvisoryPublicationState;
          }
          if (parsed.publishedAt !== undefined) options.publishedAt = parsed.publishedAt;
          if (
            parsed.notAffectedStatement !== undefined ||
            parsed.notAffectedEvidence !== undefined
          ) {
            if (
              parsed.notAffectedStatement === undefined ||
              parsed.notAffectedEvidence === undefined
            ) {
              throw new ReleaseInputError(
                "--not-affected-statement and --not-affected-evidence must be supplied together",
              );
            }
            options.notAffected = {
              statement: parsed.notAffectedStatement,
              evidenceRefs: parsed.notAffectedEvidence
                .split(",")
                .map((ref) => ref.trim())
                .filter((ref) => ref.length > 0),
            };
          }
          const advisory = buildSecurityAdvisory(reportData, options as never);
          const output = parsed.text
            ? advisory.advisoryText
            : `${JSON.stringify(advisory, null, 2)}\n`;
          if (parsed.out) await writeFile(parsed.out, output, "utf8");
          else stdout.write(output);
          return 0;
        }
        if (subcommand === "report") {
          if (parsed.positionals.length !== 2) {
            stderr.write("dirgha evidence vulnerability report requires <report.json>\n");
            return 2;
          }
          const stage = craStage(parsed.stage);
          if (!stage) {
            stderr.write(
              "dirgha evidence vulnerability report requires --stage early_warning|notification_72h|final\n",
            );
            return 2;
          }
          const reportData = await readJsonFile(parsed.positionals[1]!, "vulnerability report");
          const pack = buildCraReportPack(reportData, { stage, now: parsed.now });
          const output = parsed.text ? pack.draftText : `${JSON.stringify(pack, null, 2)}\n`;
          if (parsed.out) await writeFile(parsed.out, output, "utf8");
          else stdout.write(output);
          return 0;
        }
        if (subcommand === "verify") {
          if (parsed.positionals.length !== 2) {
            stderr.write("dirgha evidence vulnerability verify requires <report.json>\n");
            return 2;
          }
          if (!parsed.trustStore) {
            stderr.write(
              "dirgha evidence vulnerability verify requires --trust-store <trust.json>\n",
            );
            return 2;
          }
          const reportData = await readJsonFile(parsed.positionals[1]!, "vulnerability report");
          const trustStoreData = await readJsonFile(parsed.trustStore, "trust store");
          const supportPeriodData = parsed.supportPeriod
            ? await readJsonFile(parsed.supportPeriod, "support period")
            : undefined;
          const advisoryData = parsed.advisory
            ? await readJsonFile(parsed.advisory, "security advisory")
            : undefined;
          const reportPackData = parsed.reportPack
            ? await readJsonFile(parsed.reportPack, "CRA report pack")
            : undefined;
          const report = verifyVulnerabilityCase(reportData, trustStoreData, {
            now: parsed.now,
            stage: craStage(parsed.stage),
            supportPeriod: supportPeriodData,
            advisory: advisoryData,
            reportPack: reportPackData,
            keyValidityAt: parsed.keyValidityAtSigning
              ? (key, signedAt) => releaseKeyValidityError(key, timestampMs(signedAt) * 1000)
              : undefined,
          });
          const output = parsed.text
            ? renderVulnerabilityVerificationText(report)
            : `${JSON.stringify(report, null, 2)}\n`;
          if (parsed.out) await writeFile(parsed.out, output, "utf8");
          else stdout.write(output);
          return report.verified && report.complete ? 0 : 1;
        }
        stderr.write(`Unknown vulnerability command: ${subcommand ?? "(missing)"}\n${HELP}`);
        return 2;
      }
      if (parsed.command === "ai-incident") {
        const subcommand = parsed.positionals[0];
        if (subcommand === "verify") {
          if (parsed.positionals.length !== 2) {
            stderr.write("dirgha evidence ai-incident verify requires <record.json>\n");
            return 2;
          }
          if (!parsed.trustStore) {
            stderr.write(
              "dirgha evidence ai-incident verify requires --trust-store <trust.json>\n",
            );
            return 2;
          }
          if (parsed.timeline && !parsed.casePath) {
            stderr.write("--timeline requires --case <g4-case.json>\n");
            return 2;
          }
          const recordData = await readJsonFile(parsed.positionals[1]!, "AI incident record");
          const trustStoreData = await readJsonFile(parsed.trustStore, "trust store");
          const logExportData = parsed.logExport
            ? await readJsonFile(parsed.logExport, "log export")
            : undefined;
          const caseData = parsed.casePath
            ? await readJsonFile(parsed.casePath, "G4 incident case")
            : undefined;
          const timelineText = parsed.timeline
            ? await readTextFile(parsed.timeline, "G4 incident timeline")
            : undefined;
          const draftData = parsed.draft
            ? await readJsonFile(parsed.draft, "AI incident draft")
            : undefined;
          const report = verifyAiIncident(recordData, {
            now: parsed.now,
            trustStore: trustStoreData,
            logExport: logExportData,
            case: caseData,
            timeline: timelineText,
            draft: draftData,
            keyValidityAt: parsed.keyValidityAtSigning
              ? (key, signedAt) => releaseKeyValidityError(key, timestampMs(signedAt) * 1000)
              : undefined,
          });
          const output = parsed.text
            ? renderAiIncidentVerificationText(report)
            : `${JSON.stringify(report, null, 2)}\n`;
          if (parsed.out) await writeFile(parsed.out, output, "utf8");
          else stdout.write(output);
          return report.verified && report.complete ? 0 : 1;
        }
        if (subcommand === "deadlines") {
          if (parsed.positionals.length !== 2) {
            stderr.write("dirgha evidence ai-incident deadlines requires <record.json>\n");
            return 2;
          }
          const recordData = await readJsonFile(parsed.positionals[1]!, "AI incident record");
          const deadlines = computeAiIncidentDeadlines(recordData, { now: parsed.now });
          const output = parsed.text
            ? renderIncidentDeadlinesText(deadlines)
            : `${JSON.stringify(deadlines, null, 2)}\n`;
          if (parsed.out) await writeFile(parsed.out, output, "utf8");
          else stdout.write(output);
          return 0;
        }
        if (subcommand === "draft") {
          if (parsed.positionals.length !== 2) {
            stderr.write("dirgha evidence ai-incident draft requires <record.json>\n");
            return 2;
          }
          if (parsed.key && !parsed.keyId) {
            stderr.write("--key requires --key-id for ai-incident draft\n");
            return 2;
          }
          if (parsed.keyId && !parsed.key) {
            stderr.write("--key-id requires --key <private.pem> for ai-incident draft\n");
            return 2;
          }
          const recordData = await readJsonFile(parsed.positionals[1]!, "AI incident record");
          let draft = buildAiIncidentDraft(recordData, { now: parsed.now });
          if (parsed.key) {
            const privateKey = await readTextFile(parsed.key, "signing key");
            draft = signAiIncidentDraft(draft, privateKey, parsed.keyId!);
          }
          const output = parsed.text ? draft.draftText : `${JSON.stringify(draft, null, 2)}\n`;
          if (parsed.out) await writeFile(parsed.out, output, "utf8");
          else stdout.write(output);
          return 0;
        }
        if (subcommand === "role") {
          if (parsed.positionals.length !== 2) {
            stderr.write("dirgha evidence ai-incident role requires <role.json>\n");
            return 2;
          }
          if (parsed.key && !parsed.keyId) {
            stderr.write("--key requires --key-id for ai-incident role\n");
            return 2;
          }
          if (parsed.keyId && !parsed.key) {
            stderr.write("--key-id requires --key <private.pem> for ai-incident role\n");
            return 2;
          }
          const roleData = await readJsonFile(parsed.positionals[1]!, "AI role classification");
          let role = parseAiRoleClassification(roleData);
          if (parsed.key) {
            const privateKey = await readTextFile(parsed.key, "signing key");
            role = signAiRoleClassification(role, privateKey, parsed.keyId!);
          }
          const output = parsed.text
            ? renderAiRoleClassificationText(role)
            : `${JSON.stringify(role, null, 2)}\n`;
          if (parsed.out) await writeFile(parsed.out, output, "utf8");
          else stdout.write(output);
          return 0;
        }
        stderr.write(`Unknown ai-incident command: ${subcommand ?? "(missing)"}\n${HELP}`);
        return 2;
      }
      if (parsed.command === "ai-log") {
        const subcommand = parsed.positionals[0];
        if (subcommand === "adapt") {
          if (parsed.positionals.length !== 2) {
            stderr.write("dirgha evidence ai-log adapt requires <source.json>\n");
            return 2;
          }
          if (!parsed.source) {
            stderr.write("dirgha evidence ai-log adapt requires --source <format>\n");
            return 2;
          }
          const sourceData = await readJsonFile(parsed.positionals[1]!, "log source");
          const optionsData = parsed.options
            ? await readJsonFile(parsed.options, "log adapt options")
            : {};
          if (!isPlainObject(optionsData)) {
            throw new ReleaseInputError("log adapt options must be an object");
          }
          const incidentData = parsed.incident
            ? await readJsonFile(parsed.incident, "AI incident record")
            : undefined;
          const supersedesData = parsed.supersedes
            ? await readJsonFile(parsed.supersedes, "previous log record")
            : undefined;
          const incidentBinding = incidentData ? aiLogBindingFromIncident(incidentData) : undefined;
          const optionsBinding = isPlainObject(optionsData.binding) ? optionsData.binding : {};
          const binding: AiLogBinding = {
            model: (optionsBinding.model ?? incidentBinding?.model ?? null) as AiLogBinding["model"],
            policy: (optionsBinding.policy ?? incidentBinding?.policy ?? null) as AiLogBinding["policy"],
            release: (optionsBinding.release ?? incidentBinding?.release ?? null) as AiLogBinding["release"],
            actor: (optionsBinding.actor ?? null) as AiLogBinding["actor"],
          };
          const optionsRetention = isPlainObject(optionsData.retention)
            ? optionsData.retention
            : {};
          const retentionPolicy = parsed.retention ?? optionsRetention.policy;
          if (typeof retentionPolicy !== "string" || retentionPolicy.length === 0) {
            stderr.write(
              "dirgha evidence ai-log adapt requires --retention <ART_19_PROVIDER|ART_26_DEPLOYER|CUSTOM> or options.retention.policy\n",
            );
            return 2;
          }
          const adaptOptions: AiLogAdaptOptions = {
            format: parsed.source as AiLogSourceFormat,
            logicalId:
              parsed.logicalId ??
              (typeof optionsData.logicalId === "string" ? optionsData.logicalId : undefined),
            recordId:
              typeof optionsData.recordId === "string" ? optionsData.recordId : undefined,
            occurredAt:
              typeof optionsData.occurredAt === "string" ? optionsData.occurredAt : undefined,
            kind: optionsData.kind as AiLogAdaptOptions["kind"],
            recordedAt:
              typeof optionsData.recordedAt === "string" ? optionsData.recordedAt : undefined,
            binding,
            retention: {
              ...(optionsRetention as Record<string, unknown>),
              policy: retentionPolicy as AiLogAdaptOptions["retention"]["policy"],
            },
            supersedes: supersedesData as AiLogAdaptOptions["supersedes"],
            reissuedAt:
              typeof optionsData.reissuedAt === "string" ? optionsData.reissuedAt : undefined,
            reissueReason:
              parsed.reissueReason ??
              (typeof optionsData.reissueReason === "string"
                ? optionsData.reissueReason
                : undefined),
            unknowns: Array.isArray(optionsData.unknowns)
              ? (optionsData.unknowns as AiLogAdaptOptions["unknowns"])
              : undefined,
            now: parsed.now,
          };
          const record = adaptAiLogRecord(sourceData, adaptOptions);
          const output = `${JSON.stringify(record, null, 2)}\n`;
          if (parsed.out) await writeFile(parsed.out, output, "utf8");
          else stdout.write(output);
          return 0;
        }
        if (subcommand === "export") {
          if (parsed.positionals.length !== 2) {
            stderr.write("dirgha evidence ai-log export requires <records.json|records.jsonl>\n");
            return 2;
          }
          if (!parsed.exportId) {
            stderr.write("dirgha evidence ai-log export requires --export-id <id>\n");
            return 2;
          }
          if (parsed.key && !parsed.keyId) {
            stderr.write("--key requires --key-id for ai-log export\n");
            return 2;
          }
          if (parsed.keyId && !parsed.key) {
            stderr.write("--key-id requires --key <private.pem> for ai-log export\n");
            return 2;
          }
          const recordsText = await readTextFile(parsed.positionals[1]!, "log records");
          const records = parseLogRecordsInput(recordsText);
          const incidentData = parsed.incident
            ? await readJsonFile(parsed.incident, "AI incident record")
            : undefined;
          const binding = incidentData ? aiLogBindingFromIncident(incidentData) : undefined;
          let exported = createAiLogExport({
            exportId: parsed.exportId,
            generatedAt: parsed.now,
            incidentId: binding?.incidentId ?? null,
            release: binding?.release ?? null,
            model: binding?.model ?? null,
            policy: binding?.policy ?? null,
            records: records as Parameters<typeof createAiLogExport>[0]["records"],
            now: parsed.now,
          });
          if (parsed.key) {
            const privateKey = await readTextFile(parsed.key, "signing key");
            exported = signAiLogExport(exported, privateKey, parsed.keyId!);
          }
          const output = `${JSON.stringify(exported, null, 2)}\n`;
          if (parsed.out) await writeFile(parsed.out, output, "utf8");
          else stdout.write(output);
          return 0;
        }
        if (subcommand === "verify") {
          if (parsed.positionals.length !== 2) {
            stderr.write("dirgha evidence ai-log verify requires <export.json>\n");
            return 2;
          }
          if (!parsed.trustStore) {
            stderr.write("dirgha evidence ai-log verify requires --trust-store <trust.json>\n");
            return 2;
          }
          const exportedData = await readJsonFile(parsed.positionals[1]!, "log export");
          const trustStoreData = await readJsonFile(parsed.trustStore, "trust store");
          const incidentData = parsed.incident
            ? await readJsonFile(parsed.incident, "AI incident record")
            : undefined;
          const report = verifyAiLogExport(exportedData, {
            now: parsed.now,
            trustStore: trustStoreData,
            incident: incidentData,
            keyValidityAt: parsed.keyValidityAtSigning
              ? (key, signedAt) => releaseKeyValidityError(key, timestampMs(signedAt) * 1000)
              : undefined,
          });
          const output = parsed.text
            ? renderAiLogVerificationText(report)
            : `${JSON.stringify(report, null, 2)}\n`;
          if (parsed.out) await writeFile(parsed.out, output, "utf8");
          else stdout.write(output);
          return report.verified && report.complete ? 0 : 1;
        }
        stderr.write(`Unknown ai-log command: ${subcommand ?? "(missing)"}\n${HELP}`);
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
      if (parsed.command === "bridge") {
        const subcommand = parsed.positionals[0];
        if (subcommand === "emit") {
          if (parsed.positionals.length !== 2) {
            stderr.write("dirgha evidence bridge emit requires <source.json|source.jsonl>\n");
            return 2;
          }
          if (!parsed.source) {
            stderr.write("dirgha evidence bridge emit requires --source <format>\n");
            return 2;
          }
          if (!(BRIDGE_SOURCE_FORMATS as readonly string[]).includes(parsed.source)) {
            stderr.write(
              `unsupported --source format: ${parsed.source} (expected ${BRIDGE_SOURCE_FORMATS.join(", ")})\n`,
            );
            return 2;
          }
          const sourceFormat = parsed.source as BridgeSourceFormat;
          if (!parsed.bridgeKey) {
            stderr.write("dirgha evidence bridge emit requires --bridge-key <private.pem>\n");
            return 2;
          }
          if (!parsed.bridgeKeyId) {
            stderr.write("dirgha evidence bridge emit requires --bridge-key-id <id>\n");
            return 2;
          }
          const startSeq = parsed.seq ?? 0;
          const startPrev = parsed.prevHash ?? null;
          if (startSeq > 0 && startPrev === null) {
            stderr.write("--seq > 0 requires --prev-hash <hex>\n");
            return 2;
          }
          if (startSeq === 0 && startPrev !== null) {
            stderr.write("--prev-hash requires --seq > 0\n");
            return 2;
          }
          const sourceText = await readTextFile(parsed.positionals[1]!, "source");
          const records = parseBridgeSourceInput(sourceFormat, sourceText);
          for (const record of records) {
            const detected = detectBridgeSource(record);
            if (detected === null || detected.format !== sourceFormat) {
              throw new BridgeInputError(`source record does not match --source ${sourceFormat}`);
            }
          }
          const bridgeKeyPem = await readTextFile(parsed.bridgeKey, "bridge key");
          const sourceTrustStore = parsed.sourceTrustStore
            ? await readJsonFile(parsed.sourceTrustStore, "source trust store")
            : undefined;
          const entries: ChainEntry[] = [];
          let seq = startSeq;
          let prev = startPrev;
          for (const record of records) {
            const entry = emitBridgeEntry(record, seq, prev, {
              bridgePrivateKey: bridgeKeyPem,
              bridgeKeyId: parsed.bridgeKeyId,
              ...(sourceTrustStore !== undefined ? { sourceTrustStore } : {}),
              ...(parsed.now !== undefined ? { now: parsed.now, issuedAt: parsed.now } : {}),
            });
            entries.push(entry);
            seq += 1;
            prev = entry.entry_hash;
          }
          const output = exportBridgeEntries(entries);
          if (parsed.out) await writeFile(parsed.out, output, "utf8");
          else stdout.write(output);
          return 0;
        }
        if (subcommand === "verify") {
          if (parsed.positionals.length !== 2) {
            stderr.write("dirgha evidence bridge verify requires <entries.jsonl>\n");
            return 2;
          }
          if (!parsed.trustStore && !parsed.bridgePublicKey) {
            stderr.write(
              "dirgha evidence bridge verify requires --trust-store <bridge-trust.json> or --bridge-public-key <public.pem>\n",
            );
            return 2;
          }
          if (parsed.trustStore && parsed.bridgePublicKey) {
            stderr.write(
              "pass either --trust-store or --bridge-public-key, not both\n",
            );
            return 2;
          }
          const entriesText = await readTextFile(parsed.positionals[1]!, "bridge entries");
          const entries = parseBridgeEntries(entriesText);
          if (entries.length === 0) {
            stderr.write("bridge entries file is empty\n");
            return 2;
          }
          const bridgeTrustStore = parsed.trustStore
            ? await readJsonFile(parsed.trustStore, "bridge trust store")
            : undefined;
          const bridgePublicKey = parsed.bridgePublicKey
            ? await readTextFile(parsed.bridgePublicKey, "bridge public key")
            : undefined;
          const sourceTrustStore = parsed.sourceTrustStore
            ? await readJsonFile(parsed.sourceTrustStore, "source trust store")
            : undefined;
          const report = verifyBridgeChain(entries, {
            ...(bridgeTrustStore !== undefined ? { bridgeTrustStore } : {}),
            ...(bridgePublicKey !== undefined ? { bridgePublicKey } : {}),
            ...(sourceTrustStore !== undefined ? { sourceTrustStore } : {}),
            ...(parsed.now !== undefined ? { now: parsed.now } : {}),
          });
          const output = parsed.text
            ? renderBridgeReportText(report)
            : `${JSON.stringify(report, null, 2)}\n`;
          if (parsed.out) await writeFile(parsed.out, output, "utf8");
          else stdout.write(output);
          return report.verified ? 0 : 1;
        }
        stderr.write(`Unknown bridge command: ${subcommand ?? "(missing)"}\n${HELP}`);
        return 2;
      }
      if (parsed.command === "ai") {
        const subcommand = parsed.positionals[0];
        if (subcommand === "verify") {
          if (parsed.positionals.length !== 2) {
            stderr.write("dirgha evidence ai verify requires <pack.json>\n");
            return 2;
          }
          if (!parsed.trustStore) {
            stderr.write("dirgha evidence ai verify requires --trust-store <trust.json>\n");
            return 2;
          }
          const packData = await readJsonFile(parsed.positionals[1]!, "AI governance pack");
          const trustStoreData = await readJsonFile(parsed.trustStore, "trust store");
          const report = verifyAiGovernancePack(packData, trustStoreData, {
            now: parsed.now,
            keyValidityAt: parsed.keyValidityAtSigning
              ? (key, signedAt) => releaseKeyValidityError(key, timestampMs(signedAt) * 1000)
              : undefined,
          });
          const output = parsed.text
            ? renderAiGovernanceReportText(report)
            : `${JSON.stringify(report, null, 2)}\n`;
          if (parsed.out) await writeFile(parsed.out, output, "utf8");
          else stdout.write(output);
          return report.verified && report.complete ? 0 : 1;
        }
        if (subcommand === "classify") {
          if (parsed.positionals.length !== 2) {
            stderr.write("dirgha evidence ai classify requires <input.json>\n");
            return 2;
          }
          const inputData = await readJsonFile(parsed.positionals[1]!, "classification input");
          const classification = classifyAiDeployment(inputData as never);
          const output = parsed.text
            ? `Decision: ${escapeReleaseReportText(classification.decision)}\nProfile: ${escapeReleaseReportText(classification.profile)}\nDeployment: ${escapeReleaseReportText(classification.deploymentId)}\nApplies from: ${escapeReleaseReportText(classification.applicabilityDate)}\nObligations: ${classification.obligations.map(escapeReleaseReportText).join(", ")}\nRationale: ${escapeReleaseReportText(classification.rationale)}\n`
            : `${JSON.stringify(classification, null, 2)}\n`;
          if (parsed.out) await writeFile(parsed.out, output, "utf8");
          else stdout.write(output);
          return 0;
        }
        if (subcommand === "applicability") {
          if (!parsed.deploymentProfile) {
            stderr.write(
              "dirgha evidence ai applicability requires --deployment-profile <profile>\n",
            );
            return 2;
          }
          const at = parsed.now ?? new Date().toISOString();
          const applicability = aiActApplicability(
            parsed.deploymentProfile as AiDeploymentProfile,
            at,
          );
          const output = parsed.text
            ? `Profile: ${escapeReleaseReportText(applicability.profile)}\nAt: ${escapeReleaseReportText(applicability.at)}\nIn force: ${applicability.inForce.map(escapeReleaseReportText).join(", ") || "(none)"}\nNot yet in force: ${applicability.notYetInForce.map(escapeReleaseReportText).join(", ") || "(none)"}\nLegal conformance: ${applicability.legalConformance}\n`
            : `${JSON.stringify(applicability, null, 2)}\n`;
          if (parsed.out) await writeFile(parsed.out, output, "utf8");
          else stdout.write(output);
          return 0;
        }
        stderr.write(`Unknown ai command: ${subcommand ?? "(missing)"}\n${HELP}`);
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
      if (error instanceof ReleaseInputError || error instanceof BridgeInputError) {
        stderr.write(`EVIDENCE_INPUT_INVALID: ${error.message}\n`);
        return 2;
      }
      stderr.write(`EVIDENCE_ERROR: ${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
  },
};
