/**
 * One in-memory app-server runtime for desktop shell integration journeys.
 * Unexpected methods reject loudly instead of quietly returning empty data.
 */

import type {
  Automation,
  AutomationRun,
  Event,
  GitStatus,
  MethodParams,
  MethodResults,
  Project,
  SettingsSnapshot,
  Thread,
} from "../generated/app-server";
import type {
  AnyRpcNotification,
  ClientRuntime,
  RpcMethod,
  SidecarStatus,
} from "../rpc/contracts";
import {
  STAMP,
  diagnostics,
  readyStatus,
  shellProject,
  shellSettings,
  shellThread,
} from "./shellHarness";

export interface FakeShellRuntimeOptions {
  projects?: Project[];
  threads?: Thread[];
  files?: Record<string, string>;
  gitStatuses?: Record<string, Partial<GitStatus>>;
  automations?: Automation[];
  runs?: AutomationRun[];
  events?: Event[];
}

/**
 * One in-memory app-server runtime covering the calls the shell and the
 * exercised destinations make. Unexpected methods reject loudly instead of
 * quietly returning empty data.
 */
export class FakeShellRuntime implements ClientRuntime {
  readonly requests: Array<{ method: RpcMethod; params: unknown }> = [];
  readonly calls: string[] = [];
  readonly files = new Map<string, string>();
  readonly gitStatuses = new Map<string, Partial<GitStatus>>();
  projects: Project[];
  threads: Thread[];
  automations: Automation[];
  runs: AutomationRun[];
  events: Event[];
  settingsState: SettingsSnapshot = {
    ...shellSettings,
    agents: { ...shellSettings.agents },
    security: { ...shellSettings.security },
    providers: shellSettings.providers.map((provider) => ({ ...provider })),
    models: shellSettings.models.map((model) => ({ ...model })),
  };
  readonly host = { kind: "desktop" as const, nativeOpen: true, updates: true };
  readonly notificationListeners = new Set<(note: AnyRpcNotification) => void>();
  readonly statusListeners = new Set<(status: SidecarStatus) => void>();

  constructor(options: FakeShellRuntimeOptions = {}) {
    this.projects = (options.projects ?? [shellProject()]).map((p) => ({ ...p }));
    this.threads = (options.threads ?? [shellThread()]).map((t) => ({ ...t }));
    this.automations = (options.automations ?? []).map((a) => ({ ...a }));
    this.runs = (options.runs ?? []).map((r) => ({ ...r }));
    this.events = (options.events ?? []).map((event) => ({ ...event }));
    for (const [path, content] of Object.entries(options.files ?? {})) {
      this.files.set(path, content);
    }
    for (const [threadId, status] of Object.entries(options.gitStatuses ?? {})) {
      this.gitStatuses.set(threadId, status);
    }
  }

  requestCount(method: RpcMethod): number {
    return this.requests.filter((entry) => entry.method === method).length;
  }

  async request<M extends RpcMethod>(
    method: M,
    params: MethodParams[M],
  ): Promise<MethodResults[M]> {
    this.calls.push(method);
    this.requests.push({ method, params });
    switch (method) {
      case "project/list":
        return { projects: this.projects } as MethodResults[M];
      case "project/update": {
        const request = params as MethodParams["project/update"];
        this.projects = this.projects.map((project) =>
          project.id === request.projectId
            ? {
                ...project,
                ...(request.displayName ? { displayName: request.displayName } : {}),
                ...(request.trustState ? { trustState: request.trustState } : {}),
              }
            : project,
        );
        return {
          project: this.projects.find((p) => p.id === request.projectId),
        } as MethodResults[M];
      }
      case "settings/read":
        return { settings: this.settingsState } as MethodResults[M];
      case "provider/list":
        return {
          connections: this.settingsState.providers.map((provider) => ({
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
          configPath: this.settingsState.configPath,
          credentialPath: "/tmp/dirgha-desktop-e2e-credentials.json",
        } as unknown as MethodResults[M];
      case "settings/update":
        return { settings: this.settingsState } as MethodResults[M];
      case "diagnostics/read":
        return { diagnostics } as MethodResults[M];
      case "savvy/status":
        return {
          enabled: false,
          installed: false,
          command: null,
          source: null,
          configPath: "/tmp/dirgha-cli-config.json",
          hint: null,
          warning: null,
        } as MethodResults[M];
      case "marketplace/status":
        return {
          configured: false,
          baseUrl: null,
          reachable: false,
          simulation: false,
          checkedAt: "2026-12-26T00:00:00Z",
          serviceVersion: null,
          message: "The marketplace service is not configured in this test runtime.",
        } as MethodResults[M];
      case "savvy/set-enabled": {
        const request = params as MethodParams["savvy/set-enabled"];
        return {
          enabled: request.enabled,
          installed: false,
          command: null,
          source: null,
          configPath: "/tmp/dirgha-cli-config.json",
          hint: null,
          warning: null,
        } as MethodResults[M];
      }
      case "thread/list":
        return { threads: this.threads } as MethodResults[M];
      case "thread/resume": {
        const { sessionId } = params as MethodParams["thread/resume"];
        const thread = this.threads.find((candidate) => candidate.id === sessionId);
        if (!thread) throw new Error(`Missing test thread: ${sessionId}`);
        return { thread: { ...thread } } as MethodResults[M];
      }
      case "thread/start": {
        const request = params as MethodParams["thread/start"];
        const created = shellThread({
          id: `thread-created-${this.threads.length + 1}`,
          projectId: request.projectId,
          title: request.title,
          mode: request.mode ?? "code",
          workspacePath:
            this.projects.find((p) => p.id === request.projectId)?.canonicalPath ??
            "/repo",
        });
        this.threads.push(created);
        return { thread: created } as MethodResults[M];
      }
      case "thread/goal/get":
        return { goal: null, outcome: null, reviews: [] } as MethodResults[M];
      case "event/replay": {
        const request = params as MethodParams["event/replay"];
        const history = this.events
          .filter((event) => event.threadId === request.threadId)
          .sort((left, right) => left.sequence - right.sequence);
        const headSequence = Math.min(
          request.through ?? Infinity,
          history.at(-1)?.sequence ?? 0,
        );
        const remaining = history.filter(
          (event) =>
            event.sequence > (request.after ?? 0) &&
            event.sequence <= headSequence,
        );
        const limit = request.limit ?? 500;
        const events = remaining.slice(0, limit);
        return {
          events,
          nextAfter: remaining.length > limit ? events.at(-1)!.sequence : null,
          hasMore: remaining.length > limit,
          headSequence,
        } as MethodResults[M];
      }
      case "git/status": {
        const { threadId } = params as MethodParams["git/status"];
        const thread = this.threads.find((candidate) => candidate.id === threadId);
        const base = thread?.worktreePath ?? thread?.workspacePath ?? "/repo";
        const status: GitStatus = {
          repositoryRoot: base,
          branch: null,
          upstream: null,
          ahead: 0,
          behind: 0,
          detached: false,
          entries: [],
          ...this.gitStatuses.get(threadId),
        };
        return { status } as MethodResults[M];
      }
      case "file/read": {
        const request = params as MethodParams["file/read"];
        const content = this.files.get(request.path);
        if (content === undefined) {
          throw Object.assign(new Error(`File not found: ${request.path}`), {
            code: "FILE_NOT_FOUND",
          });
        }
        return {
          file: {
            path: request.path,
            content,
            byteSize: content.length,
            sha256: null,
            lineCount: content.split("\n").length,
            truncated: false,
          },
        } as MethodResults[M];
      }
      case "automation/list": {
        const latestByAutomation = new Map<string, AutomationRun>();
        for (const run of this.runs) {
          if (!latestByAutomation.has(run.automationId)) {
            latestByAutomation.set(run.automationId, run);
          }
        }
        const latestRuns = [...latestByAutomation.values()];
        return {
          automations: this.automations,
          latestRuns,
          schedulerActive: true,
          executionMode: "requires_live_runtime",
          hasMore: false,
          nextOffset: null,
        } as MethodResults[M];
      }
      case "automation/create": {
        const request = params as MethodParams["automation/create"];
        const threadId = `thread-automation-${this.automations.length + 1}`;
        const thread = shellThread({
          id: threadId,
          title: request.name,
          mode: "goal",
          workspacePath:
            this.projects.find((p) => p.id === request.projectId)?.canonicalPath ??
            "/repo",
        });
        const automation: Automation = {
          id: `auto-${this.automations.length + 1}`,
          projectId: request.projectId,
          threadId,
          name: request.name,
          currentRevisionId: "arev-1",
          prompt: request.prompt,
          status: request.enabled === false ? "paused" : "enabled",
          scheduleKind: request.scheduleKind,
          intervalSeconds: request.intervalSeconds ?? null,
          nextRunAt: null,
          lastRunAt: null,
          createdAt: STAMP,
          updatedAt: STAMP,
        };
        this.threads.push(thread);
        this.automations.push(automation);
        return { automation, thread } as MethodResults[M];
      }
      case "automation/update": {
        const request = params as MethodParams["automation/update"];
        const current = this.automations.find((a) => a.id === request.automationId);
        if (!current) throw new Error("automation not found");
        const automation: Automation = {
          ...current,
          ...(request.name !== undefined ? { name: request.name } : {}),
          ...(request.prompt !== undefined ? { prompt: request.prompt } : {}),
          ...(request.status !== undefined ? { status: request.status } : {}),
          ...(request.scheduleKind !== undefined
            ? { scheduleKind: request.scheduleKind }
            : {}),
          ...(request.intervalSeconds !== undefined
            ? { intervalSeconds: request.intervalSeconds }
            : {}),
        };
        this.automations = this.automations.map((a) =>
          a.id === automation.id ? automation : a,
        );
        return { automation } as MethodResults[M];
      }
      case "automation/remove": {
        const { automationId } = params as MethodParams["automation/remove"];
        this.automations = this.automations.filter((a) => a.id !== automationId);
        return { removed: true } as MethodResults[M];
      }
      case "automation/run": {
        const request = params as MethodParams["automation/run"];
        const automation = this.automations.find(
          (a) => a.id === request.automationId,
        );
        if (!automation) throw new Error("automation not found");
        const run: AutomationRun = {
          id: `arun-${this.runs.length + 1}`,
          automationId: automation.id,
          revisionId: automation.currentRevisionId,
          occurrenceId: `aocc-${this.runs.length + 1}`,
          threadId: automation.threadId,
          goalId: null,
          turnId: null,
          trigger: "manual",
          status: "queued",
          scheduledFor: STAMP,
          detail: "Queued from the desktop Automations page.",
          createdAt: STAMP,
          updatedAt: STAMP,
          startedAt: null,
          completedAt: null,
        };
        this.runs = [run, ...this.runs];
        this.automations = this.automations.map((a) =>
          a.id === automation.id ? { ...a, lastRunAt: STAMP } : a,
        );
        return { run, turn: null } as MethodResults[M];
      }
      case "automation/runs": {
        const request = params as MethodParams["automation/runs"];
        const runs = this.runs.filter(
          (run) => run.automationId === request.automationId,
        );
        return {
          runs,
          hasMore: false,
          nextOffset: null,
        } as MethodResults[M];
      }
      default:
        throw new Error(`Unexpected request: ${method}`);
    }
  }

  async status(): Promise<SidecarStatus> {
    return readyStatus;
  }

  async restart(): Promise<SidecarStatus> {
    return readyStatus;
  }

  async pickDirectory(): Promise<string | null> {
    return null;
  }

  async pickFile(): Promise<string | null> {
    return null;
  }

  async pickContextFiles(): Promise<string[]> {
    return [];
  }

  async openPath(): Promise<void> {
    return undefined;
  }

  async checkForUpdate(): Promise<null> {
    return null;
  }

  async installUpdate(): Promise<void> {
    return undefined;
  }

  async exportDiagnostics(): Promise<string | null> {
    return null;
  }

  async onNotification(
    listener: (notification: AnyRpcNotification) => void,
  ): Promise<() => void> {
    this.notificationListeners.add(listener);
    return () => this.notificationListeners.delete(listener);
  }

  async onStatus(listener: (status: SidecarStatus) => void): Promise<() => void> {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  async onLog(): Promise<() => void> {
    return () => undefined;
  }
}

/** Set the jsdom viewport and media-query answer for one journey. */
