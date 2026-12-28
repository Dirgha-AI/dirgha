/**
 * `dirgha computer` — drive the Savvy computer-use engine from the CLI.
 *
 * Verbs:
 *   setup [--model <id>] [--base-url <url>] [--dry-run] [--json]
 *   status [--task <id>] [--json]
 *   start <intent...> [--target desktop|browser|terminal|phone] [--json]
 *   pause <taskId> [--json]
 *   stop <taskId> [--json]
 *   inject <taskId> <text...> [--json]
 *   respond <taskId> <approvalId> <approve|deny> [--json]
 *   events <taskId> [--after <seq>] [--json]
 *   screenshot <taskId> [--out <file>] [--json]
 *
 * Mutating verbs (`start`, `inject`, approving a request) go through the
 * existing approval bus. In non-interactive JSON mode there is nobody to
 * ask, so they fail closed with APPROVAL_REQUIRED instead of auto-approving.
 * Read-only and safety verbs (`pause`, `stop`, denying) never prompt.
 */

import { writeFileSync } from "node:fs";
import { stdin, stdout } from "node:process";
import type { ApprovalBus } from "../../kernel/types.js";
import { createTuiApprovalBus } from "../../tui/approval.js";
import {
  SavvyBridgeError,
  createApprovedSavvyClient,
  createSavvyClient,
  errorReason,
  type SavvyTarget,
  type SavvyTaskClient,
} from "../../savvy/bridge.js";
import { emitJson, fail, isJsonFlag, ok, type JsonErrorCode } from "../json.js";
import {
  formatComputerSetup,
  runComputerSetup,
  type ComputerSetupOptions,
} from "./computer-setup.js";
import type { Subcommand } from "./index.js";

export interface ComputerCommandDeps {
  client?: SavvyTaskClient;
  approvalBus?: ApprovalBus;
  setup?: ComputerSetupOptions;
}

const USAGE = [
  "usage: dirgha computer <verb> [args] [--json]",
  "  setup [--model <id>] [--base-url <url>] [--api-key-env <VAR>] [--dry-run]",
  "        [--python <path>] [--no-install] [--no-enable] [--no-smoke]",
  "                                       One-step engine install, model, enable, smoke test",
  "  status [--task <id>]                 Engine health/capabilities, or one task",
  "  start <intent...> [--target <t>]     Start a task (approval required)",
  "  pause <taskId>                       Pause the running task",
  "  stop <taskId>                        Stop the task",
  "  inject <taskId> <text...>            Add guidance (approval required)",
  "  respond <taskId> <approvalId> <approve|deny>",
  "  events <taskId> [--after <seq>]      Redacted event log",
  "  screenshot <taskId> [--out <file>]   List screenshots; --out saves the latest",
  "  --json                               One-line JSON envelope for agents",
].join("\n");

interface ParsedArgs {
  positional: string[];
  flags: Map<string, string | true>;
}

const VALUE_FLAGS = new Set([
  "--task",
  "--target",
  "--after",
  "--out",
  "--model",
  "--base-url",
  "--api-key-env",
  "--python",
]);
const TARGETS: readonly SavvyTarget[] = ["desktop", "browser", "terminal", "phone"];

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }
    const eq = token.indexOf("=");
    if (eq !== -1) {
      flags.set(token.slice(0, eq), token.slice(eq + 1));
      continue;
    }
    if (VALUE_FLAGS.has(token)) {
      const value = argv[index + 1];
      if (value === undefined) {
        throw new SavvyBridgeError("unsupported", `${token} requires a value`);
      }
      flags.set(token, value);
      index += 1;
      continue;
    }
    flags.set(token, true);
  }
  return { positional, flags };
}

function stringFlag(parsed: ParsedArgs, name: string): string | undefined {
  const value = parsed.flags.get(name);
  if (value === undefined) return undefined;
  if (value === true) {
    throw new SavvyBridgeError("unsupported", `${name} requires a value`);
  }
  return value;
}

function codeFor(error: unknown): JsonErrorCode {
  if (error instanceof SavvyBridgeError) {
    switch (error.code) {
      case "engine_unavailable":
        return "ENGINE_UNAVAILABLE";
      case "approval_denied":
      case "gate_block":
        return "APPROVAL_DENIED";
      case "approval_required":
        return "APPROVAL_REQUIRED";
      case "not_found":
      case "task_not_found":
        return "NOT_FOUND";
      case "unauthorized":
      case "invalid_token_file":
        return "AUTH_REQUIRED";
      case "conflict":
      case "invalid_transition":
      case "task_exists":
      case "unknown_request":
      case "request_already_answered":
        return "CONFLICT";
      case "unsupported":
      case "invalid_action":
      case "invalid_request":
      case "invalid_json":
      case "invalid_body":
      case "payload_too_large":
      case "unsupported_action":
      case "screenshot_unsupported":
        return "INVALID_ARGUMENT";
      default:
        return "INTERNAL";
    }
  }
  return "INTERNAL";
}

function writeFailure(error: unknown, json: boolean): number {
  const message = errorReason(error);
  if (json) {
    const hint =
      error instanceof SavvyBridgeError && error.code === "engine_unavailable"
        ? "install Savvy (pip install dirgha-savvy) or set SAVVY_BIN / DIRGHA_SAVVY_URL"
        : undefined;
    emitJson(fail(codeFor(error), message, hint));
  } else {
    stdout.write(`computer: ${message}\n`);
  }
  return 1;
}

function formatSnapshot(snapshot: {
  taskId: string;
  phase: string;
  intent: string;
  target: string | null;
  currentStep: string | null;
  detail: string | null;
}): string {
  const lines = [
    `task ${snapshot.taskId} · ${snapshot.phase}${snapshot.target ? ` · ${snapshot.target}` : ""}`,
    `  intent: ${snapshot.intent || "(none)"}`,
  ];
  if (snapshot.currentStep) lines.push(`  step:   ${snapshot.currentStep}`);
  if (snapshot.detail) lines.push(`  detail: ${snapshot.detail}`);
  return lines.join("\n") + "\n";
}

function parseDecision(value: string | undefined): "approve" | "deny" {
  if (value === "approve" || value === "deny") return value;
  throw new SavvyBridgeError(
    "unsupported",
    `decision must be approve or deny, got ${value ?? "(missing)"}`,
  );
}

export function createComputerSubcommand(
  deps: ComputerCommandDeps = {},
): Subcommand {
  function resolveClient(): SavvyTaskClient {
    const raw = deps.client ?? createSavvyClient();
    const bus = deps.approvalBus ?? createTuiApprovalBus(new Set());
    return createApprovedSavvyClient(raw, { approvalBus: bus });
  }

  /** Non-interactive JSON callers cannot answer a prompt: refuse honestly. */
  function refuseUnattendedApproval(json: boolean): boolean {
    if (!json || deps.approvalBus) return false;
    if (stdin.isTTY) return false;
    emitJson(
      fail(
        "APPROVAL_REQUIRED",
        "mutating computer-use actions need an interactive approval",
        "run in a terminal so the approval prompt can be answered",
      ),
    );
    return true;
  }

  async function runVerb(
    verb: string,
    parsed: ParsedArgs,
    json: boolean,
  ): Promise<number> {
    const { positional } = parsed;

    if (verb === "setup") {
      const model = stringFlag(parsed, "--model");
      const baseUrl = stringFlag(parsed, "--base-url");
      const apiKeyEnv = stringFlag(parsed, "--api-key-env");
      const python = stringFlag(parsed, "--python");
      const report = await runComputerSetup({
        ...deps.setup,
        ...(model !== undefined ? { model } : {}),
        ...(baseUrl !== undefined ? { baseUrl } : {}),
        ...(apiKeyEnv !== undefined ? { apiKeyEnv } : {}),
        ...(python !== undefined ? { python } : {}),
        ...(parsed.flags.has("--dry-run") ? { dryRun: true } : {}),
        ...(parsed.flags.has("--no-install") ? { install: false } : {}),
        ...(parsed.flags.has("--no-enable") ? { enable: false } : {}),
        ...(parsed.flags.has("--no-smoke") ? { smoke: false } : {}),
      });
      if (json) emitJson(ok(report));
      else stdout.write(formatComputerSetup(report));
      return report.ok ? 0 : 1;
    }

    const client = resolveClient();

    switch (verb) {
      case "status": {
        const taskId = stringFlag(parsed, "--task");
        if (taskId) {
          const snapshot = await client.status(taskId);
          if (json) emitJson(ok(snapshot));
          else stdout.write(formatSnapshot(snapshot));
          return 0;
        }
        const health = await client.health();
        let capabilities = null;
        if (health.available) {
          try {
            capabilities = await client.capabilities();
          } catch (cause) {
            capabilities = null;
            if (!json) stdout.write(`capabilities unavailable: ${errorReason(cause)}\n`);
          }
        }
        if (json) {
          emitJson(ok({ health, capabilities }));
          return health.available ? 0 : 1;
        }
        stdout.write(
          `Savvy engine: ${health.available ? "available" : "unavailable"}\n` +
            `  reason: ${health.reason ?? "—"}\n` +
            (capabilities
              ? `  task control: ${capabilities.taskControl ? "yes" : "no"} · screenshots: ${
                  capabilities.screenshots ? "yes" : "no"
                }\n`
              : ""),
        );
        return health.available ? 0 : 1;
      }
      case "start": {
        if (refuseUnattendedApproval(json)) return 1;
        const intent = positional.join(" ").trim();
        const target = stringFlag(parsed, "--target");
        if (target !== undefined && !TARGETS.includes(target as SavvyTarget)) {
          throw new SavvyBridgeError(
            "unsupported",
            `--target must be one of ${TARGETS.join("|")}, got ${target}`,
          );
        }
        const snapshot = await client.startTask({
          intent,
          ...(target ? { target: target as SavvyTarget } : {}),
        });
        if (json) emitJson(ok(snapshot));
        else stdout.write(formatSnapshot(snapshot));
        return 0;
      }
      case "pause":
      case "stop": {
        const taskId = positional[0];
        if (!taskId) throw new SavvyBridgeError("unsupported", `${verb} requires a taskId`);
        const snapshot =
          verb === "pause" ? await client.pause(taskId) : await client.stop(taskId);
        if (json) emitJson(ok(snapshot));
        else stdout.write(formatSnapshot(snapshot));
        return 0;
      }
      case "inject": {
        if (refuseUnattendedApproval(json)) return 1;
        const [taskId, ...rest] = positional;
        if (!taskId) throw new SavvyBridgeError("unsupported", "inject requires a taskId");
        const snapshot = await client.inject({ taskId, text: rest.join(" ") });
        if (json) emitJson(ok(snapshot));
        else stdout.write(formatSnapshot(snapshot));
        return 0;
      }
      case "respond": {
        const [taskId, approvalId, decisionRaw] = positional;
        if (!taskId || !approvalId) {
          throw new SavvyBridgeError(
            "unsupported",
            "respond requires <taskId> <approvalId> <approve|deny>",
          );
        }
        const decision = parseDecision(decisionRaw);
        if (decision === "approve" && refuseUnattendedApproval(json)) return 1;
        const snapshot = await client.respond({ taskId, approvalId, decision });
        if (json) emitJson(ok(snapshot));
        else stdout.write(formatSnapshot(snapshot));
        return 0;
      }
      case "events": {
        const taskId = positional[0];
        if (!taskId) throw new SavvyBridgeError("unsupported", "events requires a taskId");
        const afterRaw = stringFlag(parsed, "--after");
        const after = afterRaw === undefined ? undefined : Number(afterRaw);
        if (after !== undefined && !Number.isFinite(after)) {
          throw new SavvyBridgeError("unsupported", "--after must be a number");
        }
        const events = await client.events(taskId, after === undefined ? {} : { after });
        if (json) {
          emitJson(ok({ taskId, events }));
        } else if (events.length === 0) {
          stdout.write("(no events)\n");
        } else {
          for (const event of events) {
            stdout.write(`#${event.seq} ${event.level} ${event.kind}: ${event.message}\n`);
          }
        }
        return 0;
      }
      case "screenshot": {
        const taskId = positional[0];
        if (!taskId) {
          throw new SavvyBridgeError("unsupported", "screenshot requires a taskId");
        }
        const shots = await client.screenshots(taskId);
        const out = stringFlag(parsed, "--out");
        const latest = shots[shots.length - 1];
        if (out) {
          if (!latest) {
            throw new SavvyBridgeError("not_found", `no screenshots for task ${taskId}`);
          }
          if (latest.data.byteLength === 0) {
            throw new SavvyBridgeError(
              "screenshot_unsupported",
              "the task API exposes screenshot artifact metadata only; raw bytes are not available for --out",
            );
          }
          writeFileSync(out, latest.data);
        }
        if (json) {
          emitJson(
            ok({
              taskId,
              savedTo: out ?? null,
              screenshots: shots.map((shot) => ({
                id: shot.id,
                mediaType: shot.mediaType,
                width: shot.width,
                height: shot.height,
                capturedAt: shot.capturedAt,
                bytes: shot.data.byteLength,
                ...(shot.sha256 ? { sha256: shot.sha256 } : {}),
                ...(shot.artifactSize !== undefined
                  ? { artifactSize: shot.artifactSize }
                  : {}),
                ...(shot.artifactName ? { artifactName: shot.artifactName } : {}),
                ...(shot.receiptHash ? { receiptHash: shot.receiptHash } : {}),
                base64: Buffer.from(shot.data).toString("base64"),
              })),
            }),
          );
        } else if (shots.length === 0) {
          stdout.write("(no screenshots)\n");
        } else {
          for (const shot of shots) {
            const dims = shot.width > 0 && shot.height > 0
              ? ` ${shot.width}×${shot.height}`
              : "";
            const size = shot.artifactSize ?? shot.data.byteLength;
            const digest = shot.sha256 ? ` sha256=${shot.sha256.slice(0, 12)}` : "";
            stdout.write(
              `${shot.id}${dims} ${size} B${digest}${
                shot.capturedAt ? ` · ${shot.capturedAt}` : ""
              }\n`,
            );
          }
          if (out) stdout.write(`saved latest screenshot to ${out}\n`);
        }
        return 0;
      }
      default:
        if (json) {
          emitJson(
            fail("INVALID_ARGUMENT", `unknown computer verb: ${verb}`, "run dirgha computer --help"),
          );
        } else {
          stdout.write(USAGE + "\n");
        }
        return 1;
    }
  }

  return {
    name: "computer",
    description:
      "Set up and drive Savvy computer-use tasks (setup/start/status/pause/stop/inject/respond/events/screenshot)",
    async run(argv: string[]): Promise<number> {
      if (argv.includes("--help") || argv.includes("-h") || argv[0] === "help") {
        stdout.write(USAGE + "\n");
        return 0;
      }
      const json = isJsonFlag(argv) || !stdout.isTTY;
      const verb = argv.find((token) => !token.startsWith("-")) ?? "";
      try {
        const parsed = parseArgs(argv.filter((token) => token !== verb));
        if (!verb) {
          if (json) emitJson(fail("INVALID_ARGUMENT", "missing computer verb", "run dirgha computer --help"));
          else stdout.write(USAGE + "\n");
          return 1;
        }
        return await runVerb(verb, parsed, json);
      } catch (error) {
        return writeFailure(error, json);
      }
    },
  };
}

export const computerSubcommand: Subcommand = createComputerSubcommand();
