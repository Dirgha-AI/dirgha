/**
 * Concrete execution backends for the durable runner.
 *
 * This module is intentionally self-contained: the runner's shared types live
 * beside it in the integrator's tree, so the structurally compatible shapes are
 * declared here and reconciled when the slices are merged.
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { ExecutorStepUsage, RelayLegContext, WaitResume } from "./types.ts";
import { SshTransport, type RemoteCommandPolicy, type RemoteTarget } from "./transport.ts";
import {
  buildCommandBrief,
  buildRelayHttpSystemPrompt,
  buildRelayHttpUserBrief,
  extractRelayHttpArtifact,
  type RelayBriefLeg,
} from "../avatars/relay-brief.ts";
import { resolveRoleModel, type RoleModelMap } from "../avatars/role-models.ts";
import {
  resolveRunnerSandboxPolicy,
  selectRunnerSandbox,
  type RunnerSandboxAdapter,
  type RunnerSandboxMode,
  type RunnerSandboxPolicy,
} from "./sandbox.ts";

export interface CheckpointCallback {
  (state: unknown): Promise<void>;
  (seq: number, state: unknown): Promise<void>;
}

export interface RunnerAvatar {
  id: string;
  name: string;
  role: string;
  instructions: string;
  model: string;
  roleModels?: RoleModelMap;
  status: string;
}

export interface ExecutorInput {
  run: unknown;
  automation: { id: string; name: string; prompt: string } | null;
  avatar?: RunnerAvatar | null;
  checkpoint: unknown;
  onCheckpoint: CheckpointCallback;
  signal?: AbortSignal;
  /** Present when this attempt resumes a run that was parked on a wait. */
  resume?: WaitResume | null;
  /** Present only when this run executes a relay leg. */
  relay?: RelayLegContext | null;
  /** Clean per-leg workspace directory created by the runner for relay legs. */
  workspaceDir?: string;
}

export interface ExecutorResult {
  status: "succeeded" | "failed";
  output?: string;
  error?: string;
  errorClass?: string;
  retryable?: boolean;
  retryAfterMs?: number;
  /** Candidate artifact produced by a relay leg. */
  artifact?: { content: string; filename?: string };
  /** Per-call model usage for the per-step cost ledger, when reported. */
  usage?: ExecutorStepUsage;
}

export interface RunnerExecutor {
  execute(input: ExecutorInput): Promise<ExecutorResult>;
}

const ERROR_MAX_CHARS = 500;
const DEFAULT_COMMAND_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_HTTP_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_CHARS = 200_000;

function noAutomationResult(): ExecutorResult {
  return {
    status: "failed",
    error: "no_automation",
    errorClass: "no_automation",
    retryable: false,
  };
}

function promptFrom(input: ExecutorInput): string | null {
  const automation = input.automation;
  if (!automation) return null;
  return typeof automation.prompt === "string" ? automation.prompt : "";
}

function commandPromptFrom(input: ExecutorInput): string | null {
  const routine = promptFrom(input);
  if (routine === null) return null;
  const avatar = input.avatar;
  if (!avatar) return routine;
  const name = typeof avatar.name === "string" ? avatar.name : "";
  const role = typeof avatar.role === "string" ? avatar.role : "";
  const instructions = typeof avatar.instructions === "string" ? avatar.instructions : "";
  return `You are ${name} (${role}).\n${instructions}\n\nRoutine:\n${routine}`;
}

function redact(text: string, secret: string | undefined): string {
  if (!secret) return text;
  return text.split(secret).join("[redacted]");
}

function truncateOutput(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars);
}

const RELAY_ENV_KEEP = [
  "PATH",
  "Path",
  "SYSTEMROOT",
  "SystemRoot",
  "COMSPEC",
  "ComSpec",
  "PATHEXT",
  "WINDIR",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "OS",
  "LANG",
  "LC_ALL",
];

/**
 * Clean environment for a relay-leg command process: no OPENCODE_* session
 * ids, no DIRGHA_* runner/control-plane vars, no *_TOKEN / *_API_KEY values
 * from the parent environment. HOME, USERPROFILE, TMPDIR and TMP (plus
 * TEMP/XDG dirs) point inside the disposable leg workspace. Explicit executor
 * options.env entries are the only added variables (operator configuration).
 */
function buildRelayEnv(workspaceDir: string, explicit?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of RELAY_ENV_KEEP) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  env.HOME = workspaceDir;
  env.USERPROFILE = workspaceDir;
  env.TMPDIR = workspaceDir;
  env.TMP = workspaceDir;
  env.TEMP = workspaceDir;
  env.XDG_CONFIG_HOME = workspaceDir;
  env.XDG_CACHE_HOME = workspaceDir;
  if (explicit) {
    for (const [key, value] of Object.entries(explicit)) {
      env[key] = value;
    }
  }
  return env;
}

function isValidRelayArtifactPath(value: string): boolean {
  if (typeof value !== "string" || value.length === 0 || value.length > 200) return false;
  if (value.includes("\0") || value.includes("\\")) return false;
  if (value.startsWith("/") || isAbsolute(value) || /^[A-Za-z]:/.test(value)) return false;
  const segments = value.split("/");
  if (segments.length > 8) return false;
  return segments.every(
    (segment) =>
      segment.length > 0 &&
      segment !== "." &&
      segment !== ".." &&
      /^[A-Za-z0-9._-]+$/.test(segment) &&
      /^[A-Za-z]:/.test(segment) === false,
  );
}

function resolveRelayArtifactFile(workspaceDir: string, artifactPath: string): string {
  if (!isValidRelayArtifactPath(artifactPath)) throw new Error("invalid_artifact_path");
  const root = resolve(workspaceDir);
  const full = resolve(root, artifactPath);
  const rel = relative(root, full);
  if (rel === "" || rel === ".." || rel.startsWith(`..\\`) || rel.startsWith("../") || isAbsolute(rel)) {
    throw new Error("invalid_artifact_path");
  }
  return full;
}

function readRelayWorkspaceArtifact(
  workspaceDir: string,
  relay: RelayLegContext,
): { content: string; filename: string } | undefined {
  try {
    const target = resolveRelayArtifactFile(workspaceDir, relay.artifactPath);
    if (!existsSync(target)) return undefined;
    const content = readFileSync(target, "utf8");
    if (relay.baseArtifact !== null && content === relay.baseArtifact.content) return undefined;
    return { content, filename: relay.artifactPath };
  } catch {
    return undefined;
  }
}

function relayBriefFrom(relay: RelayLegContext): RelayBriefLeg {
  return {
    goalPrompt: relay.goalPrompt,
    direction: relay.direction,
    targetScore: relay.targetScore,
    baseScore: relay.baseScore,
    baseArtifact: relay.baseArtifact,
    artifactPath: relay.artifactPath,
    ...(relay.slotIndex !== undefined ? { slotIndex: relay.slotIndex } : {}),
    ...(relay.tier !== undefined ? { tier: relay.tier } : {}),
  };
}

export type MockExecutorHandler = (input: ExecutorInput) => ExecutorResult | Promise<ExecutorResult>;

/** Scriptable executor for tests; records every input it receives. */
export class MockExecutor implements RunnerExecutor {
  calls: ExecutorInput[];
  private handler: MockExecutorHandler;

  constructor(handler: MockExecutorHandler, record?: ExecutorInput[]) {
    this.handler = handler;
    this.calls = record ?? [];
  }

  async execute(input: ExecutorInput): Promise<ExecutorResult> {
    this.calls.push(input);
    return await this.handler(input);
  }
}

export interface CommandExecutorOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  promptVia?: "stdin" | "arg";
  maxOutputChars?: number;
  /** Sandbox policy mode ("off" default, "auto", "strict") or full policy. */
  sandbox?: RunnerSandboxMode | RunnerSandboxPolicy;
  /** Resolved sandbox policy; takes precedence over `sandbox`. */
  sandboxPolicy?: RunnerSandboxPolicy;
  /** Injectable sandbox adapter (tests); defaults to platform selection. */
  sandboxAdapter?: RunnerSandboxAdapter;
  /** Optional DIRGHA_SANDBOX-style adapter name override. */
  sandboxName?: string;
}

function sandboxRefusalMessage(
  policy: RunnerSandboxPolicy,
  adapterName: string,
  reason: string,
): string {
  const lead =
    policy.mode === "strict"
      ? "Strict sandbox mode refused execution"
      : "Sandbox mode refused execution";
  return (
    `${lead}: sandbox mode "${policy.mode}" is enabled but no usable OS sandbox ` +
    `is available (adapter: ${adapterName}, reason: ${reason}). The command was NOT run ` +
    `uncontained. Install bubblewrap (Linux) or switch sandbox mode to "off".`
  );
}

/** Runs a headless CLI (for example `dirgha --print`) as a child process. */
export class CommandExecutor implements RunnerExecutor {
  private options: CommandExecutorOptions;
  private readonly sandboxPolicy: RunnerSandboxPolicy;
  private sandboxAdapterPromise: Promise<RunnerSandboxAdapter> | null = null;

  constructor(options: CommandExecutorOptions) {
    this.options = options;
    const sandboxOption = options.sandbox;
    const explicitMode =
      options.sandboxPolicy?.mode ??
      (typeof sandboxOption === "string" ? sandboxOption : sandboxOption?.mode);
    const explicitNetwork =
      options.sandboxPolicy?.networkAllowed ??
      (typeof sandboxOption === "object" ? sandboxOption.networkAllowed : undefined);
    this.sandboxPolicy = resolveRunnerSandboxPolicy({
      mode: explicitMode,
      networkAllowed: explicitNetwork,
      env: process.env,
    });
  }

  private getSandboxAdapter(): Promise<RunnerSandboxAdapter> {
    if (this.options.sandboxAdapter) return Promise.resolve(this.options.sandboxAdapter);
    if (!this.sandboxAdapterPromise) {
      this.sandboxAdapterPromise = selectRunnerSandbox(this.options.sandboxName);
    }
    return this.sandboxAdapterPromise;
  }

  async execute(input: ExecutorInput): Promise<ExecutorResult> {
    const relay = input.relay ?? null;
    const relayInstructions = relay
      ? relay.instructions ?? input.avatar?.instructions ?? null
      : null;
    const prompt = relay
      ? buildCommandBrief(relayBriefFrom(relay), relayInstructions)
      : commandPromptFrom(input);
    if (prompt === null) return noAutomationResult();

    if (input.signal?.aborted) {
      return {
        status: "failed",
        error: "aborted",
        errorClass: "aborted",
        retryable: false,
      };
    }

    const timeoutMs = this.options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    const maxOutputChars = this.options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
    const promptVia = this.options.promptVia ?? "stdin";
    const args = [...(this.options.args ?? [])];
    if (promptVia === "arg") args.push(prompt);

    const cwd = relay ? input.workspaceDir ?? this.options.cwd : this.options.cwd;
    const env: NodeJS.ProcessEnv = relay
      ? buildRelayEnv(input.workspaceDir ?? this.options.cwd ?? process.cwd(), this.options.env)
      : {
          ...process.env,
          ...(this.options.env ?? {}),
        };

    const sanitizeError = (text: string): string =>
      truncateOutput(redact(text, prompt), ERROR_MAX_CHARS);

    if (this.sandboxPolicy.mode !== "off") {
      let adapter: RunnerSandboxAdapter;
      try {
        adapter = await this.getSandboxAdapter();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          status: "failed",
          error: sanitizeError(
            sandboxRefusalMessage(this.sandboxPolicy, "unknown", message),
          ),
          errorClass: "sandbox_unavailable",
          retryable: false,
        };
      }
      let availability: { available: boolean; reason: string };
      try {
        availability = await adapter.availability();
      } catch (err) {
        availability = {
          available: false,
          reason: `availability probe threw: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      if (!availability.available) {
        return {
          status: "failed",
          error: sanitizeError(
            sandboxRefusalMessage(this.sandboxPolicy, adapter.name, availability.reason),
          ),
          errorClass: "sandbox_unavailable",
          retryable: false,
        };
      }
      // Sandboxed commands get a clean environment (no ambient runner
      // tokens/keys) plus explicit operator-provided options.env entries.
      const sandboxCwd = cwd ?? process.cwd();
      const sandboxEnv = buildRelayEnv(
        relay ? input.workspaceDir ?? sandboxCwd : sandboxCwd,
        this.options.env,
      ) as Record<string, string>;
      try {
        const result = await adapter.exec({
          command: [this.options.command, ...args],
          cwd: sandboxCwd,
          env: sandboxEnv,
          writablePaths: [sandboxCwd],
          networkAllowed: this.sandboxPolicy.networkAllowed,
          timeoutMs,
          signal: input.signal,
          ...(promptVia === "stdin" ? { stdin: prompt } : {}),
        });
        if (result.aborted || input.signal?.aborted) {
          return {
            status: "failed",
            error: "aborted",
            errorClass: "aborted",
            retryable: false,
          };
        }
        const output = truncateOutput(result.stdout, maxOutputChars);
        if (result.timedOut) {
          return {
            status: "failed",
            error: "timeout",
            errorClass: "timeout",
            retryable: true,
            output,
          };
        }
        if (result.exitCode === 0) {
          if (relay && input.workspaceDir) {
            const artifact = readRelayWorkspaceArtifact(input.workspaceDir, relay);
            if (artifact) return { status: "succeeded", output, artifact };
          }
          return { status: "succeeded", output };
        }
        const detail = result.stderr.trim() || result.stdout.trim() || "command_exit";
        return {
          status: "failed",
          error: sanitizeError(detail),
          errorClass: "command_exit",
          retryable: false,
          output,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          status: "failed",
          error: sanitizeError(message) || "sandbox_error",
          errorClass: "sandbox_error",
          retryable: false,
        };
      }
    }

    return new Promise<ExecutorResult>((resolve) => {
      let settled = false;
      let stdout = "";
      let stderr = "";
      let timeoutTimer: NodeJS.Timeout | null = null;
      let killTimer: NodeJS.Timeout | null = null;

      const cleanup = () => {
        if (timeoutTimer !== null) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (input.signal) input.signal.removeEventListener("abort", onAbort);
      };

      const killChild = (child: ReturnType<typeof spawn>) => {
        try {
          child.kill("SIGTERM");
        } catch {
          // The child may already have exited.
        }
        if (killTimer === null) {
          killTimer = setTimeout(() => {
            killTimer = null;
            try {
              child.kill("SIGKILL");
            } catch {
              // The child may already have exited.
            }
          }, 1000);
          killTimer.unref?.();
        }
      };

      const finish = (result: ExecutorResult) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(this.options.command, args, {
          cwd,
          env,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          shell: false,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        finish({
          status: "failed",
          error: sanitizeError(message) || "spawn_error",
          errorClass: "spawn_error",
          retryable: false,
        });
        return;
      }

      function onAbort() {
        killChild(child);
        finish({
          status: "failed",
          error: "aborted",
          errorClass: "aborted",
          retryable: false,
        });
      }

      if (input.signal) input.signal.addEventListener("abort", onAbort, { once: true });

      child.on("error", (error) => {
        const message = error instanceof Error ? error.message : String(error);
        finish({
          status: "failed",
          error: sanitizeError(message) || "spawn_error",
          errorClass: "spawn_error",
          retryable: false,
        });
      });

      child.on("close", (code) => {
        if (killTimer !== null) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        const output = truncateOutput(stdout, maxOutputChars);
        if (code === 0) {
          if (relay && input.workspaceDir) {
            const artifact = readRelayWorkspaceArtifact(input.workspaceDir, relay);
            if (artifact) {
              finish({ status: "succeeded", output, artifact });
              return;
            }
          }
          finish({ status: "succeeded", output });
          return;
        }
        const detail = stderr.trim() || stdout.trim() || "command_exit";
        finish({
          status: "failed",
          error: sanitizeError(detail),
          errorClass: "command_exit",
          retryable: false,
          output,
        });
      });

      if (child.stdout) {
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          if (stdout.length >= maxOutputChars) return;
          stdout += chunk.slice(0, maxOutputChars - stdout.length);
        });
      }
      if (child.stderr) {
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk: string) => {
          if (stderr.length >= maxOutputChars) return;
          stderr += chunk.slice(0, maxOutputChars - stderr.length);
        });
      }
      if (child.stdin) {
        child.stdin.on("error", () => {
          // Ignore EPIPE when the child exits before reading stdin.
        });
        if (promptVia === "stdin") {
          child.stdin.end(prompt);
        } else {
          child.stdin.end();
        }
      }

      timeoutTimer = setTimeout(() => {
        timeoutTimer = null;
        if (settled) return;
        killChild(child);
        finish({
          status: "failed",
          error: "timeout",
          errorClass: "timeout",
          retryable: true,
          output: truncateOutput(stdout, maxOutputChars),
        });
      }, timeoutMs);
      timeoutTimer.unref?.();
    });
  }
}

export interface HttpExecutorOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  /** Provider label recorded in the cost ledger (defaults to "http"). */
  provider?: string;
  timeoutMs?: number;
  maxOutputChars?: number;
  systemPrompt?: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
}

/** Calls an OpenAI-compatible chat-completions endpoint. */
export class HttpExecutor implements RunnerExecutor {
  private options: HttpExecutorOptions;

  constructor(options: HttpExecutorOptions) {
    this.options = options;
  }

  async execute(input: ExecutorInput): Promise<ExecutorResult> {
    const relay = input.relay ?? null;
    const prompt = relay ? buildRelayHttpUserBrief(relayBriefFrom(relay)) : promptFrom(input);
    if (prompt === null) return noAutomationResult();

    const timeoutMs = this.options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    const maxOutputChars = this.options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
    const apiKey = this.options.apiKey;
    const fetchImpl = this.options.fetchImpl ?? globalThis.fetch;

    const url = `${this.options.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...(this.options.headers ?? {}),
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    };
    const messages: Array<{ role: string; content: string }> = [];
    const avatar = input.avatar ?? null;
    let model: string;
    let systemPrompt: string | undefined;
    if (relay) {
      const relayModel = typeof relay.model === "string" && relay.model.length > 0 ? relay.model : undefined;
      const avatarModel = avatar && typeof avatar.model === "string" && avatar.model.length > 0 ? avatar.model : undefined;
      const baseModel = relayModel ?? avatarModel ?? this.options.model;
      const roleModels = { ...(avatar?.roleModels ?? {}), ...(relay.roleModels ?? {}) };
      model = resolveRoleModel(roleModels, baseModel, "writer").model;
      const relayInstructions =
        typeof relay.instructions === "string" && relay.instructions.trim().length > 0 ? relay.instructions : undefined;
      const avatarInstructions =
        avatar && typeof avatar.instructions === "string" && avatar.instructions.length > 0 ? avatar.instructions : undefined;
      systemPrompt = buildRelayHttpSystemPrompt(
        relayBriefFrom(relay),
        relayInstructions ?? avatarInstructions ?? this.options.systemPrompt ?? null,
      );
    } else {
      const baseModel =
        avatar && typeof avatar.model === "string" && avatar.model.length > 0 ? avatar.model : this.options.model;
      model = resolveRoleModel(avatar?.roleModels, baseModel, "writer").model;
      systemPrompt =
        avatar && typeof avatar.instructions === "string" && avatar.instructions.length > 0
          ? avatar.instructions
          : this.options.systemPrompt;
    }
    if (systemPrompt) {
      messages.push({ role: "system", content: systemPrompt });
    }
    messages.push({ role: "user", content: prompt });

    const body = JSON.stringify({
      model,
      messages,
      stream: false,
    });

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const signal = input.signal
      ? AbortSignal.any([controller.signal, input.signal])
      : controller.signal;

    const safeError = (text: string): string =>
      truncateOutput(redact(text, apiKey), ERROR_MAX_CHARS);

    const classifyThrow = (error: unknown): ExecutorResult => {
      const message = error instanceof Error ? error.message : String(error);
      if (timedOut) {
        return {
          status: "failed",
          error: "timeout",
          errorClass: "timeout",
          retryable: true,
        };
      }
      if (input.signal?.aborted) {
        return {
          status: "failed",
          error: "aborted",
          errorClass: "aborted",
          retryable: false,
        };
      }
      return {
        status: "failed",
        error: safeError(message) || "network",
        errorClass: "network",
        retryable: true,
      };
    };

    try {
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: "POST",
          headers,
          body,
          signal,
        });
      } catch (error) {
        return classifyThrow(error);
      }

      if (response.status < 200 || response.status >= 300) {
        let raw = "";
        try {
          raw = await response.text();
        } catch {
          raw = "";
        }
        const redacted = redact(raw, apiKey).slice(0, 4000).trim();
        return {
          status: "failed",
          error: truncateOutput(redacted || `http_${response.status}`, 300),
          errorClass: `http_${response.status}`,
          retryable: response.status === 429 || response.status >= 500,
        };
      }

      let bodyText: string;
      try {
        bodyText = await response.text();
      } catch (error) {
        return classifyThrow(error);
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(bodyText);
      } catch {
        return {
          status: "failed",
          error: "bad_response",
          errorClass: "bad_response",
          retryable: true,
        };
      }

      const content = extractContent(parsed);
      if (typeof content !== "string" || content.length === 0) {
        return {
          status: "failed",
          error: "bad_response",
          errorClass: "bad_response",
          retryable: true,
        };
      }

      const output = content.slice(0, maxOutputChars);
      const usage = extractStepUsage(parsed, {
        model,
        provider: this.options.provider ?? "http",
      });
      if (relay) {
        return {
          status: "succeeded",
          output,
          artifact: { content: extractRelayHttpArtifact(content), filename: relay.artifactPath },
          ...(usage ? { usage } : {}),
        };
      }
      return {
        status: "succeeded",
        output,
        ...(usage ? { usage } : {}),
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

function extractContent(parsed: unknown): unknown {
  if (!parsed || typeof parsed !== "object") return undefined;
  const choices = (parsed as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return undefined;
  const first = choices[0];
  if (!first || typeof first !== "object") return undefined;
  const message = (first as { message?: unknown }).message;
  if (!message || typeof message !== "object") return undefined;
  return (message as { content?: unknown }).content;
}

function nonNegInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : 0;
}

/**
 * Read token usage from an OpenAI-compatible response. Returns undefined when
 * the response carries no usage block rather than fabricating zeros. Pricing
 * is reported as unknown: the control plane has no price catalogue, so a
 * null cost is the honest value.
 */
function extractStepUsage(
  parsed: unknown,
  meta: { model: string; provider: string },
): ExecutorStepUsage | undefined {
  if (!parsed || typeof parsed !== "object") return undefined;
  const raw = (parsed as { usage?: unknown }).usage;
  if (!raw || typeof raw !== "object") return undefined;
  const usage = raw as Record<string, unknown>;
  const details =
    usage.prompt_tokens_details && typeof usage.prompt_tokens_details === "object"
      ? (usage.prompt_tokens_details as Record<string, unknown>)
      : null;
  const inputTokens = nonNegInt(usage.prompt_tokens ?? usage.input_tokens);
  const outputTokens = nonNegInt(usage.completion_tokens ?? usage.output_tokens);
  const cachedTokens = nonNegInt(details?.cached_tokens ?? usage.cached_tokens);
  return {
    model: meta.model,
    provider: meta.provider,
    role: "writer",
    inputTokens,
    outputTokens,
    cachedTokens,
    costUsd: null,
    pricing: "unknown",
  };
}

export interface RemoteCommandExecutorOptions extends RemoteTarget {
  /** Remote command line (default `dirgha --print`); the prompt is sent on stdin. */
  command?: string;
  timeoutMs?: number;
  maxOutputChars?: number;
  sshBinary?: string;
  /** First-token allowlist; defaults to the first token of `command`. */
  allowedCommands?: string[];
  policy?: RemoteCommandPolicy;
  connectTimeoutSeconds?: number;
  platform?: NodeJS.Platform;
  spawnImpl?: typeof spawn;
}

/**
 * Runs the headless agent on a registered remote device over a transport
 * adapter (`SshTransport` by default). Missing ssh is reported as
 * `transport_unavailable`, never as a successful run.
 */
export class RemoteCommandExecutor implements RunnerExecutor {
  private readonly options: RemoteCommandExecutorOptions;
  private readonly transport: SshTransport;
  private readonly target: RemoteTarget;
  private readonly remoteCommand: string;

  constructor(options: RemoteCommandExecutorOptions) {
    this.options = options;
    this.remoteCommand = options.command ?? "dirgha --print";
    this.target = {
      host: options.host,
      ...(options.port !== undefined ? { port: options.port } : {}),
      ...(options.user !== undefined ? { user: options.user } : {}),
      ...(options.identityFile !== undefined ? { identityFile: options.identityFile } : {}),
      ...(options.proxyJump !== undefined ? { proxyJump: options.proxyJump } : {}),
      ...(options.knownHostsFile !== undefined ? { knownHostsFile: options.knownHostsFile } : {}),
      ...(options.hostKeyChecking !== undefined ? { hostKeyChecking: options.hostKeyChecking } : {}),
    };
    const firstToken = this.remoteCommand.trim().split(/\s+/)[0] ?? "";
    const allowedCommands =
      options.policy?.allowedCommands ?? options.allowedCommands ?? (firstToken ? [firstToken] : []);
    this.transport = new SshTransport({
      ...(options.sshBinary !== undefined ? { sshBinary: options.sshBinary } : {}),
      ...(options.timeoutMs !== undefined ? { defaultTimeoutMs: options.timeoutMs } : {}),
      ...(options.maxOutputChars !== undefined ? { defaultMaxOutputChars: options.maxOutputChars } : {}),
      ...(options.connectTimeoutSeconds !== undefined
        ? { connectTimeoutSeconds: options.connectTimeoutSeconds }
        : {}),
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
      ...(options.spawnImpl !== undefined ? { spawnImpl: options.spawnImpl } : {}),
      policy: { ...(options.policy ?? {}), allowedCommands },
    });
  }

  async execute(input: ExecutorInput): Promise<ExecutorResult> {
    const relay = input.relay ?? null;
    const relayInstructions = relay
      ? relay.instructions ?? input.avatar?.instructions ?? null
      : null;
    const prompt = relay
      ? buildCommandBrief(relayBriefFrom(relay), relayInstructions)
      : commandPromptFrom(input);
    if (prompt === null) return noAutomationResult();
    if (input.signal?.aborted) {
      return { status: "failed", error: "aborted", errorClass: "aborted", retryable: false };
    }

    const timeoutMs = this.options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    const maxOutputChars = this.options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
    const result = await this.transport.run({
      target: this.target,
      command: this.remoteCommand,
      stdin: prompt,
      timeoutMs,
      maxOutputChars,
      ...(input.signal ? { signal: input.signal } : {}),
    });

    const output = truncateOutput(result.stdout, maxOutputChars);
    const sanitizeError = (text: string): string => truncateOutput(redact(text, prompt), ERROR_MAX_CHARS);

    if (result.errorClass === "ssh_unavailable") {
      return {
        status: "failed",
        error: sanitizeError(result.error ?? "ssh_unavailable"),
        errorClass: "transport_unavailable",
        retryable: false,
      };
    }
    if (result.errorClass === "aborted") {
      return { status: "failed", error: "aborted", errorClass: "aborted", retryable: false };
    }
    if (result.timedOut || result.errorClass === "timeout") {
      return {
        status: "failed",
        error: "timeout",
        errorClass: "timeout",
        retryable: true,
        output,
      };
    }
    if (result.errorClass !== undefined) {
      return {
        status: "failed",
        error: sanitizeError(result.error ?? result.errorClass),
        errorClass: result.errorClass,
        retryable: false,
        output,
      };
    }
    if (result.status === 0) {
      return { status: "succeeded", output };
    }
    const detail = result.stderr.trim() || result.stdout.trim() || "command_exit";
    return {
      status: "failed",
      error: sanitizeError(detail),
      errorClass: "command_exit",
      retryable: false,
      output,
    };
  }
}
