/**
 * /sandbox — explicit toggle for tool-execution containment.
 *
 * Modes:
 *   off    — current behaviour. Tools run with user privileges.
 *   auto   — shell/git confined to cwd via the platform sandbox
 *            adapter (bubblewrap/Landlock on Linux, Seatbelt on macOS;
 *            Windows has no containment helper yet). Network DENIED by
 *            default — opt in with config `sandboxNetworkAllowed`,
 *            `--sandbox-allow-network`, or DIRGHA_SANDBOX_NETWORK=allow.
 *   strict — same fs confinement; network always denied, even if an
 *            allow was configured. Catches network exfiltration and
 *            `curl ... | sh` style attacks.
 *
 * Both enabled modes FAIL CLOSED: where no real platform sandbox is
 * available the command is refused, never run uncontained.
 *
 * fs-* tools and search-glob still run inline JS today and are not
 * affected by this setting (path-allowlist work is queued for a
 * follow-up release).
 *
 * Persists to `~/.dirgha/config.json`. Live toggle takes effect on
 * the next tool call without restarting dirgha.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SlashCommand } from "./types.js";

type SandboxMode = "off" | "auto" | "strict";

const MODES: SandboxMode[] = ["off", "auto", "strict"];

function configPath(): string {
  return join(homedir(), ".dirgha", "config.json");
}

async function readConfig(): Promise<Record<string, unknown>> {
  const text = await readFile(configPath(), "utf8").catch(() => "");
  if (!text) return {};
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return {};
  }
}

async function writeConfig(cfg: Record<string, unknown>): Promise<void> {
  await mkdir(join(homedir(), ".dirgha"), { recursive: true, mode: 0o700 });
  await writeFile(configPath(), JSON.stringify(cfg, null, 2) + "\n", "utf8");
}

function describe(mode: SandboxMode): string {
  switch (mode) {
    case "off":
      return "off — tools run with user privileges (default)";
    case "auto":
      return "auto — shell/git confined to cwd; network denied unless opted in (--sandbox-allow-network)";
    case "strict":
      return "strict — cwd-only writes + network always blocked";
  }
}

export const sandboxCommand: SlashCommand = {
  name: "sandbox",
  description:
    "View or change tool sandbox mode (off | auto | strict). Affects shell/git; fs-* tools unsandboxed today. Enabled modes fail closed.",
  async execute(args, ctx) {
    const current = ctx.getSandbox();
    if (args.length === 0) {
      return [
        `Current sandbox mode: ${current}`,
        ``,
        `Modes:`,
        ...MODES.map((m) => `  ${m === current ? "▸" : " "} ${describe(m)}`),
        ``,
        `Switch with /sandbox <mode>  ·  e.g. /sandbox auto`,
        ``,
        `Note: fs-read/fs-write/fs-edit/search-glob still run unsandboxed`,
        `      regardless of this setting (path-allowlist work in progress).`,
        `      Enabled modes fail closed where no OS sandbox is available;`,
        `      sandboxed network is denied unless opted in.`,
      ].join("\n");
    }
    const next = args[0] as SandboxMode;
    if (!MODES.includes(next)) {
      return [
        `Unknown sandbox mode "${next}".`,
        `Valid: ${MODES.join(" · ")}`,
      ].join("\n");
    }
    const cfg = await readConfig();
    cfg.sandbox = next;
    await writeConfig(cfg);
    ctx.setSandbox(next);
    return `Sandbox mode → ${next}. ${describe(next)}. Applies to the next tool call.`;
  },
};
