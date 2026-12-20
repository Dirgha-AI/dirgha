/**
 * The telemetry catalog: the complete, closed list of what Dirgha Desktop
 * can ever report, written once and read by the consent dialog, the
 * settings card, the preview and the sender.
 *
 * The privacy guarantee is structural rather than a policy paragraph. Every
 * field is an enumerated token from a fixed allowlist, so there is no free
 * text channel for a prompt, a file path, a file's contents, a workspace
 * name, an account or an API key to travel through. `buildTelemetryEvent`
 * refuses an event that carries an undeclared field, a forbidden field name,
 * or a value outside its allowlist — the sender drops it instead of
 * shipping a guess. Adding a field means editing this table, which bumps
 * `TELEMETRY_PAYLOAD_VERSION` only when the shape actually changes; a bump
 * makes every stored consent stale and the user is asked again.
 */

/** Shape version of the payload. Consent is bound to it; change ⇒ re-ask. */
export const TELEMETRY_PAYLOAD_VERSION = "2026-12-1";

export type TelemetryEventName =
  | "desktop.app.launched"
  | "desktop.session.started"
  | "desktop.turn.completed"
  | "desktop.settings.changed";

export type TelemetryEvent = {
  event: TelemetryEventName;
  /** Declared fields only; every value is one of that field's tokens. */
  fields: Record<string, string>;
};

export type TelemetryBatch = {
  payloadVersion: string;
  events: readonly TelemetryEvent[];
};

export interface TelemetryFieldSpec {
  name: string;
  /** The whole domain of the field: one of these or the event is dropped. */
  values: readonly string[];
  description: string;
}

export interface TelemetryEventSpec {
  name: TelemetryEventName;
  summary: string;
  fields: readonly TelemetryFieldSpec[];
  /** One allowed value per field, used by the local preview. */
  sample: Record<string, string>;
}

/**
 * Field names that must never appear in a payload, whatever a caller passes.
 * Belt and braces beside the allowlist: if someone later adds a field named
 * like one of these, the sender still refuses the event.
 */
export const FORBIDDEN_FIELD_NAMES: readonly string[] = [
  "prompt",
  "prompts",
  "message",
  "messages",
  "content",
  "contents",
  "fileContents",
  "fileContent",
  "path",
  "filePath",
  "workspacePath",
  "fileName",
  "repo",
  "repository",
  "url",
  "email",
  "name",
  "userName",
  "workspaceName",
  "projectName",
  "apiKey",
  "token",
  "secret",
  "query",
];

/** What is never sent, in the words the consent surfaces show the user. */
export const TELEMETRY_EXCLUSIONS: readonly string[] = [
  "Prompts, messages, model output and reasoning",
  "File names, file paths and file contents",
  "Tool arguments, command lines and tool output",
  "Repository remotes, workspace and project names",
  "Account details, email addresses and API keys",
  "Anything you type into a form, including search queries",
];

const APP_LAUNCHED: TelemetryEventSpec = {
  name: "desktop.app.launched",
  summary: "The shell started. Sent once per launch.",
  fields: [
    {
      name: "versionBand",
      values: ["2.0.x", "2.1.x", "2.2.x", "unknown"],
      description: "Minor-version band of the shell, never the exact build.",
    },
    {
      name: "buildChannel",
      values: ["desktop", "web"],
      description: "Which shell was started: the desktop app or the web shell.",
    },
    {
      name: "osFamily",
      values: ["linux", "macos", "windows", "unknown"],
      description: "Operating-system family reported by the shell.",
    },
    {
      name: "windowWidth",
      values: ["narrow", "medium", "wide"],
      description: "Which of the three layout widths was in use.",
    },
  ],
  sample: {
    versionBand: "2.1.x",
    buildChannel: "desktop",
    osFamily: "linux",
    windowWidth: "wide",
  },
};

const SESSION_STARTED: TelemetryEventSpec = {
  name: "desktop.session.started",
  summary: "A Session was created or resumed.",
  fields: [
    {
      name: "accessPreset",
      values: ["read_only", "ask", "full_access", "custom"],
      description: "The access preset the Session runs with.",
    },
    {
      name: "providerKind",
      values: ["hosted", "local", "custom", "unknown"],
      description:
        "Whether the model is hosted, running locally, or a custom endpoint.",
    },
    {
      name: "sessionsToday",
      values: ["1", "2-4", "5-9", "10+"],
      description: "Coarse count of Sessions started today on this machine.",
    },
  ],
  sample: {
    accessPreset: "ask",
    providerKind: "hosted",
    sessionsToday: "2-4",
  },
};

const TURN_COMPLETED: TelemetryEventSpec = {
  name: "desktop.turn.completed",
  summary: "A Turn finished. Sent once per finished Turn.",
  fields: [
    {
      name: "outcome",
      values: ["ok", "error", "cancelled"],
      description: "How the Turn ended.",
    },
    {
      name: "duration",
      values: ["<2s", "2-10s", "10-60s", "1-5m", ">5m"],
      description: "Wall-clock duration of the Turn, bucketed.",
    },
    {
      name: "toolCalls",
      values: ["0", "1-3", "4-9", "10+"],
      description: "How many tools the Turn ran, bucketed. Names are not sent.",
    },
  ],
  sample: { outcome: "ok", duration: "10-60s", toolCalls: "1-3" },
};

const SETTINGS_CHANGED: TelemetryEventSpec = {
  name: "desktop.settings.changed",
  summary: "A settings section was saved. Values are never included.",
  fields: [
    {
      name: "section",
      values: [
        "general",
        "sessions",
        "repositories",
        "agent-config",
        "skills",
        "plugins",
        "usage",
        "notifications",
        "other",
      ],
      description: "Which settings section was written.",
    },
    {
      name: "scope",
      values: ["user", "project"],
      description: "Whether the write went to user or project config.",
    },
  ],
  sample: { section: "general", scope: "user" },
};

/** Every event the shell may send, in the order the consent surfaces list them. */
export const TELEMETRY_EVENTS: readonly TelemetryEventSpec[] = [
  APP_LAUNCHED,
  SESSION_STARTED,
  TURN_COMPLETED,
  SETTINGS_CHANGED,
];

export function telemetryEventSpec(
  name: string,
): TelemetryEventSpec | undefined {
  return TELEMETRY_EVENTS.find((spec) => spec.name === name);
}

/** The declared domain of one field, or undefined if the field is not declared. */
export function telemetryFieldValues(
  eventName: string,
  fieldName: string,
): readonly string[] | undefined {
  return telemetryEventSpec(eventName)?.fields.find(
    (field) => field.name === fieldName,
  )?.values;
}

/**
 * Build one event, or refuse it.
 *
 * Refusal is the default: an event must name a catalogued event, carry
 * every declared field and nothing else, and every value must be a token
 * from that field's allowlist. A caller that leaks a prompt into a field
 * gets `null` here rather than a payload on the wire.
 */
export function buildTelemetryEvent(
  name: string,
  fields: Record<string, unknown>,
): TelemetryEvent | null {
  const spec = telemetryEventSpec(name);
  if (!spec) return null;

  const names = Object.keys(fields);
  if (names.length !== spec.fields.length) return null;

  const built: Record<string, string> = {};
  for (const field of spec.fields) {
    if (FORBIDDEN_FIELD_NAMES.includes(field.name)) return null;
    if (!Object.hasOwn(fields, field.name)) return null;
    const value = fields[field.name];
    if (typeof value !== "string") return null;
    if (!field.values.includes(value)) return null;
    built[field.name] = value;
  }

  // Extra fields are a leak, not a rounding error: drop the event.
  for (const name of names) {
    if (!spec.fields.some((field) => field.name === name)) return null;
  }

  return { event: spec.name, fields: built };
}

/**
 * The exact batch a preview shows: the catalog's own sample values, run
 * through the same builder the sender uses, so the preview cannot drift
 * from the payload schema.
 */
export function previewTelemetryBatch(): TelemetryBatch {
  const events: TelemetryEvent[] = [];
  for (const spec of TELEMETRY_EVENTS) {
    const built = buildTelemetryEvent(spec.name, spec.sample);
    if (built) events.push(built);
  }
  return { payloadVersion: TELEMETRY_PAYLOAD_VERSION, events };
}
