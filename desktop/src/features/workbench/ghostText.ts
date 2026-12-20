/**
 * Opt-in editor ghost text (D7).
 *
 * A Monaco `InlineCompletionsProvider` backed by an injectable completion
 * endpoint (the app-server `editor/complete` RPC in production, a mock in
 * tests). The feature is off by default, persists through settings/update,
 * debounces typing, cancels stale requests, and bounds every request by a
 * latency budget. Nothing here logs or telemeters editor content.
 */

import type * as Monaco from "monaco-editor/esm/vs/editor/editor.api.js";

import type { SettingsSnapshot } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";

const MAX_PREFIX_CHARS = 6_000;
const MAX_SUFFIX_CHARS = 2_000;
const MIN_LATENCY_BUDGET_MS = 100;
const MAX_LATENCY_BUDGET_MS = 5_000;
const MIN_DEBOUNCE_MS = 0;
const MAX_DEBOUNCE_MS = 2_000;
const MIN_MAX_TOKENS = 1;
const MAX_MAX_TOKENS = 512;

export interface InlineCompletionSettings {
  enabled: boolean;
  debounceMs: number;
  latencyBudgetMs: number;
  maxTokens: number;
}

export const DEFAULT_INLINE_COMPLETION_SETTINGS: InlineCompletionSettings = {
  enabled: false,
  debounceMs: 120,
  latencyBudgetMs: 800,
  maxTokens: 64,
};

export interface CompletionRequest {
  path: string;
  language: string;
  prefix: string;
  suffix: string;
  workspacePath?: string;
  maxTokens: number;
  timeoutMs: number;
}

export interface CompletionResult {
  text: string;
  model?: string;
}

export interface CompletionEndpoint {
  complete(
    request: CompletionRequest,
    options?: { signal?: AbortSignal },
  ): Promise<CompletionResult>;
}

export type InlineCompletionDisabledReason =
  | "disabled"
  | "no_model"
  | "no_provider";

export interface InlineCompletionAvailability {
  available: boolean;
  reason: InlineCompletionDisabledReason | null;
}

export interface GhostTextConfig {
  settings: InlineCompletionSettings;
  availability: InlineCompletionAvailability;
  endpoint: CompletionEndpoint | null;
  workspacePath?: string;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function boundedNumber(
  value: unknown,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.round(value)));
}

/** Read the persisted editor.inlineCompletions settings defensively. */
export function readInlineCompletionSettings(
  settings: SettingsSnapshot | null | undefined,
): InlineCompletionSettings {
  const editor = record(record(settings).editor);
  const inline = record(editor.inlineCompletions);
  return {
    enabled: inline.enabled === true,
    debounceMs: boundedNumber(
      inline.debounceMs,
      DEFAULT_INLINE_COMPLETION_SETTINGS.debounceMs,
      MIN_DEBOUNCE_MS,
      MAX_DEBOUNCE_MS,
    ),
    latencyBudgetMs: boundedNumber(
      inline.latencyBudgetMs,
      DEFAULT_INLINE_COMPLETION_SETTINGS.latencyBudgetMs,
      MIN_LATENCY_BUDGET_MS,
      MAX_LATENCY_BUDGET_MS,
    ),
    maxTokens: boundedNumber(
      inline.maxTokens,
      DEFAULT_INLINE_COMPLETION_SETTINGS.maxTokens,
      MIN_MAX_TOKENS,
      MAX_MAX_TOKENS,
    ),
  };
}

/**
 * Whether ghost text can run: the opt-in toggle is on, a default model is
 * selected, and either an explicit connection or a configured provider is
 * available. The server remains the final authority when the request runs.
 */
export function inlineCompletionAvailability(
  settings: SettingsSnapshot | null | undefined,
): InlineCompletionAvailability {
  const config = readInlineCompletionSettings(settings);
  if (!config.enabled) {
    return { available: false, reason: "disabled" };
  }
  const agents = record(record(settings).agents);
  const defaults = record(agents.defaults);
  if (!text(defaults.model).trim()) {
    return { available: false, reason: "no_model" };
  }
  const connection = text(defaults.connection).trim();
  const providers = Array.isArray(record(settings).providers)
    ? (record(settings).providers as unknown[])
    : [];
  const configured = providers.some(
    (provider) => record(provider).configured === true,
  );
  if (!connection && !configured) {
    return { available: false, reason: "no_provider" };
  }
  return { available: true, reason: null };
}

function abortError(): Error {
  const error = new Error("editor completion aborted");
  error.name = "AbortError";
  return error;
}

/** Runtime-backed completion endpoint: app-server `editor/complete`. */
export function createRuntimeCompletionEndpoint(
  runtime: Pick<ClientRuntime, "request">,
): CompletionEndpoint {
  return {
    async complete(request, options) {
      if (options?.signal?.aborted) throw abortError();
      const result = await runtime.request("editor/complete", {
        path: request.path,
        language: request.language,
        prefix: request.prefix,
        suffix: request.suffix,
        ...(request.workspacePath
          ? { workspacePath: request.workspacePath }
          : {}),
        maxTokens: request.maxTokens,
        timeoutMs: request.timeoutMs,
      });
      if (options?.signal?.aborted) throw abortError();
      return { text: result.text, model: result.model };
    },
  };
}

export interface GhostTextProviderOptions {
  endpoint: CompletionEndpoint;
  debounceMs?: number;
  latencyBudgetMs?: number;
  maxTokens?: number;
  workspacePath?: string;
  now?: () => number;
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export interface GhostTextProviderHandle {
  provider: Monaco.languages.InlineCompletionsProvider;
  controller: GhostTextController;
  dispose(): void;
}

/**
 * Owns debounce, cancellation and latency budget for one provider instance.
 * Stale responses are dropped by request generation, never shown late.
 */
export class GhostTextController {
  private readonly endpoint: CompletionEndpoint;
  private readonly debounceMs: number;
  private readonly latencyBudgetMs: number;
  private readonly maxTokens: number;
  private readonly workspacePath?: string;
  private readonly now: () => number;
  private sequence = 0;
  private activeAbort: AbortController | null = null;
  private disposed = false;

  constructor(options: GhostTextProviderOptions) {
    this.endpoint = options.endpoint;
    this.debounceMs = options.debounceMs ?? 120;
    this.latencyBudgetMs = options.latencyBudgetMs ?? 800;
    this.maxTokens = options.maxTokens ?? 64;
    this.workspacePath = options.workspacePath;
    this.now = options.now ?? (() => Date.now());
  }

  cancel(): void {
    this.sequence += 1;
    this.activeAbort?.abort();
    this.activeAbort = null;
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
  }

  async provideInlineCompletions(
    model: Monaco.editor.ITextModel,
    position: Monaco.Position,
    context: Monaco.languages.InlineCompletionContext,
    token: Monaco.CancellationToken,
  ): Promise<Monaco.languages.InlineCompletions | null> {
    if (
      this.disposed ||
      token.isCancellationRequested ||
      context.includeInlineCompletions === false
    ) {
      return null;
    }
    let value: string;
    let offset: number;
    try {
      value = model.getValue();
      offset = model.getOffsetAt(position);
    } catch {
      return null;
    }
    if (offset <= 0) return null;
    const prefix = value.slice(
      Math.max(0, offset - MAX_PREFIX_CHARS),
      offset,
    );
    if (!prefix) return null;
    const suffix = value.slice(offset, offset + MAX_SUFFIX_CHARS);

    this.cancel();
    const requestId = this.sequence;
    const abort = new AbortController();
    this.activeAbort = abort;
    const cancellation = token.onCancellationRequested(() => {
      abort.abort();
    });

    const startedAt = this.now();
    const deadline = startedAt + this.latencyBudgetMs;
    let timeout: ReturnType<typeof setTimeout> | null = null;
    try {
      const debounce = Math.min(
        this.debounceMs,
        Math.max(0, deadline - this.now()),
      );
      await wait(debounce, abort.signal);
      if (
        abort.signal.aborted ||
        token.isCancellationRequested ||
        requestId !== this.sequence
      ) {
        return null;
      }
      const remaining = deadline - this.now();
      if (remaining <= 0) return null;

      timeout = setTimeout(() => abort.abort(), remaining);
      const pending = Promise.resolve().then(() =>
        this.endpoint.complete(
          {
            path: model.uri?.path ?? "",
            language:
              typeof model.getLanguageId === "function"
                ? model.getLanguageId()
                : "",
            prefix,
            suffix,
            ...(this.workspacePath ? { workspacePath: this.workspacePath } : {}),
            maxTokens: this.maxTokens,
            timeoutMs: Math.max(1, Math.round(remaining)),
          },
          { signal: abort.signal },
        ),
      );
      // Never leave an unhandled rejection when we abort or time out first.
      pending.catch(() => undefined);
      const result = await raceWithAbort(pending, abort.signal);
      if (
        abort.signal.aborted ||
        token.isCancellationRequested ||
        requestId !== this.sequence ||
        this.now() > deadline
      ) {
        return null;
      }
      const insertText = typeof result.text === "string" ? result.text : "";
      if (!insertText.trim()) return null;
      return {
        items: [
          {
            insertText,
            range: {
              startLineNumber: position.lineNumber,
              startColumn: position.column,
              endLineNumber: position.lineNumber,
              endColumn: position.column,
            },
          },
        ],
      };
    } catch {
      return null;
    } finally {
      if (timeout !== null) clearTimeout(timeout);
      cancellation.dispose();
      if (this.activeAbort === abort) this.activeAbort = null;
    }
  }

  disposeInlineCompletions(): void {
    // No resources are retained per completion list.
  }
}

export function createGhostTextProvider(
  options: GhostTextProviderOptions,
): GhostTextProviderHandle {
  const controller = new GhostTextController(options);
  const provider: Monaco.languages.InlineCompletionsProvider = {
    provideInlineCompletions: (model, position, context, token) =>
      controller.provideInlineCompletions(model, position, context, token),
    disposeInlineCompletions: () => controller.disposeInlineCompletions(),
  };
  return {
    provider,
    controller,
    dispose: () => controller.dispose(),
  };
}

export interface InlineCompletionsRegistry {
  registerInlineCompletionsProvider(
    selector: string,
    provider: Monaco.languages.InlineCompletionsProvider,
  ): Monaco.IDisposable;
}

export function registerGhostTextProvider(
  registry: InlineCompletionsRegistry,
  handle: GhostTextProviderHandle,
  selector = "*",
): Monaco.IDisposable {
  return registry.registerInlineCompletionsProvider(selector, handle.provider);
}

export interface InstalledGhostTextProvider {
  handle: GhostTextProviderHandle;
  dispose(): void;
}

/**
 * Install the provider only when ghost text is enabled, available and backed
 * by an endpoint. Toggling off returns null so no provider is registered and
 * no completion request can be issued.
 */
export function installGhostTextProvider(
  registry: InlineCompletionsRegistry,
  config: GhostTextConfig | undefined,
  selector = "*",
): InstalledGhostTextProvider | null {
  if (
    !config ||
    !config.settings.enabled ||
    !config.availability.available ||
    !config.endpoint
  ) {
    return null;
  }
  const handle = createGhostTextProvider({
    endpoint: config.endpoint,
    debounceMs: config.settings.debounceMs,
    latencyBudgetMs: config.settings.latencyBudgetMs,
    maxTokens: config.settings.maxTokens,
    workspacePath: config.workspacePath,
  });
  const registration = registerGhostTextProvider(registry, handle, selector);
  return {
    handle,
    dispose() {
      registration.dispose();
      handle.dispose();
    },
  };
}
