import { createHash } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

// Explicit `.ts` extension: this file is also executed directly by
// `node --experimental-strip-types` (the stub app server the native smoke
// launches), and Node's ESM resolver does not add extensions to relative
// specifiers.
import { requiredHarnessEnv } from "./harnessEnv.ts";

export const NATIVE_PROMPT =
  "Create native-smoke.txt, then finish with the receipt artifact.";
export const NATIVE_ARTIFACT_NAME = "native-receipt.json";
export const NATIVE_RECEIPT_SCHEMA = "dirgha.native-e2e-receipt/1";

const ELEMENT_KEY = "element-6066-11e4-a52e-4f735466cecf";

type JsonRecord = Record<string, any>;

export interface WebDriverClientOptions {
  baseUrl: string;
  application: string;
  args?: string[];
}

/** Minimal W3C WebDriver client for the native driver (WebKitWebDriver / msedgedriver) behind tauri-driver. */
export class WebDriverClient {
  private sessionId: string | null = null;
  private readonly options: WebDriverClientOptions;

  constructor(options: WebDriverClientOptions) {
    this.options = options;
  }

  get id(): string | null {
    return this.sessionId;
  }

  async createSession(): Promise<JsonRecord> {
    const value = await this.request("POST", "/session", {
      capabilities: {
        alwaysMatch: {
          browserName: "wry",
          "tauri:options": {
            application: this.options.application,
            args: this.options.args ?? [],
          },
        },
      },
    });
    if (typeof value?.sessionId !== "string") {
      throw new Error("tauri-driver did not return a WebDriver session id");
    }
    this.sessionId = value.sessionId;
    return value;
  }

  async execute<T = unknown>(script: string, args: unknown[] = []): Promise<T> {
    return (await this.command("POST", "/execute/sync", {
      script,
      args,
    })) as T;
  }

  async invoke<T = unknown>(command: string, params: unknown = {}, timeoutMs = 20_000): Promise<T> {
    const key = `__dirghaWebDriverInvoke_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    await this.execute(
      `window[${JSON.stringify(key)}] = null; ` +
        `window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(params)})` +
        `.then((value) => { window[${JSON.stringify(key)}] = value; }, ` +
        `(error) => { window[${JSON.stringify(key)}] = { error: String(error) }; }); ` +
        "return true;",
    );
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await this.execute<unknown>(
        `return window[${JSON.stringify(key)}] ?? null;`,
      );
      if (value !== null) return value as T;
      await delay(50);
    }
    throw new Error(`Tauri command did not complete: ${command}`);
  }

  async title(): Promise<string> {
    const value = await this.command("GET", "/title");
    if (typeof value !== "string") {
      throw new Error("native WebDriver returned no window title");
    }
    return value;
  }

  async waitForReady(timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let lastError: unknown;
    let lastState = "";
    while (Date.now() < deadline) {
      try {
        // msedgedriver on Windows attaches to the WebView2 before the app URL
        // finishes loading, so the first document can still be about:blank.
        // Wait for the app document itself (loaded and carrying Tauri IPC).
        const state = await this.execute<{
          readyState: string;
          tauri: boolean;
          href: string;
        }>(
          `return {
            readyState: document.readyState,
            tauri: typeof window !== "undefined" && "__TAURI_INTERNALS__" in window,
            href: typeof location !== "undefined" ? location.href : "",
          };`,
        );
        lastState = JSON.stringify(state);
        if (state && state.readyState === "complete" && state.tauri) return;
        lastError = undefined;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (
          !/no such (frame|window)|target window|no tab with id|execution context|not attached/i.test(
            message,
          )
        ) {
          throw error;
        }
        lastError = error;
      }
      await delay(100);
    }
    throw new Error(
      `Native WebView did not expose a loaded Tauri document${
        lastState ? ` (last state: ${lastState})` : ""
      }${lastError ? ` (${String(lastError)})` : ""}`,
    );
  }

  async findElement(using: string, value: string): Promise<string | null> {
    const result = await this.command("POST", "/elements", { using, value });
    const element = result?.[0];
    return typeof element?.[ELEMENT_KEY] === "string"
      ? element[ELEMENT_KEY]
      : null;
  }

  async waitForElement(
    using: string,
    value: string,
    timeoutMs = 20_000,
  ): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    let lastError: unknown;
    while (Date.now() < deadline) {
      try {
        const element = await this.findElement(using, value);
        if (element) return element;
      } catch (error) {
        lastError = error;
      }
      await delay(100);
    }
    throw new Error(
      `Native element not found: ${using} ${value}${lastError ? ` (${String(lastError)})` : ""}`,
    );
  }

  /**
   * Wait for an element that may legitimately be absent (a first-launch
   * dialog a repeat launch never shows): returns null instead of throwing.
   */
  async waitForElementOrNull(
    using: string,
    value: string,
    timeoutMs = 5_000,
  ): Promise<string | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const element = await this.findElement(using, value);
        if (element) return element;
      } catch {
        // The window is still settling; keep polling until the deadline.
      }
      await delay(100);
    }
    return null;
  }

  async waitForText(text: string, timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const body = await this.execute<string>(
        "return document.body ? document.body.innerText : '';",
      );
      if (body.includes(text)) return;
      await delay(100);
    }
    throw new Error(`Native window did not show text: ${text}`);
  }

  async waitEnabled(elementId: string, timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.command("GET", `/element/${elementId}/enabled`)) return;
      await delay(100);
    }
    throw new Error(`Native element stayed disabled: ${elementId}`);
  }

  async click(elementId: string): Promise<void> {
    await this.command("POST", `/element/${elementId}/click`, {});
  }

  async clearAndType(elementId: string, text: string): Promise<void> {
    await this.command("POST", `/element/${elementId}/clear`, {});
    await this.command("POST", `/element/${elementId}/value`, { text });
  }

  async clickButton(text: string, timeoutMs = 20_000): Promise<void> {
    const element = await this.waitForElement(
      "xpath",
      `//button[normalize-space(.)=${xpathLiteral(text)}]`,
      timeoutMs,
    );
    await this.waitEnabled(element, timeoutMs);
    await this.click(element);
  }

  async screenshot(): Promise<Buffer> {
    const value = await this.command("GET", "/screenshot");
    if (typeof value !== "string") {
      throw new Error("WebKitWebDriver returned no screenshot bytes");
    }
    return Buffer.from(value, "base64");
  }

  async quit(): Promise<void> {
    const sessionId = this.sessionId;
    this.sessionId = null;
    if (!sessionId) return;
    try {
      await this.request("DELETE", `/session/${sessionId}`);
    } catch {
      // The test failure is more useful than a second error during cleanup.
    }
  }

  private async command(
    method: string,
    path: string,
    body?: JsonRecord,
  ): Promise<any> {
    if (!this.sessionId) throw new Error("No native WebDriver session");
    return this.request(
      method,
      `/session/${this.sessionId}${path}`,
      body,
      45_000,
    );
  }

  private async request(
    method: string,
    path: string,
    body?: JsonRecord,
    timeoutMs = 45_000,
  ): Promise<any> {
    const response = await fetch(`${this.options.baseUrl}${path}`, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let payload: JsonRecord;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      throw new Error(
        `WebDriver returned non-JSON (${response.status}): ${text.slice(0, 500)}`,
      );
    }
    if (!response.ok || payload.value?.error) {
      const detail = payload.value?.error ?? payload.value ?? payload;
      throw new Error(
        `WebDriver ${method} ${path} failed (${response.status}): ${
          detail.message ?? JSON.stringify(detail)
        }`,
      );
    }
    return payload.value;
  }
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
  }
  const record = value as JsonRecord;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",")}}`;
}

export function actionDigest(action: unknown): string {
  return `sha256:${createHash("sha256")
    .update(stableStringify(action))
    .digest("hex")}`;
}

interface StubConfig {
  workspace: string;
  artifactDir: string;
  statePath: string;
  requestLog: string;
}

interface StubState {
  project: JsonRecord;
  threads: JsonRecord[];
  turns: JsonRecord[];
  items: JsonRecord[];
  approvals: JsonRecord[];
  artifacts: JsonRecord[];
  events: JsonRecord[];
  receiptPath: string | null;
}

const delay = (milliseconds: number) =>
  new Promise<void>((resolveDelay) => setTimeout(resolveDelay, milliseconds));

function xpathLiteral(value: string): string {
  if (!value.includes(`"`)) return `"${value}"`;
  if (!value.includes(`'`)) return `'${value}'`;
  return `concat(${value
    .split(`"`)
    .map((part) => `"${part}"`)
    .join(`, '"', `)})`;
}

function now(): string {
  return new Date().toISOString();
}

function requiredEnv(name: Parameters<typeof requiredHarnessEnv>[0]): string {
  return requiredHarnessEnv(name, process.env, "for the native E2E stub");
}

function stubConfig(): StubConfig {
  const config = {
    workspace: requiredEnv("DIRGHA_NATIVE_STUB_WORKSPACE"),
    artifactDir: requiredEnv("DIRGHA_NATIVE_STUB_ARTIFACT_DIR"),
    statePath: requiredEnv("DIRGHA_NATIVE_STUB_STATE"),
    requestLog: requiredEnv("DIRGHA_NATIVE_STUB_REQUEST_LOG"),
  };
  mkdirSync(config.workspace, { recursive: true });
  mkdirSync(config.artifactDir, { recursive: true });
  mkdirSync(dirname(config.statePath), { recursive: true });
  mkdirSync(dirname(config.requestLog), { recursive: true });
  return config;
}

function securityProfile(): JsonRecord {
  return {
    accessPreset: "ask",
    permissionMode: "default",
    commandSandbox: true,
    filesystemScope: "workspace",
    approvalPolicy: "on_request",
    permissionRules: [],
  };
}

function settingsSnapshot(config: StubConfig): JsonRecord {
  return {
    configPath: join(dirname(config.statePath), "config.json"),
    configRevision: "native-e2e-stub-1",
    agents: {},
    security: {},
    permissionModeExplicit: false,
    userAccessPreset: "ask",
    projectAccessPreset: null,
    resolvedDefaultSecurityProfile: securityProfile(),
    resolvedDefaultSecuritySource: "built_in",
    ignoredProjectSecurity: [],
    providers: [
      {
        id: "native-stub",
        name: "native-stub",
        label: "Native E2E stub",
        configured: true,
        credentialSource: "not_required",
        apiBase: null,
        local: true,
      },
    ],
    models: [
      {
        id: "native-stub-model",
        contextWindow: 8192,
        maxOutputTokens: 1024,
        source: "native-e2e-stub",
      },
    ],
  };
}

function providerCatalog(config: StubConfig): JsonRecord {
  return {
    connections: [
      {
        id: "native-stub",
        label: "Native E2E stub",
        providerName: "native-stub",
        adapter: "openai_compat",
        apiBase: null,
        apiKeyEnv: null,
        modelCatalog: "manual",
        manualModels: ["native-stub-model"],
        manualModelEntries: [
          {
            id: "native-stub-model",
            label: "Native E2E stub model",
            contextWindow: 8192,
            maxOutputTokens: 1024,
          },
        ],
        configured: true,
        credentialSource: "not_required",
        local: true,
        enabled: true,
        explicit: true,
        auth: "none",
      },
    ],
    templates: [],
    configPath: join(dirname(config.statePath), "config.json"),
    credentialPath: join(dirname(config.statePath), "credentials.json"),
  };
}

function initialState(config: StubConfig): StubState {
  const timestamp = now();
  return {
    project: {
      id: "native-project",
      canonicalPath: config.workspace,
      displayName: "Native smoke workspace",
      trustState: "trusted",
      settings: {},
      createdAt: timestamp,
      updatedAt: timestamp,
      lastOpenedAt: timestamp,
    },
    threads: [],
    turns: [],
    items: [],
    approvals: [],
    artifacts: [],
    events: [],
    receiptPath: null,
  };
}

function persist(config: StubConfig, state: StubState): void {
  writeFileSync(
    config.statePath,
    `${JSON.stringify(
      {
        schema: "dirgha.native-e2e-stub-state/1",
        simulated: true,
        source: "native-e2e-stub",
        pid: process.pid,
        updatedAt: now(),
        ...state,
      },
      null,
      2,
    )}\n`,
  );
}

function rpcError(code: string, message: string, rpcCode = -32602): Error {
  return Object.assign(new Error(message), { code, rpcCode });
}

function item(
  state: StubState,
  input: JsonRecord,
): JsonRecord {
  const timestamp = now();
  const value = {
    id: input.id,
    threadId: input.threadId,
    turnId: input.turnId ?? null,
    ordinal: input.ordinal,
    kind: input.kind,
    status: input.status ?? "completed",
    summary: input.summary,
    payload: input.payload ?? {},
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  state.items.push(value);
  return value;
}

function emit(
  state: StubState,
  type: string,
  threadId: string,
  payload: JsonRecord,
  turnId: string | null = null,
  itemId: string | null = null,
): JsonRecord {
  const sequence =
    state.events
      .filter((event) => event.threadId === threadId)
      .reduce((largest, event) => Math.max(largest, event.sequence), 0) + 1;
  const event = {
    eventId: `native-event-${threadId}-${sequence}`,
    sequence,
    type,
    threadId,
    turnId,
    itemId,
    timestamp: now(),
    payload,
  };
  state.events.push(event);
  writeFrame({ jsonrpc: "2.0", method: type, params: event });
  return event;
}

function writeFrame(frame: JsonRecord): void {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

function turnSnapshot(state: StubState, turnId: string): JsonRecord {
  const turn = state.turns.find((candidate) => candidate.id === turnId);
  if (!turn) throw rpcError("NOT_FOUND", `unknown turn: ${turnId}`);
  return {
    turn,
    items: state.items.filter((candidate) => candidate.turnId === turnId),
    approvals: state.approvals.filter(
      (candidate) => candidate.turnId === turnId,
    ),
  };
}

function startTurn(state: StubState, params: JsonRecord): JsonRecord {
  const thread = state.threads.find(
    (candidate) => candidate.id === params.threadId,
  );
  if (!thread) throw rpcError("NOT_FOUND", "unknown thread");
  const active = state.turns.find(
    (candidate) =>
      candidate.threadId === thread.id &&
      ["queued", "running", "waiting_approval"].includes(candidate.status),
  );
  if (active) {
    throw Object.assign(
      rpcError("TURN_ALREADY_ACTIVE", "a turn is already active", -32000),
      { data: { code: "TURN_ALREADY_ACTIVE", actualTurnId: active.id } },
    );
  }

  const timestamp = now();
  const turnId = `native-turn-${state.turns.length + 1}`;
  const turn = {
    id: turnId,
    threadId: thread.id,
    ordinal: state.turns.length + 1,
    prompt: params.prompt,
    skillIds: params.skills ?? [],
    status: "waiting_approval",
    stopReason: null,
    errorCode: null,
    errorMessage: null,
    startedAt: timestamp,
    completedAt: null,
  };
  state.turns.push(turn);
  thread.status = "waiting";
  thread.updatedAt = timestamp;

  const userItem = item(state, {
    id: `native-item-user-${turnId}`,
    threadId: thread.id,
    turnId,
    ordinal: 1,
    kind: "user_message",
    summary: params.prompt,
    payload: { text: params.prompt },
  });
  const action = {
    toolName: "write",
    arguments: {
      filePath: "native-smoke.txt",
      content: "native smoke\n",
    },
  };
  const approvalItem = item(state, {
    id: `native-item-approval-${turnId}`,
    threadId: thread.id,
    turnId,
    ordinal: 2,
    kind: "approval_request",
    summary: "Approve writing native-smoke.txt",
    payload: { action },
  });
  const toolItem = item(state, {
    id: `native-item-tool-${turnId}`,
    threadId: thread.id,
    turnId,
    ordinal: 3,
    kind: "tool_call",
    status: "in_progress",
    summary: "write native-smoke.txt",
    payload: {
      toolName: "write",
      arguments: action.arguments,
      activity: { kind: "edit", label: "Write", subject: "native-smoke.txt" },
      verdict: "ESCALATE",
      decision: "ESCALATE",
      approval: "pending",
      reason: "The native E2E stub requires one human approval.",
    },
  });
  const approval = {
    id: `native-approval-${state.approvals.length + 1}`,
    threadId: thread.id,
    turnId,
    itemId: approvalItem.id,
    category: "file_write",
    status: "pending",
    request: {
      ...action,
      reason: "Approve one workspace write before the receipt is emitted.",
      sessionScope: { target: "native-smoke.txt" },
    },
    decision: null,
    requestedAt: timestamp,
    resolvedAt: null,
  };
  state.approvals.push(approval);

  emit(state, "thread.updated", thread.id, { thread });
  emit(state, "turn.updated", thread.id, { turn }, turnId);
  emit(state, "item.created", thread.id, { item: userItem }, turnId, userItem.id);
  emit(
    state,
    "item.created",
    thread.id,
    { item: approvalItem },
    turnId,
    approvalItem.id,
  );
  emit(state, "item.created", thread.id, { item: toolItem }, turnId, toolItem.id);
  emit(state, "approval.updated", thread.id, { approval }, turnId, approvalItem.id);
  return turnSnapshot(state, turnId);
}

function respondToApproval(
  config: StubConfig,
  state: StubState,
  params: JsonRecord,
): JsonRecord {
  const approval = state.approvals.find(
    (candidate) => candidate.id === params.approvalId,
  );
  if (!approval) throw rpcError("NOT_FOUND", "unknown approval");
  if (approval.status !== "pending") {
    throw rpcError("APPROVAL_NOT_PENDING", "approval is not pending");
  }

  const timestamp = now();
  const decision = params.decision;
  if (!["approved_once", "approved_session", "denied"].includes(decision)) {
    throw rpcError("INVALID_DECISION", "unsupported approval decision");
  }
  approval.status = decision;
  approval.decision = {
    decision,
    decidedAt: timestamp,
    decidedBy: "native-e2e",
  };
  approval.resolvedAt = timestamp;
  emit(
    state,
    "approval.updated",
    approval.threadId,
    { approval },
    approval.turnId,
    approval.itemId,
  );

  const turn = state.turns.find(
    (candidate) => candidate.id === approval.turnId,
  );
  const toolItem = state.items.find(
    (candidate) =>
      candidate.turnId === approval.turnId && candidate.kind === "tool_call",
  );
  const thread = state.threads.find(
    (candidate) => candidate.id === approval.threadId,
  );
  if (!turn || !toolItem || !thread) {
    throw rpcError("STATE_INVALID", "approval has incomplete stub state");
  }

  if (decision === "denied") {
    toolItem.status = "failed";
    toolItem.payload = {
      ...toolItem.payload,
      verdict: "FORBIDDEN",
      decision: "DENY",
      approval: "refused",
    };
    toolItem.updatedAt = timestamp;
    turn.status = "completed";
    turn.completedAt = timestamp;
    thread.status = "idle";
    thread.updatedAt = timestamp;
    emit(
      state,
      "item.updated",
      thread.id,
      { item: toolItem },
      turn.id,
      toolItem.id,
    );
    emit(state, "turn.updated", thread.id, { turn }, turn.id);
    return { approval };
  }

  const action = {
    toolName: toolItem.payload.toolName,
    arguments: toolItem.payload.arguments,
  };
  const digest = actionDigest(action);
  const receipt = {
    schema: NATIVE_RECEIPT_SCHEMA,
    receiptId: `native-receipt-${approval.id}`,
    approvalId: approval.id,
    threadId: thread.id,
    turnId: turn.id,
    action,
    actionDigest: digest,
    decision: "ALLOW",
    reasonCode: "human_approved_once",
    issuedAt: timestamp,
    simulated: true,
    source: "native-e2e-stub",
  };
  const receiptPath = join(config.artifactDir, NATIVE_ARTIFACT_NAME);
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  state.receiptPath = receiptPath;

  const artifact = {
    id: `native-artifact-${state.artifacts.length + 1}`,
    threadId: thread.id,
    turnId: turn.id,
    workflowRunId: null,
    kind: "evidence",
    name: NATIVE_ARTIFACT_NAME,
    mediaType: "application/json",
    storagePath: receiptPath,
    byteSize: readFileSync(receiptPath).byteLength,
    metadata: {
      simulated: true,
      source: "native-e2e-stub",
      receiptId: receipt.receiptId,
    },
    createdAt: timestamp,
  };
  state.artifacts.push(artifact);

  toolItem.status = "completed";
  toolItem.payload = {
    ...toolItem.payload,
    verdict: "ALLOW",
    decision: "ALLOW",
    approval: "approved",
    actionDigest: digest,
    receipt: {
      digest,
      schema: NATIVE_RECEIPT_SCHEMA,
      receiptId: receipt.receiptId,
    },
    resultPreview: "Stub action approved; no product tool was executed.",
  };
  toolItem.updatedAt = timestamp;

  const artifactItem = item(state, {
    id: `native-item-artifact-${turn.id}`,
    threadId: thread.id,
    turnId: turn.id,
    ordinal: 4,
    kind: "artifact",
    summary: NATIVE_ARTIFACT_NAME,
    payload: {
      artifactId: artifact.id,
      name: artifact.name,
      mediaType: artifact.mediaType,
      simulated: true,
    },
  });
  const completionItem = item(state, {
    id: `native-item-completion-${turn.id}`,
    threadId: thread.id,
    turnId: turn.id,
    ordinal: 5,
    kind: "completion",
    summary: "Native smoke complete",
    payload: { text: "Native smoke complete", simulated: true },
  });
  turn.status = "completed";
  turn.completedAt = timestamp;
  thread.status = "idle";
  thread.updatedAt = timestamp;

  emit(
    state,
    "item.updated",
    thread.id,
    { item: toolItem },
    turn.id,
    toolItem.id,
  );
  emit(
    state,
    "artifact.created",
    thread.id,
    { artifact },
    turn.id,
    artifactItem.id,
  );
  emit(
    state,
    "item.created",
    thread.id,
    { item: artifactItem },
    turn.id,
    artifactItem.id,
  );
  emit(state, "turn.updated", thread.id, { turn }, turn.id);
  emit(
    state,
    "item.created",
    thread.id,
    { item: completionItem },
    turn.id,
    completionItem.id,
  );
  return { approval };
}

function dispatch(
  config: StubConfig,
  state: StubState,
  method: string,
  params: JsonRecord,
): unknown {
  switch (method) {
    case "initialize":
      return {
        serverInfo: {
          name: "dirgha-native-e2e-stub",
          version: "1",
          surface: "desktop",
        },
        clientInfo: params.clientInfo ?? {},
        protocol: "dirgha.rpc",
        protocolVersion: "1.0",
        capabilities: {
          methods: [
            "project/list",
            "settings/read",
            "thread/start",
            "thread/list",
            "thread/resume",
            "turn/start",
            "turn/read",
            "approval/respond",
            "event/replay",
            "artifact/list",
            "artifact/read",
          ],
          eventReplay: true,
          liveEvents: true,
          maxMessageBytes: 1024 * 1024,
          requestTimeouts: { defaultSeconds: 30, methodSeconds: {} },
        },
      };
    case "shutdown":
      return { ok: true };
    case "project/list":
      return { projects: [state.project] };
    case "project/update":
      if (params.trustState) state.project.trustState = params.trustState;
      state.project.updatedAt = now();
      return { project: state.project };
    case "settings/read":
      return { settings: settingsSnapshot(config) };
    case "provider/list":
      return providerCatalog(config);
    case "model/list":
      return {
        connectionId: params.connectionId,
        models: [
          {
            id: "native-stub-model",
            name: "Native E2E stub model",
            contextWindow: 8192,
            maxOutputTokens: 1024,
            supportedParameters: [],
            reasoning: null,
          },
        ],
        source: "native-e2e-stub",
        stale: false,
        error: null,
        refreshedAt: Date.now(),
      };
    case "preset/list":
      return { presets: [] };
    case "preset/current":
      return { agentPreset: null };
    case "skills/list":
      return {
        skills: [],
        warnings: [],
        catalogRevision: "native-e2e-stub",
        authoringSkillId: null,
      };
    case "plugins/list":
      return { plugins: [], diagnostics: [], revision: "native-e2e-stub" };
    case "dictation/status":
      return { available: false, model: null, maxAudioSeconds: null };
    case "thread/start": {
      const timestamp = now();
      const thread = {
        id: `native-thread-${state.threads.length + 1}`,
        projectId: params.projectId,
        parentThreadId: null,
        title: params.title,
        mode: params.mode ?? "code",
        status: "idle",
        model: "native-stub-model",
        connectionId: "native-stub",
        reasoningEffort: null,
        contextWindow: 8192,
        accessPresetOverride: null,
        workspacePath: config.workspace,
        worktreePath: null,
        createdAt: timestamp,
        updatedAt: timestamp,
        archivedAt: null,
      };
      state.threads.push(thread);
      emit(state, "thread.updated", thread.id, { thread });
      return { thread };
    }
    case "thread/list":
      return {
        threads: state.threads.filter(
          (thread) =>
            (!params.projectId || thread.projectId === params.projectId) &&
            (params.includeArchived || !thread.archivedAt),
        ),
      };
    case "thread/resume": {
      const thread = state.threads.find(
        (candidate) => candidate.id === params.sessionId,
      );
      if (!thread) throw rpcError("THREAD_UNREADABLE", "unknown thread");
      return { thread };
    }
    case "thread/read": {
      const thread = state.threads.find(
        (candidate) => candidate.id === params.threadId,
      );
      if (!thread) throw rpcError("NOT_FOUND", "unknown thread");
      return { thread };
    }
    case "thread/rename": {
      const thread = state.threads.find(
        (candidate) => candidate.id === params.threadId,
      );
      if (!thread) throw rpcError("NOT_FOUND", "unknown thread");
      thread.title = params.title;
      thread.updatedAt = now();
      emit(state, "thread.updated", thread.id, { thread });
      return { thread };
    }
    case "thread/goal/get":
      return { goal: null, outcome: null, reviews: [] };
    case "event/replay": {
      const events = state.events
        .filter(
          (event) =>
            event.threadId === params.threadId &&
            event.sequence > (params.after ?? 0) &&
            (params.through === undefined || event.sequence <= params.through),
        )
        .sort((left, right) => left.sequence - right.sequence);
      const headSequence = state.events
        .filter((event) => event.threadId === params.threadId)
        .reduce((largest, event) => Math.max(largest, event.sequence), 0);
      const limit = params.limit ?? 1000;
      const page = events.slice(0, limit);
      return {
        headSequence,
        events: page,
        nextAfter: page.at(-1)?.sequence ?? null,
        hasMore: events.length > page.length,
      };
    }
    case "turn/start":
      return startTurn(state, params);
    case "turn/read":
      return turnSnapshot(state, params.turnId);
    case "approval/respond":
      return respondToApproval(config, state, params);
    case "artifact/list":
      return {
        artifacts: state.artifacts.filter(
          (artifact) =>
            (!params.threadId || artifact.threadId === params.threadId) &&
            (!params.workflowRunId ||
              artifact.workflowRunId === params.workflowRunId),
        ),
      };
    case "artifact/read": {
      const artifact = state.artifacts.find(
        (candidate) => candidate.id === params.artifactId,
      );
      if (!artifact) throw rpcError("NOT_FOUND", "unknown artifact");
      return {
        artifact,
        content: readFileSync(artifact.storagePath, "utf8"),
        truncated: false,
        directory: false,
        nextOffset: null,
      };
    }
    default:
      throw Object.assign(
        rpcError("METHOD_NOT_FOUND", `method not found: ${method}`, -32601),
        { data: { code: "METHOD_NOT_FOUND", retryable: false } },
      );
  }
}

export async function runStub(): Promise<void> {
  const config = stubConfig();
  const state = initialState(config);
  persist(config, state);
  appendFileSync(
    config.requestLog,
    `${JSON.stringify({ event: "stub.started", pid: process.pid, at: now() })}\n`,
  );

  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let shuttingDown = false;
  input.on("line", (line) => {
    if (shuttingDown) return;
    if (Buffer.byteLength(line) > 4 * 1024 * 1024) {
      writeFrame({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "frame too large" },
      });
      return;
    }
    let request: JsonRecord;
    try {
      request = JSON.parse(line);
    } catch {
      writeFrame({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "parse error" },
      });
      return;
    }
    const method = String(request.method ?? "");
    const params = request.params ?? {};
    appendFileSync(
      config.requestLog,
      `${JSON.stringify({ at: now(), method, params })}\n`,
    );
    try {
      const result = dispatch(config, state, method, params);
      persist(config, state);
      if (request.id !== undefined) {
        writeFrame({ jsonrpc: "2.0", id: request.id, result });
      }
      if (method === "shutdown") {
        shuttingDown = true;
        input.close();
        setTimeout(() => process.exit(0), 10);
      }
    } catch (error) {
      const failure = error as Error & { code?: string; rpcCode?: number };
      if (request.id !== undefined) {
        writeFrame({
          jsonrpc: "2.0",
          id: request.id,
          error: {
            code: failure.rpcCode ?? -32603,
            message: failure.message,
            data: { code: failure.code ?? "STUB_ERROR", retryable: false },
          },
        });
      }
    }
  });
  input.on("close", () => {
    if (!shuttingDown) process.exit(0);
  });
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : null;
const modulePath = fileURLToPath(import.meta.url);
if (invokedPath === modulePath) {
  runStub().catch((error) => {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exitCode = 1;
  });
}
