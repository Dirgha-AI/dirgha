/**
 * `dirgha demo` — the zero-key 60-second proof.
 *
 * Creates a throwaway workspace, generates an ephemeral Ed25519 keypair and a
 * signed Lokahi manifest, runs real tool calls through the Lokahi policy
 * engine, records a hash-chained trace, verifies it offline and proves a
 * tampered copy fails. No API keys, no network, exit 0 on success.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stdout, stderr } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { parseFlags } from "../flags.js";
import { runDemoProof, type DemoProofResult, type DemoVerdict } from "../../safety/demo-engine.js";
import { checkDemoClaims, renderOfflineDemo, runOfflineDemo } from "../demo-pack.js";
import { defaultTheme } from "../../tui/theme.js";

function printDemoHelp(): void {
  stdout.write(`Usage: dirgha demo [options]

Zero-key proof of the Lokahi policy + trace stack. Creates an ephemeral
workspace, signs a Lokahi manifest with an Ed25519 keypair, runs real tool
calls through the policy engine (allow / refuse / escalate), writes a
hash-chained trace, verifies it offline, then proves a tampered copy fails.

Options:
  --offline       Pilot evidence pack (G16): allow/deny/escalate/timeout beats
                  through the governed path, canonical signed receipts exported
                  as a bundle, verified offline, then one field tampered and
                  shown failing by name. Writes the pack to --out (default:
                  a fresh random OS temp directory). Exit 0 only if all
                  five beats behave.
                  Generated private keys are deleted on exit unless
                  --keep-pack is passed.
  --check         Assert every claim printed by --offline (and in the pilot
                  docs) maps to a proof id in the claim->proof table.
  --out=<dir>     Use <dir> as the demo workspace (created if missing)
  --keep-pack     Keep generated private keys in the pack (default: deleted)
  --keep          Keep the generated workspace (default: keep only with --out)
  --color         Force ANSI colour (auto-detected for a TTY)
  --no-color      Disable ANSI colour
  --json          Machine-readable result on stdout
  -h, --help      Show this help
`);
}

/**
 * Colour comes from the shared TUI theme rather than a local table: `demo` was the last
 * subcommand carrying its own ANSI codes, so a theme change never reached it. `bold` has no
 * token because weight is not a colour.
 */
const TOKENS = {
  reset: "\u001b[0m",
  dim: defaultTheme.muted,
  bold: "\u001b[1m",
  green: defaultTheme.success,
  red: defaultTheme.danger,
  yellow: defaultTheme.warning,
  cyan: defaultTheme.accent,
} as const;

type Palette = (color: keyof typeof TOKENS, text: string) => string;

function makePalette(enabled: boolean): Palette {
  return (color, text) => (enabled ? `${TOKENS[color]}${text}${TOKENS.reset}` : text);
}

function verdictColor(verdict: DemoVerdict): keyof typeof TOKENS {
  if (verdict === "ALLOW") return "green";
  if (verdict === "REFUSE") return "red";
  return "yellow";
}

function shortHash(hash: string | undefined): string {
  if (!hash) return "n/a";
  return `${hash.slice(0, 12)}…`;
}

function pad(text: string, width: number): string {
  return text.length >= width ? text : text + " ".repeat(width - text.length);
}

function render(result: DemoProofResult, paint: Palette): string[] {
  const lines: string[] = [];
  const ok = result.status === "PASS";
  lines.push("");
  lines.push(paint("bold", "dirgha demo — zero-key proof of the Lokahi policy + trace stack"));
  lines.push(paint("dim", "no API keys · no network · every verdict comes from the real policy engine"));
  lines.push("");

  lines.push(paint("bold", "[1/5] Ephemeral workspace and signed policy pack"));
  lines.push(`      workspace   ${result.workspace}`);
  lines.push(`      manifest    packs/computer-use.json   sha256 ${shortHash(result.manifest.sha256)}`);
  lines.push(
    `      expires     ${result.manifest.expires}   signer ${shortHash(result.manifest.signerKeyFingerprint)}`,
  );
  lines.push(
    `      tool policy ${Object.entries(result.manifest.tools)
      .map(([tool, cls]) => `${tool}:${cls}`)
      .join("  ")}`,
  );
  lines.push(
    `      approver    ${result.approver.id} · separate Ed25519 key ${shortHash(result.approver.keyFingerprint)} · ${result.approver.ttlSeconds}s window`,
  );
  lines.push("");

  lines.push(paint("bold", "[2/5] Real tool calls through the Lokahi gate"));
  for (const scenario of result.scenarios) {
    const color = verdictColor(scenario.verdict);
    lines.push(
      `  ${paint(color, pad(scenario.verdict, 8))} ${pad(`${scenario.tool} ${scenario.target}`, 40)} ${paint("dim", scenario.reason)}`,
    );
  }
  const resolved = result.scenarios.find((s) => s.resolution)?.resolution;
  if (resolved) {
    lines.push(
      `  ${paint("dim", "         └")} S2 ticket ${result.escalation.ticketVersion} verified by ${result.escalation.approverId ?? result.approver.id} ` +
        `→ conformance ${paint("green", resolved.afterApproval)}`,
    );
    lines.push(
      `  ${paint("dim", "           ")} replay ${paint("green", "rejected")} (${result.escalation.replayReason ?? "n/a"}) · ` +
        `expired ${paint("green", "rejected")} (${result.escalation.expiredReason ?? "n/a"})`,
    );
  }
  lines.push("");

  lines.push(paint("bold", "[3/5] Hash-chained trace (RFC 8785 canonical JSON · SHA-256 · Ed25519 head)"));
  lines.push(`      trace       ${result.trace.path}`);
  lines.push(`      entries     ${result.trace.entryCount}   head ${shortHash(result.trace.chainHead)}`);
  lines.push(
    `      signature   ${shortHash(result.trace.signerKeyFingerprint)}   bundle sha256 ${shortHash(result.trace.sha256)}`,
  );
  lines.push("");

  lines.push(paint("bold", "[4/5] Offline verification"));
  lines.push(
    `      chain       ${result.verification.chainValid ? paint("green", "valid") : paint("red", "broken")} ` +
      `(${result.verification.entryCount} entries)   signature ` +
      `${result.verification.signatureValid ? paint("green", "valid") : paint("red", "invalid")}   verdict ` +
      `${result.verification.valid ? paint("green", "PASS") : paint("red", "FAIL")}`,
  );
  lines.push("");

  lines.push(paint("bold", "[5/5] Tamper check"));
  lines.push(
    `      edited      entry #${result.tamper.editedEntrySeq} reason changed → ` +
      `${result.tamper.edited.valid ? paint("red", "verified (BAD)") : paint("green", "FAIL as expected")} ` +
      paint("dim", `(${result.tamper.edited.reason ?? ""})`),
  );
  lines.push(
    `      re-hashed   whole chain recomputed → ` +
      `${result.tamper.rehashed.valid ? paint("red", "verified (BAD)") : paint("green", "FAIL as expected")} ` +
      paint("dim", `(${result.tamper.rehashed.reason ?? ""})`),
  );
  lines.push("");

  const failed = result.checks.filter((c) => !c.ok);
  lines.push(
    `${ok ? paint("bold", paint("green", "PASS")) : paint("bold", paint("red", "FAIL"))} — ` +
      `${result.checks.length - failed.length}/${result.checks.length} checks` +
      (failed.length > 0 ? ` · failed: ${failed.map((c) => c.name).join(", ")}` : ""),
  );
  lines.push(paint("dim", `trace bundle: ${result.trace.path} · public key: ${result.trace.publicKeyPath}`));
  lines.push("");
  return lines;
}

export const demoSubcommand: Subcommand = {
  name: "demo",
  description: "Zero-key proof: signed Lokahi manifest, real policy verdicts, offline-verifiable trace",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    const { flags } = parseFlags(argv);
    if (flags.help || flags.h || argv[0] === "help") {
      printDemoHelp();
      return 0;
    }

    if (flags.check === true) {
      try {
        const check = await checkDemoClaims({ cwd: ctx.cwd });
        if (flags.json === true) {
          stdout.write(`${JSON.stringify(check, null, 2)}\n`);
        } else {
          const lines: string[] = ["", "dirgha demo --check — claim -> proof coverage (G16)", ""];
          for (const entry of check.coverage) {
            lines.push(`  [proof:${entry.proofId}] ${entry.claim}`);
            lines.push(`      proof: ${entry.proof} (found on: ${entry.foundOn.join(", ") || "none"})`);
          }
          for (const warning of check.warnings) lines.push(`  warning: ${warning}`);
          lines.push("");
          lines.push(
            `${check.ok ? "PASS" : "FAIL"} — ${check.coverage.length} claims mapped` +
              (check.errors.length > 0 ? ` · errors: ${check.errors.join("; ")}` : ""),
          );
          lines.push(`docs scanned: ${check.docsScanned.length > 0 ? check.docsScanned.join(", ") : "(none found in this install)"}`);
          lines.push("");
          stdout.write(`${lines.join("\n")}\n`);
        }
        return check.ok ? 0 : 1;
      } catch (error) {
        stderr.write(`dirgha demo --check failed: ${error instanceof Error ? error.message : String(error)}\n`);
        return 1;
      }
    }

    if (flags.offline === true) {
      try {
        const outDir =
          typeof flags.out === "string"
            ? resolve(ctx.cwd, flags.out)
            : mkdtempSync(join(tmpdir(), "dirgha-demo-pack-"));
        const result = await runOfflineDemo({ outDir, keepPack: flags["keep-pack"] === true });
        if (flags.json === true) {
          stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        } else {
          stdout.write(`${renderOfflineDemo(result).join("\n")}\n`);
          stdout.write(`pack written to ${outDir}\n\n`);
        }
        return result.status === "PASS" ? 0 : 1;
      } catch (error) {
        stderr.write(`dirgha demo --offline failed: ${error instanceof Error ? error.message : String(error)}\n`);
        return 1;
      }
    }

    const explicitOut = typeof flags.out === "string" ? resolve(ctx.cwd, flags.out) : undefined;
    const workspace = explicitOut ?? join(tmpdir(), `dirgha-demo-${randomUUID().slice(0, 8)}`);
    const keep = explicitOut !== undefined || flags.keep === true;
    const color =
      flags["no-color"] === true
        ? false
        : flags.color === true || (Boolean(stdout.isTTY) && !process.env.NO_COLOR);

    let result: DemoProofResult;
    try {
      result = runDemoProof({ workspace });
    } catch (error) {
      stderr.write(`dirgha demo failed: ${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }

    if (flags.json === true) {
      const { document } = result.trace;
      stdout.write(JSON.stringify({ ...result, trace: { ...result.trace, document } }, null, 2) + "\n");
    } else {
      stdout.write(render(result, makePalette(color)).join("\n") + "\n");
    }

    if (!keep) {
      try {
        rmSync(workspace, { recursive: true, force: true });
      } catch {
        // A leftover temp directory is harmless; never fail the proof on cleanup.
      }
      if (flags.json !== true) {
        stdout.write(`${makePalette(color)("dim", "workspace removed — rerun with --keep to inspect the artifacts")}\n\n`);
      }
    }

    return result.status === "PASS" ? 0 : 1;
  },
};
