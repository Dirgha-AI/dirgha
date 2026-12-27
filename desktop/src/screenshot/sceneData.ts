/**
 * Deterministic scene data for the desktop screenshot harness.
 *
 * Every timestamp, message, plan, artifact and update is fixed so repeated
 * captures produce the same screens. No network, filesystem or sidecar.
 */

import type {
  Artifact,
  Event,
  Item,
  Project,
  SettingsSnapshot,
  Thread,
  Turn,
} from "../generated/app-server";
import type { DesktopUpdateInfo, SidecarStatus } from "../rpc/contracts";

export const NOW = "2026-12-20T04:00:00Z";

export const SCREENSHOT_SCENES = [
  "onboarding",
  "chat-thread",
  "plan-review",
  "artifacts",
  "notifications",
  "settings-updates",
  "settings-search",
  "enterprise-control-plane",
  "enterprise-evidence",
] as const;
export type ScreenshotScene = (typeof SCREENSHOT_SCENES)[number];

export function isScreenshotScene(
  value: string | null,
): value is ScreenshotScene {
  return SCREENSHOT_SCENES.includes(value as ScreenshotScene);
}

export const project: Project = {
  id: "project-dirgha",
  canonicalPath: "/workspace/dirgha",
  displayName: "dirgha",
  trustState: "trusted",
  settings: {},
  createdAt: NOW,
  updatedAt: NOW,
  lastOpenedAt: NOW,
};

export const thread: Thread = {
  id: "thread-screenshots",
  projectId: project.id,
  parentThreadId: null,
  title: "Add desktop screenshot evidence",
  mode: "code",
  status: "idle",
  model: "gpt-5",
  connectionId: "openai",
  reasoningEffort: "medium",
  contextWindow: 400000,
  accessPresetOverride: null,
  workspacePath: project.canonicalPath,
  worktreePath: null,
  createdAt: NOW,
  updatedAt: NOW,
  archivedAt: null,
};

export const settings: SettingsSnapshot = {
  configPath: "/home/dirgha/.dirgha/config.json",
  configRevision: "rev-screenshot-1",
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

export const freshSettings: SettingsSnapshot = {
  ...settings,
  agents: {},
  providers: [
    {
      id: "openai",
      name: "openai",
      label: "OpenAI",
      configured: false,
      credentialSource: "missing",
      apiBase: null,
      local: false,
    },
    // The real fresh-install catalog also carries the built-in Ollama
    // template: configured=true, no credential required, not yet saved by
    // the user (explicit=false). It must not count as a usable provider.
    {
      id: "ollama",
      name: "ollama",
      label: "Ollama",
      configured: true,
      credentialSource: "not_required",
      apiBase: "http://localhost:11434/v1",
      local: true,
    },
  ],
  models: [],
};

export const diagnostics = {
  appVersion: "2.2.3",
  pythonVersion: "3.12.9",
  pythonExecutable: "/usr/bin/python3",
  platform: "Linux",
  architecture: "x86_64",
  processId: 4242,
  databasePath: "/home/dirgha/.dirgha/state.sqlite3",
  databaseSchemaVersion: 5,
  databaseBytes: 4096,
  sessionStorePath: "/home/dirgha/.dirgha/sessions",
  sessionCount: 2,
  projectCount: 1,
  threadCount: 2,
  workflowCount: 0,
  automationCount: 0,
  userConfigPath: "/home/dirgha/.dirgha/config.json",
  projectConfigPath: null,
  projectPath: project.canonicalPath,
  projectTrust: "trusted" as const,
  configError: null,
  checks: [
    {
      id: "database",
      label: "Desktop database",
      status: "ok" as const,
      detail: "SQLite integrity check passed",
    },
  ],
};

export const availableUpdate: DesktopUpdateInfo = {
  currentVersion: "2.2.3",
  version: "2.2.4",
  date: NOW,
  body: "Desktop polish, onboarding checklist mounting, and screenshot evidence.",
};

function makeEvent(
  sequence: number,
  type: string,
  fields: {
    turnId?: string | null;
    itemId?: string | null;
    payload: Record<string, unknown>;
  },
): Event {
  return {
    eventId: `event-${sequence}`,
    sequence,
    type,
    threadId: thread.id,
    turnId: fields.turnId ?? null,
    itemId: fields.itemId ?? null,
    timestamp: NOW,
    payload: fields.payload,
  } as unknown as Event;
}

function makeItem(
  id: string,
  turnId: string,
  ordinal: number,
  kind: Item["kind"],
  summary: string,
  payload: Record<string, unknown>,
  status: Item["status"] = "completed",
): Item {
  return {
    id,
    threadId: thread.id,
    turnId,
    ordinal,
    kind,
    status,
    summary,
    payload,
    createdAt: NOW,
    updatedAt: NOW,
  } as unknown as Item;
}

const chatTurn: Turn = {
  id: "turn-chat",
  threadId: thread.id,
  ordinal: 1,
  prompt: "Add the screenshot matrix and make sure it runs in CI.",
  status: "completed",
  stopReason: "completed",
  errorCode: null,
  errorMessage: null,
  startedAt: NOW,
  completedAt: NOW,
  executionProfile: {
    connectionId: "openai",
    providerName: "openai",
    adapter: "openai_compat",
    modelId: "gpt-5",
    contextWindow: 400000,
    maxOutputTokens: 128000,
    maxTokens: 128000,
    temperature: 0,
    reasoningEffort: "medium",
    configRevision: "rev-screenshot-1",
  },
} as unknown as Turn;

const chatItems: Item[] = [
  makeItem(
    "item-chat-answer",
    chatTurn.id,
    1,
    "assistant_message",
    "Implemented the screenshot matrix.",
    {
      text: "Implemented the screenshot matrix with a deterministic fixture runtime. The shell renders at 320, 768 and 1440, and the script skips cleanly when Chromium is unavailable.",
    },
  ),
  makeItem(
    "item-chat-command",
    chatTurn.id,
    2,
    "command_execution",
    "node scripts/desktop-screenshots.mjs",
    { resultPreview: "Captured 24 screenshots at 320/768/1440" },
  ),
  makeItem(
    "item-chat-test",
    chatTurn.id,
    3,
    "test_result",
    "vitest run desktop screenshot matrix",
    { resultPreview: "24 passed" },
  ),
];

const chatEvents: Event[] = [
  makeEvent(1, "turn.started", {
    turnId: chatTurn.id,
    payload: { turn: chatTurn },
  }),
  ...chatItems.map((item, index) =>
    makeEvent(index + 2, "item.created", {
      turnId: chatTurn.id,
      itemId: item.id,
      payload: { item },
    }),
  ),
];

const planTurn: Turn = {
  ...chatTurn,
  id: "turn-plan",
  ordinal: 2,
  prompt: "Plan the onboarding checklist mount before editing files.",
};

const planEvents: Event[] = [
  ...chatEvents,
  makeEvent(5, "turn.started", {
    turnId: planTurn.id,
    payload: { turn: planTurn },
  }),
  makeEvent(6, "item.created", {
    turnId: planTurn.id,
    itemId: "item-plan-answer",
    payload: {
      item: makeItem(
        "item-plan-answer",
        planTurn.id,
        1,
        "assistant_message",
        "Plan ready for review.",
        {
          text: "Here is the plan I propose before touching the shell layout.",
        },
      ),
    },
  }),
  makeEvent(7, "turn.plan.updated", {
    turnId: planTurn.id,
    payload: {
      plan: {
        explanation:
          "Mount the checklist as a non-blocking dock, persist progress, then prove the shell at three widths.",
        steps: [
          {
            step: "Mount the onboarding checklist in the App shell",
            status: "completed",
          },
          {
            step: "Persist skip and progress across restarts",
            status: "in_progress",
          },
          {
            step: "Capture 320/768/1440 screenshots",
            status: "pending",
          },
        ],
      },
    },
  }),
];

const artifactTurn: Turn = {
  ...chatTurn,
  id: "turn-artifact",
  ordinal: 3,
  prompt: "Generate the verification report artifact.",
};

export const artifact: Artifact = {
  id: "artifact-report",
  threadId: thread.id,
  turnId: artifactTurn.id,
  workflowRunId: null,
  kind: "html",
  name: "verification-report.html",
  mediaType: "text/html",
  storagePath: "/workspace/dirgha/.dirgha/artifacts/verification-report.html",
  byteSize: 2048,
  metadata: {},
  createdAt: NOW,
};

export const artifactHtml = `<!doctype html>
<html><body style="font-family:system-ui;padding:18px;background:#faf7f2;color:#231f1a">
<h1 style="margin:0 0 8px;font-size:20px">Verification report</h1>
<p style="margin:0 0 12px;color:#5b5148">24 screenshots captured at 320, 768 and 1440 widths.</p>
<ul style="margin:0;padding-left:18px;color:#3c342d">
<li>Onboarding checklist mounted</li>
<li>Persisted progress and skip</li>
<li>Headless Chromium matrix</li>
</ul>
</body></html>`;

const artifactEvents: Event[] = [
  ...chatEvents,
  makeEvent(5, "turn.started", {
    turnId: artifactTurn.id,
    payload: { turn: artifactTurn },
  }),
  makeEvent(6, "artifact.created", {
    turnId: artifactTurn.id,
    payload: { artifact },
  }),
  makeEvent(7, "item.created", {
    turnId: artifactTurn.id,
    itemId: "item-artifact",
    payload: {
      item: makeItem(
        "item-artifact",
        artifactTurn.id,
        1,
        "artifact",
        "Generated verification-report.html",
        { artifactId: artifact.id },
      ),
    },
  }),
];

export const readyStatus: SidecarStatus = {
  phase: "ready",
  message: null,
  launchSource: "screenshot-harness",
  serverInfo: {
    protocolVersion: "1.0",
    serverInfo: { name: "dirgha-app-server", version: "screenshot" },
    clientInfo: { name: "desktop-screenshot", version: "screenshot" },
    capabilities: {
      methods: [],
      eventReplay: true,
      liveEvents: true,
      maxMessageBytes: 1024 * 1024,
    },
  },
};

export interface SceneData {
  projects: Project[];
  threads: Thread[];
  events: Event[];
  settings: SettingsSnapshot;
  update: DesktopUpdateInfo | null;
}

export function sceneData(scene: ScreenshotScene): SceneData {
  if (scene === "onboarding") {
    return {
      projects: [],
      threads: [],
      events: [],
      settings: freshSettings,
      update: null,
    };
  }
  if (scene === "plan-review") {
    return {
      projects: [project],
      threads: [thread],
      events: planEvents,
      settings,
      update: null,
    };
  }
  if (scene === "artifacts") {
    return {
      projects: [project],
      threads: [thread],
      events: artifactEvents,
      settings,
      update: null,
    };
  }
  return {
    projects: [project],
    threads: [thread],
    events: chatEvents,
    settings,
    update: scene === "settings-updates" ? availableUpdate : null,
  };
}
