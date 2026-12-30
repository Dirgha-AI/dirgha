/**
 * `dirgha policy` — Enterprise Governance, RFC-8785 + Ed25519 Manifest Signing,
 * Verification, Ahimsa Bridging, & Auditor-Ready Compliance Evidence CLI.
 *
 * Subcommands:
 *   dirgha policy status [--json]
 *   dirgha policy keygen [--out=<dir>] [--name=<stem>] [--json]
 *   dirgha policy init [--out=<file>] [--residency=IN,EU] [--from-ahimsa=<file>] [--days=90]
 *   dirgha policy sign <manifest.json> --key=<private.pem> [--out=<signed.json>] [--json]
 *   dirgha policy verify <manifest.json> --pubkey=<public.pem> [--tool=<name>] [--json]
 *   dirgha policy evidence [--out=<pack.json>] [--key=<private.pem>] [--json]
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { stdout, stderr } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { parseFlags } from "../flags.js";
import { loadConfig } from "../config.js";
import { resolveModulesConfig } from "../../safety/modules-config.js";
import {
  DEFAULT_DIRGHA_TOOL_POLICY,
  mergeAhimsaWithToolPolicy,
  validateAhimsaManifest,
  type AhimsaManifest,
} from "../../safety/ahimsa-bridge.js";
import {
  buildComplianceEvidencePack,
  generateEd25519Keypair,
  signManifestEd25519,
  verifyManifestEd25519,
} from "../../safety/lokahi-crypto.js";
import { checkLokahiManifestToolPolicy } from "../../safety/lokahi-runtime.js";
import { createS2ApprovalToken } from "../../safety/lokahi-conformance.js";
import {
  createOfflinePolicyBundle,
  verifyOfflinePolicyBundle,
} from "../../safety/offline-policy.js";
import { createGuard, isGuardAction } from "../../safety/guard/engine.js";
import type { GuardAction } from "../../safety/guard/types.js";
import {
  FINDING_TRIAGE_STATES,
  FindingTriageError,
  applyFindingTransition,
  classifyAction,
  importFindings,
  type ClassifiedFinding,
  type ClassifierMode,
  type FindingTriageState,
} from "../../safety/classifier.js";

function printPolicyHelp(): void {
  stdout.write(`Usage: dirgha policy <command> [options]

Manage Dirgha 2.0 + Lokahi + Ahimsa governance policies, RFC-8785 + Ed25519
cryptographic signing, S2 human approval tickets, and compliance evidence packs.

Commands:
  status [--json]                     Inspect active profile, module states & org lock
  keygen [--out=<dir>] [--name=lokahi] [--json]
                                      Generate an Ed25519 signing keypair (0600 private key)
  init [--out=<file>] [--residency=IN,EU] [--from-ahimsa=<file>] [--days=90]
                                      Create a Lokahi v1.1 manifest (optionally bridging Ahimsa)
  sign <manifest.json> --key=<private.pem> [--out=<file>] [--json]
                                      Sign a manifest canonically (RFC-8785 + Ed25519)
  verify <manifest.json> --pubkey=<public.pem> [--tool=<name>] [--json]
                                      Verify Ed25519 signature, expiry & Lokahi v1.1 rules
  approve --tool=<name> --input='<json>' --key=<approver.private.pem> [--approver=<id>] [--ttl=45] [--out=<file>]
                                      Issue a Dual-Control S2 Ed25519 approval ticket (45s Ahimsa TTL)
  evidence [--out=<file>] [--key=<private.pem>] [--json]
                                      Generate a hashed (and optionally signed) compliance pack
  offline-sign --key=<issuer.private.pem> --issuer=<id> --bundle-id=<id> --policy-version=<v> --policy=<policy.json> [--ttl=86400] [--revoke=<id,id>] [--out=<file>] [--json]
                                      Issue a signed offline policy bundle (expiry + revocation list)
  offline-verify <bundle.json> --pubkey=<issuer.public.pem> [--revoke=<id,id>] [--require-revocation-list] [--json]
                                      Verify an offline bundle at act time; exit 1 when refused
  classify --tool=<name> --target=<path|command|url> [--action=<a>] [--input=<json>] [--diff=<file|json>] [--mode=observe|enforce] [--json]
                                      Deterministic auto-review classifier (default observe; errors fail closed)
  findings import <file> --source=<id> [--json]
                                      Import attributed SARIF 2.1.0 or JSON findings (schema/size checked)
  findings list [--state=<${FINDING_TRIAGE_STATES.join("|")}>] [--source=<id>] [--json]
                                      List imported findings and their triage state
  findings triage <id> --to=<${FINDING_TRIAGE_STATES.join("|")}> --actor=<who> --reason=<why> [--json]
                                      Move a finding between triage states (actor + reason recorded)
`);
}

function writeFileEnsureDir(filePath: string, content: string, mode?: number): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(filePath, content, { encoding: "utf8", ...(mode ? { mode } : {}) });
}

function findingsStorePath(cwd: string): string {
  return resolve(cwd, ".dirgha", "findings", "triage.json");
}

function loadStoredFindings(cwd: string): ClassifiedFinding[] {
  const file = findingsStorePath(cwd);
  if (!existsSync(file)) return [];
  const parsed = JSON.parse(readFileSync(file, "utf8")) as { findings?: unknown };
  return Array.isArray(parsed.findings) ? (parsed.findings as ClassifiedFinding[]) : [];
}

function saveStoredFindings(cwd: string, findings: readonly ClassifiedFinding[]): void {
  const file = findingsStorePath(cwd);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileEnsureDir(tmp, JSON.stringify({ version: 1, findings }, null, 2) + "\n");
  renameSync(tmp, file);
}

function flagString(flags: Record<string, string | boolean>, name: string): string | undefined {
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
}

export const policySubcommand: Subcommand = {
  name: "policy",
  aliases: ["lokahi"],
  description: "Lokahi/Ahimsa policy signing (RFC-8785 + Ed25519), verification & compliance evidence",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    const { flags, positionals } = parseFlags(argv);
    const sub = positionals[0];
    const asJson = flags.json === true;

    if (!sub || sub === "help" || flags.help || flags.h) {
      printPolicyHelp();
      return 0;
    }

    const config = await loadConfig(ctx.cwd);
    const resolution = resolveModulesConfig({
      profile: config.profile,
      configured: config.modules,
      flags,
    });

    if (sub === "status") {
      if (asJson) {
        stdout.write(JSON.stringify(resolution, null, 2) + "\n");
      } else {
        stdout.write(`Dirgha Governance Policy Status\n\n`);
        stdout.write(`  Profile:     ${resolution.profile}${resolution.orgLocked ? " (ORG LOCKED)" : ""}\n`);
        stdout.write(`  Lokahi Gate: ${resolution.modules.lokahi.mode}${resolution.modules.lokahi.manifestPath ? ` (manifest: ${resolution.modules.lokahi.manifestPath})` : ""}\n`);
        stdout.write(`  Ed25519 Key: ${resolution.modules.lokahi.publicKeyPath ?? "not configured"}\n`);
        stdout.write(`  Arniko Scan: ${resolution.modules.arniko.enabled ? "enabled" : "off"}\n`);
        stdout.write(`  Ahimsa:      ${resolution.modules.ahimsa.enabled ? "enabled" : "off"}\n`);
        stdout.write(`  GPU Market:  ${resolution.modules.gpuMarket.enabled ? "enabled" : "disabled"}${resolution.modules.gpuMarket.allowedJurisdictions?.length ? ` [${resolution.modules.gpuMarket.allowedJurisdictions.join(",")}]` : ""}\n`);
        if (resolution.errors.length > 0) {
          stdout.write(`\nPolicy Errors:\n`);
          for (const e of resolution.errors) stdout.write(`  - ${e}\n`);
        }
      }
      return resolution.errors.length > 0 ? 1 : 0;
    }

    if (sub === "keygen") {
      const outDir = resolve(ctx.cwd, typeof flags.out === "string" ? flags.out : ".dirgha-keys");
      const stem = typeof flags.name === "string" ? flags.name : "lokahi-policy";
      const kp = generateEd25519Keypair();
      const privPath = join(outDir, `${stem}.private.pem`);
      const pubPath = join(outDir, `${stem}.public.pem`);
      writeFileEnsureDir(privPath, kp.privateKeyPem, 0o600);
      writeFileEnsureDir(pubPath, kp.publicKeyPem, 0o644);
      const summary = {
        algorithm: "Ed25519",
        privateKeyPath: privPath,
        publicKeyPath: pubPath,
        fingerprintSha256: kp.keyFingerprintSha256,
      };
      if (asJson) {
        stdout.write(JSON.stringify(summary, null, 2) + "\n");
      } else {
        stdout.write(`Generated Ed25519 policy signing keypair:\n`);
        stdout.write(`  Private (0600): ${privPath}\n`);
        stdout.write(`  Public:         ${pubPath}\n`);
        stdout.write(`  SHA-256:        ${kp.keyFingerprintSha256}\n`);
      }
      return 0;
    }

    if (sub === "init") {
      const outPath = resolve(
        ctx.cwd,
        typeof flags.out === "string" ? flags.out : "lokahi-manifest.json",
      );
      const days =
        typeof flags.days === "string" && Number.isFinite(Number(flags.days))
          ? Math.max(1, Number(flags.days))
          : 90;
      const residency =
        typeof flags.residency === "string"
          ? flags.residency
              .split(",")
              .map((s) => s.trim().toUpperCase())
              .filter(Boolean)
          : ["EU", "US"];

      let base: AhimsaManifest = {
        manifest_version: "1.1",
        organization: typeof flags.org === "string" ? flags.org : "Dirgha Organization",
        frameworks: ["EU-AI-ACT", "NIST-AI-RMF", "ISO-42001"],
        residency,
      };
      if (typeof flags["from-ahimsa"] === "string") {
        const srcPath = resolve(ctx.cwd, flags["from-ahimsa"]);
        if (!existsSync(srcPath)) {
          stderr.write(`Ahimsa manifest not found: ${srcPath}\n`);
          return 1;
        }
        base = JSON.parse(readFileSync(srcPath, "utf8")) as AhimsaManifest;
      }

      const merged = mergeAhimsaWithToolPolicy(base, DEFAULT_DIRGHA_TOOL_POLICY, {
        expiresInDays: days,
      });
      writeFileEnsureDir(outPath, JSON.stringify(merged, null, 2) + "\n");
      if (asJson) {
        stdout.write(JSON.stringify({ outputPath: outPath, manifest: merged }, null, 2) + "\n");
      } else {
        stdout.write(`Wrote unsigned Lokahi v1.1 manifest to ${outPath}\n`);
        stdout.write(`Next: sign it with 'dirgha policy sign ${outPath} --key=<private.pem>'\n`);
      }
      return 0;
    }

    if (sub === "sign") {
      const target = positionals[1];
      const keyPath = typeof flags.key === "string" ? resolve(ctx.cwd, flags.key) : undefined;
      if (!target || !keyPath) {
        stderr.write("Usage: dirgha policy sign <manifest.json> --key=<private.pem> [--out=<file>]\n");
        return 2;
      }
      const inPath = resolve(ctx.cwd, target);
      if (!existsSync(inPath) || !existsSync(keyPath)) {
        stderr.write("Manifest or private key file does not exist.\n");
        return 1;
      }
      const raw = JSON.parse(readFileSync(inPath, "utf8")) as Record<string, unknown>;
      const privPem = readFileSync(keyPath, "utf8");
      const { signedManifest, canonicalPayloadSha256 } = signManifestEd25519(raw, privPem);
      const outPath =
        typeof flags.out === "string" ? resolve(ctx.cwd, flags.out) : inPath;
      writeFileEnsureDir(outPath, JSON.stringify(signedManifest, null, 2) + "\n");
      if (asJson) {
        stdout.write(
          JSON.stringify(
            {
              signed: true,
              outputPath: outPath,
              canonicalPayloadSha256,
              signerKeyFingerprint: signedManifest.signer_key_fingerprint,
            },
            null,
            2,
          ) + "\n",
        );
      } else {
        stdout.write(`Signed Lokahi manifest (RFC-8785 + Ed25519) -> ${outPath}\n`);
        stdout.write(`  Canonical SHA-256: ${canonicalPayloadSha256}\n`);
        stdout.write(`  Key Fingerprint:   ${signedManifest.signer_key_fingerprint}\n`);
      }
      return 0;
    }

    if (sub === "verify") {
      const target = positionals[1];
      const pubPath = typeof flags.pubkey === "string" ? resolve(ctx.cwd, flags.pubkey) : undefined;
      if (!target || !pubPath) {
        stderr.write("Usage: dirgha policy verify <manifest.json> --pubkey=<public.pem> [--tool=<name>]\n");
        return 2;
      }
      const inPath = resolve(ctx.cwd, target);
      if (!existsSync(inPath) || !existsSync(pubPath)) {
        stderr.write("Manifest or public key file does not exist.\n");
        return 1;
      }
      const raw = JSON.parse(readFileSync(inPath, "utf8")) as Record<string, unknown>;
      const pubPem = readFileSync(pubPath, "utf8");
      const cryptoRes = verifyManifestEd25519(raw, pubPem);
      const schemaRes = validateAhimsaManifest(raw as AhimsaManifest, { requireEd25519: true });
      const toolCheck =
        typeof flags.tool === "string"
          ? checkLokahiManifestToolPolicy(inPath, flags.tool, new Date(), { publicKeyPem: pubPem })
          : null;

      const valid = cryptoRes.valid && schemaRes.compatibleWithLokahi && toolCheck === null;
      const report = {
        valid,
        crypto: cryptoRes,
        schemaCompatible: schemaRes.compatibleWithLokahi,
        schemaIssues: schemaRes.issues,
        ...(typeof flags.tool === "string" ? { tool: flags.tool, toolDecision: toolCheck ?? "allowed" } : {}),
      };
      if (asJson) {
        stdout.write(JSON.stringify(report, null, 2) + "\n");
      } else {
        stdout.write(`Lokahi Manifest Verification: ${valid ? "VALID" : "FAILED"}\n`);
        stdout.write(`  Ed25519 Signature: ${cryptoRes.valid ? "PASS" : `FAIL (${cryptoRes.reason})`}\n`);
        stdout.write(`  Lokahi v1.1 Rules: ${schemaRes.compatibleWithLokahi ? "PASS" : "FAIL"}\n`);
        for (const issue of schemaRes.issues) {
          stdout.write(`    - [${issue.code}] ${issue.message}\n`);
        }
        if (typeof flags.tool === "string") {
          stdout.write(`  Tool "${flags.tool}": ${toolCheck ?? "ALLOWED"}\n`);
        }
      }
      return valid ? 0 : 1;
    }

    if (sub === "approve") {
      const toolName = typeof flags.tool === "string" ? flags.tool : undefined;
      const keyPath = typeof flags.key === "string" ? resolve(ctx.cwd, flags.key) : undefined;
      if (!toolName || !keyPath || !existsSync(keyPath)) {
        stderr.write(
          "Usage: dirgha policy approve --tool=<name> --input='<json>' --key=<approver.private.pem> [--approver=<id>] [--ttl=45] [--out=<file>]\n",
        );
        return 1;
      }
      let parsedInput: unknown = {};
      if (typeof flags.input === "string") {
        try {
          parsedInput = JSON.parse(flags.input);
        } catch {
          stderr.write("Invalid JSON passed to --input\n");
          return 1;
        }
      }
      const ttlSeconds =
        typeof flags.ttl === "string" && Number.isFinite(Number(flags.ttl))
          ? Number(flags.ttl)
          : 45;
      const ticket = createS2ApprovalToken({
        tool: toolName,
        input: parsedInput,
        approverId: typeof flags.approver === "string" ? flags.approver : "human-approver",
        approverPrivateKeyPem: readFileSync(keyPath, "utf8"),
        ttlSeconds,
      });
      const jsonStr = JSON.stringify(ticket, null, 2) + "\n";
      if (typeof flags.out === "string") {
        const outPath = resolve(ctx.cwd, flags.out);
        writeFileEnsureDir(outPath, jsonStr);
      }
      stdout.write(jsonStr);
      return 0;
    }

    if (sub === "evidence") {
      let privPem: string | undefined;
      if (typeof flags.key === "string") {
        const keyPath = resolve(ctx.cwd, flags.key);
        if (!existsSync(keyPath)) {
          stderr.write(`Private key file not found: ${keyPath}\n`);
          return 1;
        }
        privPem = readFileSync(keyPath, "utf8");
      }
      const pack = buildComplianceEvidencePack({
        resolution,
        privateKeyPem: privPem,
      });
      const jsonStr = JSON.stringify(pack, null, 2) + "\n";
      if (typeof flags.out === "string") {
        const outPath = resolve(ctx.cwd, flags.out);
        writeFileEnsureDir(outPath, jsonStr);
        if (asJson) {
          stdout.write(jsonStr);
        } else {
          stdout.write(`Wrote compliance evidence pack -> ${outPath}\n`);
          stdout.write(`  Evidence SHA-256: ${pack.evidence_sha256}\n`);
          stdout.write(`  Signed:           ${pack.signature ? "YES (RFC8785-Ed25519)" : "NO"}\n`);
        }
      } else {
        stdout.write(jsonStr);
      }
      return 0;
    }

    if (sub === "offline-sign") {
      const keyPath = typeof flags.key === "string" ? resolve(ctx.cwd, flags.key) : undefined;
      const policyPath = typeof flags.policy === "string" ? resolve(ctx.cwd, flags.policy) : undefined;
      const issuer = typeof flags.issuer === "string" ? flags.issuer : undefined;
      const bundleId = typeof flags["bundle-id"] === "string" ? flags["bundle-id"] : undefined;
      const policyVersion =
        typeof flags["policy-version"] === "string" ? flags["policy-version"] : undefined;
      if (!keyPath || !existsSync(keyPath) || !policyPath || !existsSync(policyPath) || !issuer || !bundleId || !policyVersion) {
        stderr.write(
          "Usage: dirgha policy offline-sign --key=<private.pem> --issuer=<id> --bundle-id=<id> --policy-version=<v> --policy=<policy.json> [--ttl=86400] [--revoke=<id,id>] [--out=<file>]\n",
        );
        return 1;
      }
      let policyPayload: Record<string, unknown>;
      try {
        const parsed = JSON.parse(readFileSync(policyPath, "utf8")) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
        policyPayload = parsed as Record<string, unknown>;
      } catch {
        stderr.write("Offline policy payload must be a JSON object file (--policy)\n");
        return 1;
      }
      const ttlSeconds =
        typeof flags.ttl === "string" && Number.isFinite(Number(flags.ttl)) && Number(flags.ttl) > 0
          ? Number(flags.ttl)
          : 86_400;
      const revocations =
        typeof flags.revoke === "string"
          ? flags.revoke.split(",").map((s) => s.trim()).filter(Boolean)
          : [];
      let bundle;
      try {
        bundle = createOfflinePolicyBundle({
          issuer,
          bundleId,
          policyVersion,
          policy: policyPayload,
          issuerPrivateKeyPem: readFileSync(keyPath, "utf8"),
          ttlSeconds,
          revocations,
        });
      } catch (err) {
        stderr.write(`Cannot issue offline policy bundle: ${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      }
      const jsonStr = JSON.stringify(bundle, null, 2) + "\n";
      if (typeof flags.out === "string") {
        writeFileEnsureDir(resolve(ctx.cwd, flags.out), jsonStr);
      }
      if (asJson || typeof flags.out === "string") {
        stdout.write(jsonStr);
      } else {
        stdout.write(`Signed offline policy bundle ${bundleId} (issuer ${issuer}) -> stdout\n`);
        stdout.write(`  Expires: ${bundle.expiresAt}\n`);
        stdout.write(`  Revoked predecessors: ${revocations.length > 0 ? revocations.join(",") : "none"}\n`);
      }
      return 0;
    }

    if (sub === "offline-verify") {
      const target = positionals[1];
      const pubPath = typeof flags.pubkey === "string" ? resolve(ctx.cwd, flags.pubkey) : undefined;
      if (!target || !pubPath || !existsSync(resolve(ctx.cwd, target)) || !existsSync(pubPath)) {
        stderr.write("Usage: dirgha policy offline-verify <bundle.json> --pubkey=<public.pem> [--revoke=<id,id>] [--require-revocation-list]\n");
        return 1;
      }
      let bundleRaw: unknown;
      try {
        bundleRaw = JSON.parse(readFileSync(resolve(ctx.cwd, target), "utf8"));
      } catch {
        stderr.write("Offline policy bundle is not valid JSON\n");
        return 1;
      }
      const res = verifyOfflinePolicyBundle(
        bundleRaw as Parameters<typeof verifyOfflinePolicyBundle>[0],
        {
          trustedIssuerPublicKeysPem: [readFileSync(pubPath, "utf8")],
          ...(typeof flags.revoke === "string"
            ? {
                revocationList: flags.revoke
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean),
              }
            : {}),
          ...(flags["require-revocation-list"] === true ||
          typeof flags["require-revocation-list"] === "string"
            ? { requireRevocationList: true }
            : {}),
        },
      );
      if (asJson) {
        stdout.write(JSON.stringify(res, null, 2) + "\n");
      } else {
        stdout.write(`Offline Policy Bundle: ${res.usable ? "VALID" : "REFUSED"} (${res.reason})\n`);
        if (res.bundleId) {
          stdout.write(`  Bundle: ${res.bundleId} policy ${res.policyVersion ?? "?"} issuer ${res.issuer ?? "?"}\n`);
        }
      }
      return res.usable ? 0 : 1;
    }

    if (sub === "classify") {
      const tool = flagString(flags, "tool");
      const target = flagString(flags, "target");
      const actionFlag = flagString(flags, "action");
      const modeFlag = flagString(flags, "mode");
      if (!tool || !target) {
        stderr.write("Usage: dirgha policy classify --tool=<name> --target=<path|command|url> [--action=<a>] [--input=<json>] [--diff=<file|json>] [--mode=observe|enforce] [--json]\n");
        return 1;
      }
      if (actionFlag !== undefined && !isGuardAction(actionFlag)) {
        stderr.write(`Unknown action: ${actionFlag}\n`);
        return 1;
      }
      let inputs: Record<string, unknown> | undefined;
      const inputFlag = flagString(flags, "input");
      if (inputFlag !== undefined) {
        try {
          const parsed: unknown = JSON.parse(inputFlag);
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            throw new Error("must be a JSON object");
          }
          inputs = parsed as Record<string, unknown>;
        } catch (error) {
          stderr.write(`Invalid --input JSON: ${error instanceof Error ? error.message : String(error)}\n`);
          return 1;
        }
      }
      let diff: Array<{ path: string }> | undefined;
      const diffFlag = flagString(flags, "diff");
      if (diffFlag !== undefined) {
        try {
          const raw = existsSync(resolve(ctx.cwd, diffFlag))
            ? readFileSync(resolve(ctx.cwd, diffFlag), "utf8")
            : diffFlag;
          const parsed: unknown = JSON.parse(raw);
          if (!Array.isArray(parsed)) throw new Error("must be a JSON array of {path}");
          diff = parsed as Array<{ path: string }>;
        } catch (error) {
          stderr.write(`Invalid --diff JSON: ${error instanceof Error ? error.message : String(error)}\n`);
          return 1;
        }
      }
      const mode: ClassifierMode = modeFlag === "enforce" ? "enforce" : "observe";
      const result = classifyAction(createGuard({ cwd: ctx.cwd }), {
        tool,
        target,
        ...(actionFlag !== undefined ? { action: actionFlag as GuardAction } : {}),
        ...(inputs !== undefined ? { inputs } : {}),
        ...(diff !== undefined ? { diff } : {}),
        mode,
      });
      if (asJson) {
        stdout.write(JSON.stringify(result, null, 2) + "\n");
      } else {
        stdout.write(`Classifier verdict: ${result.verdict.toUpperCase()} (${mode})\n`);
        stdout.write(`  rationale: ${result.rationale}\n`);
        stdout.write(`  rules:     ${result.ruleIds.join(", ") || "(none)"}\n`);
        stdout.write(`  policy:    ${result.policyVersion}\n`);
        if (result.failClosed) stdout.write(`  failClosed: true\n`);
      }
      return mode === "enforce" && result.verdict === "deny" ? 1 : 0;
    }

    if (sub === "findings") {
      const action = positionals[1];
      if (!action || action === "help") {
        stderr.write("Usage: dirgha policy findings <import <file> --source=<id> | list | triage <id> --to=<state> --actor=<who> --reason=<why>> [--json]\n");
        return 1;
      }
      if (action === "import") {
        const file = positionals[2];
        const source = flagString(flags, "source");
        if (!file || !source) {
          stderr.write("Usage: dirgha policy findings import <file> --source=<id> [--json]\n");
          return 1;
        }
        const abs = resolve(ctx.cwd, file);
        if (!existsSync(abs)) {
          stderr.write(`Findings file not found: ${file}\n`);
          return 1;
        }
        try {
          const result = importFindings(readFileSync(abs, "utf8"), { source });
          const existing = loadStoredFindings(ctx.cwd);
          const byId = new Map(existing.map((f) => [f.id, f]));
          for (const finding of result.findings) {
            if (!byId.has(finding.id)) byId.set(finding.id, finding);
          }
          const merged = [...byId.values()];
          saveStoredFindings(ctx.cwd, merged);
          const summary = {
            source: result.source,
            sourceDigest: result.sourceDigest,
            format: result.format,
            imported: result.imported,
            rejected: result.rejected,
            total: merged.length,
          };
          if (asJson) {
            stdout.write(JSON.stringify(summary, null, 2) + "\n");
          } else {
            stdout.write(`Imported ${result.imported} ${result.format} finding(s) from ${result.source} (${result.rejected.length} rejected, ${merged.length} stored)\n`);
          }
          return 0;
        } catch (error) {
          const message = error instanceof FindingTriageError || error instanceof Error ? error.message : String(error);
          if (asJson) stdout.write(JSON.stringify({ ok: false, error: { code: "INVALID_ARGUMENT", message } }) + "\n");
          else stderr.write(`Findings import failed: ${message}\n`);
          return 1;
        }
      }
      if (action === "list") {
        const state = flagString(flags, "state");
        const source = flagString(flags, "source");
        let findings: ClassifiedFinding[];
        try {
          findings = loadStoredFindings(ctx.cwd);
        } catch {
          stderr.write(`Findings store is malformed: ${findingsStorePath(ctx.cwd)}\n`);
          return 1;
        }
        if (state !== undefined) findings = findings.filter((f) => f.state === state);
        if (source !== undefined) findings = findings.filter((f) => f.source === source);
        if (asJson) {
          stdout.write(JSON.stringify({ findings }, null, 2) + "\n");
        } else {
          stdout.write(`${findings.length} finding(s)\n`);
          for (const f of findings) {
            stdout.write(`  ${f.id}  [${f.state}] ${f.severity} ${f.ruleId} ${f.path ?? ""}${f.line ? `:${f.line}` : ""} — ${f.message}\n`);
          }
        }
        return 0;
      }
      if (action === "triage") {
        const id = positionals[2];
        const to = flagString(flags, "to");
        const actor = flagString(flags, "actor");
        const reason = flagString(flags, "reason");
        if (!id || !to || !actor || !reason) {
          stderr.write("Usage: dirgha policy findings triage <id> --to=<state> --actor=<who> --reason=<why> [--json]\n");
          return 1;
        }
        try {
          const findings = loadStoredFindings(ctx.cwd);
          const { findings: next, updated } = applyFindingTransition(findings, {
            id,
            to: to as FindingTriageState,
            actor,
            reason,
          });
          saveStoredFindings(ctx.cwd, next);
          if (asJson) {
            stdout.write(JSON.stringify(updated, null, 2) + "\n");
          } else {
            stdout.write(`${updated.id}: ${updated.state}\n`);
          }
          return 0;
        } catch (error) {
          const message = error instanceof FindingTriageError || error instanceof Error ? error.message : String(error);
          if (asJson) stdout.write(JSON.stringify({ ok: false, error: { code: "INVALID_ARGUMENT", message } }) + "\n");
          else stderr.write(`Finding triage failed: ${message}\n`);
          return 1;
        }
      }
      stderr.write(`Unknown findings action: "${action}"\n`);
      return 1;
    }

    stderr.write(`Unknown policy subcommand: "${sub}"\n`);
    printPolicyHelp();
    return 1;
  },
};
