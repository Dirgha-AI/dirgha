/**
 * `dirgha scan` — Opt-in Arniko security scan subcommand.
 *
 * Executes through the arniko module's local scan engine
 * (`src/modules/arniko/local-scan.ts`, lane L4) with the scanner set
 * resolved from the single scan-profile definition
 * (`src/modules/arniko/scan-profile.ts`). The retired
 * `src/security/arniko-bridge.ts` path no longer exists.
 *
 * Usage:
 *   dirgha scan [path] [--sarif] [--json] [--scanners=gitleaks,semgrep,trivy]
 *
 * Exit codes: 0 = at least one scanner completed and no findings;
 * 1 = findings present (or a usage/policy error);
 * 2 = no scanner completed, so nothing about the target is proven.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { stdout, stderr } from "node:process";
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

const PROFILE_NAMES = "local, service";

export const scanSubcommand: Subcommand = {
  name: "scan",
  aliases: ["arniko"],
  description:
    "Opt-in Arniko security scan (local profile) with OASIS SARIF 2.1.0 output",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    const { flags, positionals } = parseFlags(argv);

    if (flags.help || flags.h) {
      stdout.write(`Usage: dirgha scan [path] [options]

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
