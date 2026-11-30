/**
 * Persisted Dirgha Console settings.
 *
 * User preferences live in `user_settings`; per-workspace overrides live in
 * `workspace_settings`. GET returns defaults <- user <- active workspace.
 * BYOK model keys are deliberately not part of this schema: the patch
 * validator refuses secret-shaped keys and values, so no provider credential
 * can be persisted by this route.
 */

import type { AppContext, RequestContext } from "../http/context.ts";
import { isRecord, optionalString } from "../http/context.ts";
import type { Router } from "../http/router.ts";
import { badRequest } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import type { Identity } from "../types.ts";

export interface Settings {
  general: {
    workspaceName: string;
    defaultBranch: string;
    autoSave: boolean;
  };
  appearance: {
    theme: "parchment" | "slate" | "dark";
    fontSize: number;
    compactMode: boolean;
    showLineNumbers: boolean;
  };
  models: {
    defaultModel: string;
    temperature: number;
    ollamaUrl: string;
  };
  policy: {
    failClosed: boolean;
    approvalTimeoutSec: number;
    autoScanBeforePr: boolean;
    requireSpecApproval: boolean;
  };
  notifications: {
    browserPush: boolean;
    approvalSound: boolean;
    emailDigest: boolean;
  };
  privacy: {
    cliTelemetry: boolean;
    shareUsageMetrics: boolean;
  };
}

export const DEFAULT_SETTINGS: Settings = {
  general: { workspaceName: "", defaultBranch: "main", autoSave: true },
  appearance: { theme: "parchment", fontSize: 13, compactMode: false, showLineNumbers: true },
  models: {
    defaultModel: "nvidia/nemotron-3.5-lightning:free",
    temperature: 0.2,
    ollamaUrl: "http://127.0.0.1:11434",
  },
  policy: {
    failClosed: true,
    approvalTimeoutSec: 45,
    autoScanBeforePr: true,
    requireSpecApproval: false,
  },
  notifications: { browserPush: false, approvalSound: true, emailDigest: false },
  privacy: { cliTelemetry: false, shareUsageMetrics: false },
};

type FieldSpec =
  | { kind: "boolean" }
  | { kind: "string"; max: number }
  | { kind: "enum"; values: readonly string[] }
  | { kind: "integer"; min: number; max: number }
  | { kind: "number"; min: number; max: number }
  | { kind: "url"; max: number };

const SCHEMA: Record<string, Record<string, FieldSpec>> = {
  general: {
    workspaceName: { kind: "string", max: 120 },
    defaultBranch: { kind: "string", max: 120 },
    autoSave: { kind: "boolean" },
  },
  appearance: {
    theme: { kind: "enum", values: ["parchment", "slate", "dark"] },
    fontSize: { kind: "integer", min: 8, max: 32 },
    compactMode: { kind: "boolean" },
    showLineNumbers: { kind: "boolean" },
  },
  models: {
    defaultModel: { kind: "string", max: 200 },
    temperature: { kind: "number", min: 0, max: 2 },
    ollamaUrl: { kind: "url", max: 256 },
  },
  policy: {
    failClosed: { kind: "boolean" },
    approvalTimeoutSec: { kind: "integer", min: 5, max: 600 },
    autoScanBeforePr: { kind: "boolean" },
    requireSpecApproval: { kind: "boolean" },
  },
  notifications: {
    browserPush: { kind: "boolean" },
    approvalSound: { kind: "boolean" },
    emailDigest: { kind: "boolean" },
  },
  privacy: {
    cliTelemetry: { kind: "boolean" },
    shareUsageMetrics: { kind: "boolean" },
  },
};

/** Names that must never reach SQLite from a client. */
const SECRET_KEY = /(api_?key|byok|token|secret|password|credential|private_?key)/i;
/** Shapes of real provider keys and PEM material. */
const SECRET_VALUE =
  /(?:sk-(?:or-v1-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|AKIA[0-9A-Z]{12,}|-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----)/i;

function assertSafe(path: string, key: string, value: unknown): void {
  if (SECRET_KEY.test(key)) {
    throw badRequest(`Setting "${path}" is a credential; BYOK keys are browser-only and are never stored`);
  }
  if (typeof value === "string" && SECRET_VALUE.test(value)) {
    throw badRequest(`Setting "${path}" looks like a provider key; BYOK keys are browser-only and are never stored`);
  }
}

function checkField(spec: FieldSpec, value: unknown, path: string, key: string): unknown {
  assertSafe(path, key, value);
  switch (spec.kind) {
    case "boolean":
      if (typeof value !== "boolean") throw badRequest(`Setting "${path}" must be a boolean`);
      return value;
    case "string":
      if (typeof value !== "string" || value.length > spec.max) {
        throw badRequest(`Setting "${path}" must be a string of at most ${spec.max} characters`);
      }
      return value;
    case "enum":
      if (typeof value !== "string" || !spec.values.includes(value)) {
        throw badRequest(`Setting "${path}" must be one of ${spec.values.join(", ")}`);
      }
      return value;
    case "integer":
      if (typeof value !== "number" || !Number.isInteger(value) || value < spec.min || value > spec.max) {
        throw badRequest(`Setting "${path}" must be an integer between ${spec.min} and ${spec.max}`);
      }
      return value;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value) || value < spec.min || value > spec.max) {
        throw badRequest(`Setting "${path}" must be a number between ${spec.min} and ${spec.max}`);
      }
      return value;
    case "url": {
      if (typeof value !== "string" || value.length > spec.max) {
        throw badRequest(`Setting "${path}" must be a URL of at most ${spec.max} characters`);
      }
      let parsed: URL;
      try {
        parsed = new URL(value);
      } catch {
        throw badRequest(`Setting "${path}" must be a valid URL`);
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw badRequest(`Setting "${path}" must use http or https`);
      }
      return value;
    }
  }
}

/** Validate a client patch. Only known, typed fields survive. */
export function validateSettingsPatch(body: unknown): Partial<Settings> {
  if (!isRecord(body)) throw badRequest("Expected a JSON object");
  const patch: Record<string, Record<string, unknown>> = {};
  for (const [section, value] of Object.entries(body)) {
    if (section === "scope" || section === "workspaceId") continue;
    const fields = SCHEMA[section];
    if (!fields) throw badRequest(`Unknown settings section "${section}"`);
    if (!isRecord(value)) throw badRequest(`Section "${section}" must be an object`);
    const out: Record<string, unknown> = {};
    for (const [key, raw] of Object.entries(value)) {
      const spec = fields[key];
      if (!spec) throw badRequest(`Unknown setting "${section}.${key}"`);
      out[key] = checkField(spec, raw, `${section}.${key}`, key);
    }
    patch[section] = out;
  }
  return patch as Partial<Settings>;
}

function mergeSettings(base: Partial<Settings>, patch: Partial<Settings>): Partial<Settings> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [section, fields] of Object.entries(base)) {
    out[section] = { ...(fields as Record<string, unknown>) };
  }
  for (const [section, fields] of Object.entries(patch)) {
    out[section] = {
      ...(out[section] ?? {}),
      ...(fields as unknown as Record<string, unknown>),
    };
  }
  return out as Partial<Settings>;
}

function readStored(json: string | undefined): Partial<Settings> {
  if (!json) return {};
  try {
    return validateSettingsPatch(JSON.parse(json));
  } catch {
    // A store written by an older build must never break the settings view.
    return {};
  }
}

function settingsView(ctx: AppContext, userId: string, workspaceId?: string): Record<string, unknown> {
  const user = readStored(ctx.repo.userSettings(userId)?.settingsJson);
  const workspace = workspaceId ? readStored(ctx.repo.workspaceSettings(workspaceId)?.settingsJson) : {};
  const merged = mergeSettings(mergeSettings(DEFAULT_SETTINGS, user), workspace) as Settings;
  const updatedAt = [
    ctx.repo.userSettings(userId)?.updatedAt,
    workspaceId ? ctx.repo.workspaceSettings(workspaceId)?.updatedAt : undefined,
  ]
    .filter((value): value is string => typeof value === "string")
    .sort()
    .at(-1) ?? ctx.now().toISOString();
  // Top-level sections plus the `settings` alias keep both clean client
  // shapes working without duplicating any state.
  return { ...merged, settings: merged, updatedAt };
}

function activeWorkspace(request: RequestContext, identity: Identity): string | undefined {
  const fromBody = optionalString(request.body, "workspaceId");
  const workspaceId = fromBody ?? request.query.workspaceId;
  if (workspaceId) requireWorkspaceRole(request, identity, workspaceId, "viewer");
  return workspaceId;
}

export function registerSettingsRoutes(router: Router, ctx: AppContext): void {
  router.get("/api/v1/settings", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = activeWorkspace(request, identity);
    return { body: settingsView(ctx, identity.userId, workspaceId) };
  });

  router.patch("/api/v1/settings", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const patch = validateSettingsPatch(request.body);
    const scope = optionalString(request.body, "scope") ?? "user";
    if (scope !== "user" && scope !== "workspace") {
      throw badRequest('Setting "scope" must be "user" or "workspace"');
    }
    const nowIso = ctx.now().toISOString();

    if (scope === "user") {
      const current = readStored(ctx.repo.userSettings(identity.userId)?.settingsJson);
      ctx.repo.saveUserSettings(
        identity.userId,
        JSON.stringify(mergeSettings(current, patch)),
        nowIso,
      );
      return { body: settingsView(ctx, identity.userId) };
    }

    const workspaceId = optionalString(request.body, "workspaceId") ?? request.query.workspaceId;
    if (!workspaceId) throw badRequest('Field "workspaceId" is required for workspace settings');
    requireWorkspaceRole(request, identity, workspaceId, "admin");
    const current = readStored(ctx.repo.workspaceSettings(workspaceId)?.settingsJson);
    ctx.repo.saveWorkspaceSettings(workspaceId, JSON.stringify(mergeSettings(current, patch)), nowIso);
    return { body: settingsView(ctx, identity.userId, workspaceId) };
  });
}
