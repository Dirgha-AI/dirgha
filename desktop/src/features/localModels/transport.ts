/**
 * Native seam for local-model setup.
 *
 * The component takes a `LocalModelTransport`; the default resolves the Tauri
 * commands (`local_hardware`, `local_runtime_probe`, `local_model_pull`,
 * `local_model_pull_cancel`, `local_open_install_page`) and the
 * `local-model://pull-progress` event. Tests inject a fake transport, and a
 * plain web build (no Tauri host) gets an honest "runs in the desktop app"
 * refusal instead of a hung request.
 */

import {
  PULL_PROGRESS_EVENT,
  type HardwareInfo,
  type LocalRuntimeProbe,
  type PullOutcome,
  type PullProgress,
} from "./types";

export type LocalModelInvoke = (
  command: string,
  args?: Record<string, unknown>,
) => Promise<unknown>;

export type LocalModelListen = (
  event: string,
  handler: (payload: unknown) => void,
) => Promise<() => void>;

export interface LocalModelTransport {
  hardware(): Promise<HardwareInfo>;
  probe(): Promise<LocalRuntimeProbe>;
  pull(
    model: string,
    onProgress: (progress: PullProgress) => void,
  ): Promise<PullOutcome>;
  cancelPull(model: string): Promise<boolean>;
  openInstallPage(runtime: "ollama" | "llamacpp"): Promise<void>;
}

export function hasTauriHost(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export const UNAVAILABLE_MESSAGE =
  "Local model setup runs in the Dirgha desktop app.";

export function createUnavailableTransport(): LocalModelTransport {
  const refuse = () => Promise.reject(new Error(UNAVAILABLE_MESSAGE));
  return {
    hardware: refuse,
    probe: refuse,
    pull: refuse,
    cancelPull: refuse,
    openInstallPage: refuse,
  };
}

function asPullProgress(payload: unknown): PullProgress | null {
  if (typeof payload !== "object" || payload === null) return null;
  const record = payload as Record<string, unknown>;
  if (typeof record.model !== "string") return null;
  return {
    model: record.model,
    status: typeof record.status === "string" ? record.status : "",
    completed: typeof record.completed === "number" ? record.completed : null,
    total: typeof record.total === "number" ? record.total : null,
    percent: typeof record.percent === "number" ? record.percent : null,
    done: record.done === true,
    error: typeof record.error === "string" ? record.error : null,
  };
}

export function createTauriTransport(
  invoke: LocalModelInvoke,
  listen: LocalModelListen,
): LocalModelTransport {
  return {
    async hardware() {
      return (await invoke("local_hardware")) as HardwareInfo;
    },
    async probe() {
      return (await invoke("local_runtime_probe")) as LocalRuntimeProbe;
    },
    async pull(model, onProgress) {
      const unlisten = await listen(PULL_PROGRESS_EVENT, (payload) => {
        const progress = asPullProgress(payload);
        if (progress && progress.model === model) onProgress(progress);
      });
      try {
        return (await invoke("local_model_pull", { model })) as PullOutcome;
      } finally {
        unlisten();
      }
    },
    async cancelPull(model) {
      return Boolean(await invoke("local_model_pull_cancel", { model }));
    },
    async openInstallPage(runtime) {
      await invoke("local_open_install_page", { runtime });
    },
  };
}

export async function resolveLocalModelTransport(): Promise<LocalModelTransport> {
  if (!hasTauriHost()) return createUnavailableTransport();
  const [core, event] = await Promise.all([
    import("@tauri-apps/api/core"),
    import("@tauri-apps/api/event"),
  ]);
  return createTauriTransport(
    (command, args) => core.invoke(command, args),
    (name, handler) =>
      event.listen(name, (message) => handler(message.payload)),
  );
}
