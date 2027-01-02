/**
 * Process adapter: drives the Savvy engine through its CLI.
 *
 * Every operation is one argv-only child process (`spawn` with
 * `shell: false`), so no value is ever interpreted by a shell. Failures
 * are typed and surfaced with their reason: a missing executable is
 * `engine_unavailable`, a non-zero exit is `command_failed` carrying the
 * engine's stderr, and a malformed JSON reply is `invalid_response`.
 *
 * CLI contract spoken here (Dirgha-AI/savvy `src/savvy/task_cli.py`):
 *   savvy doctor --json                      -> {ok, checks, summary}
 *   savvy task --help                        -> exit 0 when tasks exist
 *   savvy task start --goal <s> [--task-id <id>]
 *   savvy task <status|pause|resume|stop> --task-id <id>
 *   savvy task inject --task-id <id> --message <s>
 *   savvy task respond --task-id <id> --request-id <id> --message <s>
 *   savvy task events --task-id <id> [--after <seq>] [--limit <n>]
 *   savvy task screenshots --task-id <id>
 *
 * The CLI always prints JSON on stdout (no --json flag) and structured errors
 * `{"error": ..., "code": ...}` on stderr.
 */

import { spawn } from "node:child_process";
import {
  SavvyBridgeError,
  assertIdentifier,
  assertText,
  parseCapabilities,
  parseTaskEvent,
  parseTaskScreenshot,
  parseTaskSnapshot,
  type SavvyErrorCode,
  type SavvyHealth,
  type SavvyTaskClient,
} from "./contract.js";
import { redactTaskEvents, redactText } from "./redact.js";

/** Hard output cap per command so a runaway engine cannot exhaust memory. */
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** Set when the process could not start at all (e.g. ENOENT). */
  spawnError?: string;
  timedOut?: boolean;
}

export interface CommandRunOptions {
  timeoutMs?: number;
  /** Extra child environment entries layered over the parent environment. */
  env?: Record<string, string>;
}

export interface CommandRunner {
  run(argv: readonly string[], options?: CommandRunOptions): Promise<CommandResult>;
}

/** Real runner: argv-only child process, no shell, bounded output. */
export function createSpawnRunner(
  spawnImpl: typeof spawn = spawn,
): CommandRunner {
  return {
    async run(argv, options = {}) {
      if (argv.length === 0 || argv[0] === undefined) {
        return { exitCode: 127, stdout: "", stderr: "empty argv", spawnError: "empty argv" };
      }
      const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      return new Promise<CommandResult>((resolve) => {
        const child = spawnImpl(argv[0], argv.slice(1), {
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
        });
        let stdout = "";
        let stderr = "";
        let truncated = false;
        const capture = (chunk: Buffer, current: string): string => {
          const text = current + chunk.toString("utf8");
          if (text.length > MAX_OUTPUT_BYTES) {
            truncated = true;
            return text.slice(0, MAX_OUTPUT_BYTES);
          }
          return text;
        };
        child.stdout?.on("data", (chunk: Buffer) => {
          stdout = capture(chunk, stdout);
        });
        child.stderr?.on("data", (chunk: Buffer) => {
          stderr = capture(chunk, stderr);
        });
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve({ exitCode: 124, stdout, stderr, timedOut: true });
        }, timeoutMs);
        child.on("error", (err: NodeJS.ErrnoException) => {
          clearTimeout(timer);
          resolve({ exitCode: 127, stdout, stderr, spawnError: err.message });
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          if (truncated) {
            stderr = `${stderr}\n[dirgha] output exceeded ${MAX_OUTPUT_BYTES} bytes and was truncated`;
          }
          resolve({ exitCode: code ?? 0, stdout, stderr });
        });
      });
    },
  };
}

/** Model selection recorded in `~/.dirgha/config.json` under `savvy.*`. */
export interface SavvyEngineSelection {
  model?: string;
  baseUrl?: string;
  apiKeyEnv?: string;
}

export interface ProcessAdapterOptions {
  /** Savvy executable; defaults to plain `savvy` resolved by the OS. */
  binary?: string;
  runner?: CommandRunner;
  timeoutMs?: number;
  /** Model selection forwarded to the engine process. */
  engine?: SavvyEngineSelection;
  /** Base environment used to resolve `apiKeyEnv` (defaults to process.env). */
  env?: Record<string, string | undefined>;
}

/** Savvy's own variables for the model selection it can read. */
export const SAVVY_GROUNDER_MODEL_ENV = "SAVVY_GROUNDER_MODEL";
export const SAVVY_BASE_URL_ENV = "SAVVY_BASE_URL";
export const SAVVY_API_KEY_ENV_NAME = "SAVVY_API_KEY_ENV";
export const SAVVY_API_KEY_VAR = "SAVVY_API_KEY";

interface DoctorJson {
  ok: boolean;
  summary?: { pass?: number; warn?: number; fail?: number };
  checks?: Array<{ name: string; status: string; detail?: string }>;
}

function excerpt(text: string, limit = 400): string {
  const cleaned = redactText(text).trim();
  return cleaned.length > limit ? `${cleaned.slice(0, limit)}…` : cleaned;
}

const CLI_ERROR_CODES: ReadonlySet<string> = new Set<SavvyErrorCode>([
  "unauthorized",
  "invalid_token_file",
  "task_not_found",
  "task_exists",
  "invalid_transition",
  "invalid_action",
  "invalid_request",
  "invalid_json",
  "approval_required",
  "approval_denied",
  "gate_block",
  "unknown_request",
  "request_already_answered",
  "unsupported_action",
  "screenshot_unsupported",
  "not_found",
  "cancelled",
]);

function parseCliError(stderr: string): { code: string | null; error: string | null } {
  const trimmed = stderr.trim();
  if (!trimmed.startsWith("{")) return { code: null, error: null };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      return {
        code: typeof record.code === "string" ? record.code : null,
        error: typeof record.error === "string" ? record.error : null,
      };
    }
  } catch {
    // fall through to raw stderr excerpt
  }
  return { code: null, error: null };
}

function requireZero(result: CommandResult, argv: readonly string[]): void {
  if (result.spawnError) {
    throw new SavvyBridgeError(
      "engine_unavailable",
      `could not run ${argv[0]}: ${result.spawnError}`,
    );
  }
  if (result.timedOut) {
    throw new SavvyBridgeError(
      "timeout",
      `${argv.join(" ")} timed out`,
    );
  }
  if (result.exitCode !== 0) {
    const parsed = parseCliError(result.stderr);
    const detail = parsed.error ?? excerpt(result.stderr || result.stdout);
    const code: SavvyErrorCode =
      parsed.code && CLI_ERROR_CODES.has(parsed.code)
        ? (parsed.code as SavvyErrorCode)
        : "command_failed";
    throw new SavvyBridgeError(
      code,
      `${argv.join(" ")} exited ${result.exitCode}${detail ? `: ${detail}` : ""}`,
      { status: result.exitCode, engineCode: parsed.code ?? undefined },
    );
  }
}

function parseJson(stdout: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch {
    throw new SavvyBridgeError(
      "invalid_response",
      `engine reply was not valid JSON: ${excerpt(stdout, 200)}`,
    );
  }
}

export class SavvyProcessAdapter implements SavvyTaskClient {
  private readonly binary: string;
  private readonly runner: CommandRunner;
  private readonly timeoutMs: number;
  private readonly engine: SavvyEngineSelection;
  private readonly env: Record<string, string | undefined>;

  constructor(options: ProcessAdapterOptions = {}) {
    this.binary = options.binary ?? "savvy";
    this.runner = options.runner ?? createSpawnRunner();
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.engine = options.engine ?? {};
    this.env = options.env ?? process.env;
  }

  /**
   * Forward the configured model selection to the engine process. The model
   * goes to `SAVVY_GROUNDER_MODEL`, the variable Savvy reads; the endpoint
   * and key-variable name travel alongside, and the key itself is copied
   * from the named variable into `SAVVY_API_KEY` so the engine can reach a
   * hosted endpoint without ever putting the key in argv.
   */
  private engineEnv(): Record<string, string> | undefined {
    const forwarded: Record<string, string> = {};
    const model = this.engine.model?.trim();
    if (model) forwarded[SAVVY_GROUNDER_MODEL_ENV] = model;
    const baseUrl = this.engine.baseUrl?.trim();
    if (baseUrl) forwarded[SAVVY_BASE_URL_ENV] = baseUrl;
    const apiKeyEnv = this.engine.apiKeyEnv?.trim();
    if (apiKeyEnv) {
      forwarded[SAVVY_API_KEY_ENV_NAME] = apiKeyEnv;
      const key = this.env[apiKeyEnv]?.trim();
      if (key) forwarded[SAVVY_API_KEY_VAR] = key;
    }
    return Object.keys(forwarded).length > 0 ? forwarded : undefined;
  }

  private async runCli(argv: readonly string[]): Promise<CommandResult> {
    const env = this.engineEnv();
    return this.runner.run([this.binary, ...argv], {
      timeoutMs: this.timeoutMs,
      ...(env ? { env } : {}),
    });
  }

  private async taskOp(verb: string, args: readonly string[]): Promise<ReturnType<typeof parseTaskSnapshot>> {
    const argv = ["task", verb, ...args];
    const result = await this.runCli(argv);
    requireZero(result, [this.binary, ...argv]);
    return parseTaskSnapshot(parseJson(result.stdout));
  }

  async health(): Promise<SavvyHealth> {
    const argv = ["doctor", "--json"];
    const result = await this.runCli(argv);
    if (result.spawnError) {
      return {
        available: false,
        reason: `no Savvy engine at ${this.binary}: ${result.spawnError}`,
        engine: null,
        version: null,
      };
    }
    if (result.timedOut) {
      return {
        available: false,
        reason: "savvy doctor --json timed out",
        engine: null,
        version: null,
      };
    }
    if (result.exitCode !== 0) {
      return {
        available: false,
        reason: `savvy doctor --json exited ${result.exitCode}: ${excerpt(result.stderr || result.stdout, 200)}`,
        engine: null,
        version: null,
      };
    }
    const doctor = parseJson(result.stdout) as DoctorJson;
    if (typeof doctor.ok !== "boolean") {
      throw new SavvyBridgeError(
        "invalid_response",
        `doctor reply has no boolean ok: ${excerpt(result.stdout, 200)}`,
      );
    }
    return {
      available: doctor.ok,
      reason: doctor.ok ? null : "savvy doctor reported a failed check",
      engine: "savvy",
      version: null,
    };
  }

  async capabilities() {
    const health = await this.health();
    const taskProbe = await this.runCli(["task", "--help"]);
    const screenshotProbe = await this.runCli(["task", "screenshots", "--help"]);
    return parseCapabilities({
      engine: "savvy",
      version: null,
      dryRunDefault: true,
      taskControl: health.available && taskProbe.exitCode === 0 && !taskProbe.spawnError,
      approvals: true,
      screenshots:
        health.available &&
        screenshotProbe.exitCode === 0 &&
        !screenshotProbe.spawnError,
      surfaces: ["desktop", "browser", "terminal", "phone"],
    });
  }

  async startTask(input: { intent: string; target?: string; taskId?: string }) {
    const intent = assertText(input.intent, "intent");
    if (input.target !== undefined) assertIdentifier(input.target, "target");
    const args = ["--goal", intent];
    if (input.taskId !== undefined) {
      args.push("--task-id", assertIdentifier(input.taskId, "taskId"));
    }
    return this.taskOp("start", args);
  }

  private taskRef(taskId: string): string {
    return assertIdentifier(taskId, "taskId");
  }

  async pause(taskId: string) {
    return this.taskOp("pause", ["--task-id", this.taskRef(taskId)]);
  }

  async stop(taskId: string) {
    return this.taskOp("stop", ["--task-id", this.taskRef(taskId)]);
  }

  async status(taskId: string) {
    return this.taskOp("status", ["--task-id", this.taskRef(taskId)]);
  }

  async inject(input: { taskId: string; text: string }) {
    const taskId = this.taskRef(input.taskId);
    const text = assertText(input.text, "text");
    return this.taskOp("inject", ["--task-id", taskId, "--message", text]);
  }

  async respond(input: { taskId: string; approvalId: string; decision: string }) {
    const taskId = this.taskRef(input.taskId);
    const approvalId = assertIdentifier(input.approvalId, "approvalId");
    if (input.decision !== "approve" && input.decision !== "deny") {
      throw new SavvyBridgeError(
        "unsupported",
        `respond decision must be approve or deny, got ${input.decision}`,
      );
    }
    return this.taskOp("respond", [
      "--task-id",
      taskId,
      "--request-id",
      approvalId,
      "--message",
      input.decision,
    ]);
  }

  async events(taskId: string, options: { after?: number; limit?: number } = {}) {
    const id = this.taskRef(taskId);
    const args = ["--task-id", id];
    if (typeof options.after === "number" && Number.isFinite(options.after)) {
      args.push("--after", String(Math.trunc(options.after)));
    }
    if (typeof options.limit === "number" && Number.isFinite(options.limit)) {
      args.push("--limit", String(Math.trunc(options.limit)));
    }
    const argv = ["task", "events", ...args];
    const result = await this.runCli(argv);
    requireZero(result, [this.binary, ...argv]);
    const parsed = parseJson(result.stdout) as { events?: unknown; task_id?: unknown };
    if (!Array.isArray(parsed.events)) {
      throw new SavvyBridgeError("invalid_response", "events reply has no events array");
    }
    const resolvedTaskId =
      typeof parsed.task_id === "string" && parsed.task_id.length > 0
        ? parsed.task_id
        : id;
    return redactTaskEvents(
      parsed.events.map((item) =>
        parseTaskEvent(item, { taskId: resolvedTaskId }),
      ),
    );
  }

  async screenshots(taskId: string) {
    const id = this.taskRef(taskId);
    const argv = ["task", "screenshots", "--task-id", id];
    const result = await this.runCli(argv);
    requireZero(result, [this.binary, ...argv]);
    const parsed = parseJson(result.stdout) as { screenshots?: unknown; task_id?: unknown };
    if (!Array.isArray(parsed.screenshots)) {
      throw new SavvyBridgeError(
        "invalid_response",
        "screenshots reply has no screenshots array",
      );
    }
    const resolvedTaskId =
      typeof parsed.task_id === "string" && parsed.task_id.length > 0
        ? parsed.task_id
        : id;
    return parsed.screenshots.map((item) =>
      parseTaskScreenshot(item, { taskId: resolvedTaskId }),
    );
  }
}
