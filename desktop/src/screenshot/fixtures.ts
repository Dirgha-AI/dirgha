/**
 * Deterministic fake backend for the desktop screenshot harness.
 *
 * The harness mounts the real <App> against this runtime so screenshots show
 * the actual shell, styles and components. Scene fixtures live in
 * `sceneData.ts`; unhandled RPC methods throw instead of faking success.
 */

import type { MethodParams, MethodResults } from "../generated/app-server";
import type {
  AnyRpcNotification,
  ClientRuntime,
  DesktopUpdateProgress,
  RpcMethod,
  SidecarStatus,
} from "../rpc/contracts";
import {
  NOW,
  artifact,
  artifactHtml,
  diagnostics,
  project,
  readyStatus,
  sceneData,
  settings,
  thread,
  type ScreenshotScene,
} from "./sceneData";

export {
  SCREENSHOT_SCENES,
  isScreenshotScene,
  type ScreenshotScene,
} from "./sceneData";

export function createScreenshotRuntime(scene: ScreenshotScene): ClientRuntime {
  const data = sceneData(scene);
  const noop = () => undefined;

  return {
    host: { kind: "desktop", nativeOpen: true, updates: true },
    async request<M extends RpcMethod>(
      method: M,
      params: MethodParams[M],
    ): Promise<MethodResults[M]> {
      const respond = (value: unknown) => value as MethodResults[M];
      switch (method) {
        case "project/list":
          return respond({ projects: data.projects });
        case "settings/read":
          return respond({ settings: data.settings });
        case "thread/list":
          return respond({ threads: data.threads });
        case "thread/resume":
          return respond({ thread });
        case "thread/goal/get":
          return respond({ goal: null, outcome: null, reviews: [] });
        case "event/replay": {
          const request = params as MethodParams["event/replay"];
          const after = request.after ?? 0;
          const history = data.events.filter(
            (event) => event.threadId === request.threadId,
          );
          const events = history.filter((event) => event.sequence > after);
          return respond({
            events,
            nextAfter: null,
            hasMore: false,
            headSequence: history.at(-1)?.sequence ?? 0,
          });
        }
        case "artifact/read": {
          const request = params as MethodParams["artifact/read"];
          return respond({
            artifact,
            content: request.artifactId === artifact.id ? artifactHtml : null,
            truncated: false,
            directory: false,
            nextOffset: null,
            receipt: {
              sha256: "0".repeat(64),
              artifactId: artifact.id,
              threadId: artifact.threadId,
              version: 1,
              name: artifact.name,
              mediaType: artifact.mediaType,
              byteSize: artifactHtml.length,
              storagePath: artifact.storagePath,
              recordedAt: NOW,
            },
          });
        }
        case "file/list":
          return respond({
            entries: [
              {
                path: "README.md",
                name: "README.md",
                kind: "file",
                size: 1024,
                modifiedAt: NOW,
                hidden: false,
              },
            ],
            truncated: false,
          });
        case "git/status":
          return respond({
            status: {
              repositoryRoot: project.canonicalPath,
              branch: "main",
              upstream: null,
              ahead: 0,
              behind: 0,
              detached: false,
              entries: [],
            },
          });
        case "git/diff":
          return respond({ files: [] });
        case "test/discover":
          return respond({ commands: [] });
        case "diagnostics/read":
          return respond({ diagnostics });
        case "browser/proof/list":
          return respond({ proofs: [] });
        case "provider/list":
          return respond({
            connections: data.settings.providers.map((provider) => ({
              id: provider.id ?? provider.name,
              label: provider.label,
              providerName: provider.name,
              adapter: "openai_compat",
              apiBase: provider.apiBase,
              apiKeyEnv: null,
              modelCatalog: "auto",
              manualModels: [],
              manualModelEntries: [],
              configured: provider.configured,
              credentialSource:
                provider.credentialSource === "config"
                  ? "credential_store"
                  : provider.credentialSource,
              local: provider.local,
              enabled: true,
              explicit: false,
            })),
            templates: [],
            configPath: data.settings.configPath,
            credentialPath: "/home/dirgha/.dirgha/credentials.json",
          });
        case "savvy/status":
          return respond({
            enabled: false,
            installed: false,
            command: null,
            source: null,
            configPath: settings.configPath,
            hint: null,
            warning: null,
          });
        case "marketplace/status":
          return respond({
            configured: false,
            baseUrl: null,
            reachable: false,
            simulation: false,
            checkedAt: "2026-12-26T00:00:00Z",
            serviceVersion: null,
            message: "The marketplace service is not configured in this screenshot fixture.",
          });
        case "terminal/list":
          return respond({ terminals: [] });
        default:
          throw new Error(
            `screenshot runtime: unhandled RPC method ${String(method)}`,
          );
      }
    },
    async status() {
      return readyStatus;
    },
    async restart() {
      return readyStatus;
    },
    async pickDirectory() {
      return null;
    },
    async pickFile() {
      return null;
    },
    async pickContextFiles() {
      return [];
    },
    async exportDiagnostics() {
      return "/tmp/dirgha-diagnostics.json";
    },
    async openPath() {
      return undefined;
    },
    async checkForUpdate() {
      return data.update;
    },
    async installUpdate(listener: (progress: DesktopUpdateProgress) => void) {
      listener({ phase: "finished", downloadedBytes: 100, totalBytes: 100 });
    },
    async onNotification(listener: (notification: AnyRpcNotification) => void) {
      void listener;
      return noop;
    },
    async onStatus(listener: (status: SidecarStatus) => void) {
      void listener;
      return noop;
    },
    async onLog(listener: (message: string) => void) {
      void listener;
      return noop;
    },
  };
}
