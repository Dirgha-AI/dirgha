/**
 * Shared test fixtures and environment helpers for desktop shell journeys.
 *
 * The fake app-server runtime lives in shellRuntime.ts. These are not test
 * files themselves: they provide shell fixtures, the viewport/media-query
 * stub and a fake control-plane fetch so a journey can render the real <App>
 * shell and drive it through visible controls. Nothing here opens a socket or
 * reads a real repository.
 */

import { vi } from "vitest";

import type {
  DiagnosticsSnapshot,
  Project,
  SettingsSnapshot,
  Thread,
} from "../generated/app-server";
import type { SidecarStatus } from "../rpc/contracts";

export const STAMP = "2026-12-20T00:00:00.000Z";

export const readyStatus: SidecarStatus = {
  phase: "ready",
  message: null,
  launchSource: "test",
  serverInfo: {
    protocolVersion: "1.0",
    serverInfo: { name: "dirgha-app-server", version: "test" },
    clientInfo: { name: "desktop-e2e", version: "test" },
    capabilities: {
      methods: [],
      eventReplay: true,
      liveEvents: true,
      maxMessageBytes: 1024 * 1024,
    },
  },
};

export function shellProject(overrides: Partial<Project> = {}): Project {
  return {
    id: "project-1",
    canonicalPath: "/repo",
    displayName: "Repo",
    trustState: "trusted",
    settings: {},
    createdAt: STAMP,
    updatedAt: STAMP,
    lastOpenedAt: STAMP,
    ...overrides,
  } as Project;
}

export function shellThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "thread-parent",
    projectId: "project-1",
    parentThreadId: null,
    title: "Release notes",
    mode: "code",
    status: "idle",
    model: null,
    connectionId: null,
    reasoningEffort: null,
    contextWindow: null,
    accessPresetOverride: null,
    workspacePath: "/repo",
    worktreePath: null,
    createdAt: STAMP,
    updatedAt: STAMP,
    archivedAt: null,
    ...overrides,
  } as Thread;
}

export const shellSettings: SettingsSnapshot = {
  configPath: "/tmp/dirgha-desktop-e2e.json",
  configRevision: "rev-e2e-1",
  agents: { defaults: { model: "gpt-5" } },
  security: { permissionMode: "full_auto", permissions: {}, sandbox: true },
  permissionModeExplicit: false,
  userAccessPreset: null,
  projectAccessPreset: null,
  resolvedDefaultSecurityProfile: {
    accessPreset: "ask",
    permissionMode: "default",
    commandSandbox: true,
    filesystemScope: "workspace",
    approvalPolicy: "on_request",
    permissionRules: [],
  },
  resolvedDefaultSecuritySource: "built_in",
  ignoredProjectSecurity: [],
  providers: [
    {
      id: "openai",
      name: "openai",
      label: "OpenAI",
      configured: true,
      credentialSource: "environment",
      apiBase: null,
      local: false,
    },
  ],
  models: [
    {
      id: "gpt-5",
      contextWindow: 400000,
      maxOutputTokens: 128000,
      source: "catalog",
    },
  ],
};

export const diagnostics: DiagnosticsSnapshot = {
  appVersion: "2.1.3",
  pythonVersion: "3.12.9",
  pythonExecutable: "/usr/bin/python3",
  platform: "Linux",
  architecture: "x64",
  processId: 4242,
  databasePath: "/tmp/dirgha-e2e.sqlite3",
  databaseSchemaVersion: 5,
  databaseBytes: 4096,
  sessionStorePath: "/tmp/dirgha-e2e-sessions",
  sessionCount: 1,
  projectCount: 1,
  threadCount: 1,
  workflowCount: 0,
  automationCount: 0,
  userConfigPath: "/tmp/dirgha-desktop-e2e.json",
  projectConfigPath: null,
  projectPath: "/repo",
  projectTrust: "trusted",
  configError: null,
  checks: [
    {
      id: "database",
      label: "Desktop database",
      status: "ok",
      detail: "SQLite integrity check passed",
    },
  ],
};

export function installViewport(width: number): void {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => {
      const max = /max-width:\s*(\d+)px/.exec(query);
      return {
        matches: max ? width <= Number(max[1]) : false,
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
      };
    },
  });
}

/** Minimal fetch Response surface the control-plane client reads. */
export function jsonResponse(body: unknown, status = 200): Response {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => body,
  } as unknown as Response;
}

/** A fake control plane for scope and identity journeys. */
export function fakeControlPlaneFetch(options: {
  token?: string;
  workspaces?: Array<{ id: string; name: string; slug: string; role?: string }>;
}) {
  const token = options.token ?? "drg_test_token";
  const workspaces = options.workspaces ?? [
    { id: "wsp_alpha", name: "Alpha", slug: "alpha", role: "admin" },
    { id: "wsp_beta", name: "Beta", slug: "beta", role: "viewer" },
  ];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (headers.authorization !== `Bearer ${token}`) {
      return jsonResponse({ error: { message: "Token rejected" } }, 401);
    }
    if (url.endsWith("/api/v1/auth/me")) {
      return jsonResponse({
        user: { id: "usr_ada", email: "ada@example.com", name: "Ada Lovelace" },
        workspaces,
      });
    }
    const devices = /\/api\/v1\/workspaces\/([^/]+)\/devices$/.exec(url);
    if (devices) {
      const workspaceId = decodeURIComponent(devices[1]);
      return jsonResponse({
        devices: [
          {
            id: `dev-${workspaceId}`,
            workspaceId,
            hostname:
              workspaceId === "wsp_beta" ? "beta-workstation" : "alpha-laptop",
            platform: "linux",
            repo: null,
            branch: null,
            lastSeenAt: STAMP,
          },
        ],
      });
    }
    const tokens = /\/api\/v1\/workspaces\/([^/]+)\/tokens$/.exec(url);
    if (tokens) {
      return jsonResponse({
        tokens: [
          {
            id: "atk_ci",
            name: "CI runner",
            tokenPrefix: "drg_live_abc",
            revokedAt: null,
            lastUsedAt: null,
          },
        ],
      });
    }
    return jsonResponse({ error: { message: `unexpected ${url}` } }, 404);
  });
  return { fetchMock, token };
}

export function installDomStubs(): void {
  if (!("ResizeObserver" in globalThis)) {
    class ResizeObserverStub {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    (globalThis as unknown as { ResizeObserver: typeof ResizeObserverStub }).ResizeObserver =
      ResizeObserverStub;
  }
  if (typeof Element !== "undefined" && !Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => undefined;
  }
}
