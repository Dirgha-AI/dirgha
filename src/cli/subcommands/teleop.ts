/**
 * `dirgha teleop verify <bundle>` — offline provenance verdict for a robot
 * demo bundle. See `docs/teleop-bundles.md` for the bundle format and the
 * verdict rules. A video-only bundle can never return `autonomous`.
 *
 * Exit codes: 0 verdict reached and verified · 1 verification failure
 * (tamper / bad signature / broken chain) · 2 usage / malformed bundle ·
 * 3 indeterminate (valid bundle, insufficient provenance — an honest
 * answer, not an error).
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { stdout, stderr } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { parseFlags } from "../flags.js";
import { verifyTeleopBundle } from "../../safety/teleop-verifier.js";

const HELP = [
  "Usage:",
  "  dirgha teleop verify <bundle> [--pubkey=<capture-public.pem>] [--report-key=<report-private.pem>] [--out=<report.json>]",
  "",
  "  <bundle>  Directory or .zip containing manifest.json, telemetry.jsonl,",
  "            optional video.mp4, and manifest.sig (see docs/teleop-bundles.md).",
  "  --pubkey  Trusted capture-device Ed25519 public key (PEM file). Without",
  "            it no verdict beyond `indeterminate` is reachable.",
  "  --report-key  Ed25519 private key (PEM file) used to sign the JSON report.",
  "  --out     Also write the JSON report to this file.",
  "",
  "Exit codes: 0 verified verdict · 1 verification failure · 2 usage/malformed ·",
  "3 indeterminate (insufficient provenance — an honest answer, not an error).",
  "Video pixels are never analysed for a verdict.",
].join("\n");

const KNOWN_FLAGS = new Set(["pubkey", "report-key", "out", "help", "h", "json", "mode"]);

function readKeyFile(ctx: SubcommandCtx, flag: string, value: unknown): { pem: string } | { error: string } {
  if (typeof value !== "string" || value.length === 0) {
    return { error: `--${flag} requires a file path` };
  }
  try {
    return { pem: readFileSync(resolve(ctx.cwd, value), "utf8") };
  } catch {
    return { error: `--${flag}: cannot read file: ${value}` };
  }
}

export const teleopSubcommand: Subcommand = {
  name: "teleop",
  description: "Verify robot-demo provenance bundles offline (signed telemetry only; video is never evidence)",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    const { flags, positionals } = parseFlags(argv);
    if (flags.help === true || flags.h === true || argv[0] === "help") {
      stdout.write(HELP + "\n");
      return 0;
    }
    const sub = positionals[0];
    if (sub !== "verify") {
      stderr.write(
        sub === undefined
          ? `dirgha teleop: missing command\n${HELP}\n`
          : `dirgha teleop: unknown command "${sub}" (only "verify" exists)\n${HELP}\n`,
      );
      return 2;
    }
    const bundle = positionals[1];
    if (!bundle || positionals.length > 2) {
      stderr.write(`dirgha teleop verify: expected exactly one <bundle> path\n${HELP}\n`);
      return 2;
    }
    for (const key of Object.keys(flags)) {
      if (!KNOWN_FLAGS.has(key)) {
        stderr.write(`dirgha teleop verify: unknown flag --${key}\n${HELP}\n`);
        return 2;
      }
    }

    let trustedPublicKeyPem: string | undefined;
    if (flags.pubkey !== undefined) {
      const read = readKeyFile(ctx, "pubkey", flags.pubkey);
      if ("error" in read) {
        stderr.write(`dirgha teleop verify: ${read.error}\n`);
        return 2;
      }
      trustedPublicKeyPem = read.pem;
    }
    let reportPrivateKeyPem: string | undefined;
    if (flags["report-key"] !== undefined) {
      const read = readKeyFile(ctx, "report-key", flags["report-key"]);
      if ("error" in read) {
        stderr.write(`dirgha teleop verify: ${read.error}\n`);
        return 2;
      }
      reportPrivateKeyPem = read.pem;
    }

    const outcome = verifyTeleopBundle(resolve(ctx.cwd, bundle), {
      trustedPublicKeyPem,
      reportPrivateKeyPem,
    });
    if (outcome.exitCode === 2 || !outcome.report) {
      stderr.write(`dirgha teleop verify: malformed bundle: ${outcome.error ?? "unknown_error"}\n`);
      return 2;
    }

    const text = JSON.stringify(outcome.report, null, 2) + "\n";
    stdout.write(text);
    if (typeof flags.out === "string" && flags.out.length > 0) {
      try {
        writeFileSync(resolve(ctx.cwd, flags.out), text, "utf8");
      } catch (err) {
        stderr.write(
          `dirgha teleop verify: cannot write --out file: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        return 2;
      }
    }
    return outcome.exitCode;
  },
};
