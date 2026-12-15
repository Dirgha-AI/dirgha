// Licensed under the Apache License, Version 2.0.

/**
 * Machine-readable schemas for the eval artifacts and a tiny validator.
 *
 * The three schemas describe the JSON documents the harness reads and
 * writes: an `EvalSuite` manifest, an `EvalReport`, and a `TrajectoryRecord`
 * (one JSONL line). They mirror the TypeScript types in `types.ts`,
 * `suite.ts` and `trajectory.ts` structurally, so a dataset or stored
 * artifact can be checked before it is parsed.
 *
 * The validator deliberately supports only the subset of JSON Schema these
 * schemas use: `type`, `properties`, `required`, `items`, `enum` and the
 * annotation-only `description`. It is dependency-free and returns every
 * error it finds as a `<json path>: expected <thing>` message instead of
 * throwing.
 */

export interface JsonSchema {
  type: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  description?: string;
}

/**
 * Validate `value` against `schema`, returning `[]` when it matches and one
 * message per violation otherwise. Paths are rooted at `$` (for example
 * `$.tasks[2].id`), matching the parser errors in `suite.ts`/`trajectory.ts`.
 */
export function validateAgainstSchema(value: unknown, schema: JsonSchema): string[] {
  const errors: string[] = [];
  validateValue(value, schema, '$', errors);
  return errors;
}

function validateValue(
  value: unknown,
  schema: JsonSchema,
  path: string,
  errors: string[],
): void {
  const typeMatches = matchesType(value, schema.type);
  if (typeMatches === undefined) {
    errors.push(`${path}: unsupported schema type "${schema.type}"`);
    return;
  }
  if (!typeMatches) {
    errors.push(`${path}: expected ${schema.type}`);
    return;
  }
  if (schema.enum !== undefined && !schema.enum.some(option => sameJson(option, value))) {
    errors.push(`${path}: expected one of ${schema.enum.map(formatOption).join(', ')}`);
  }
  if (schema.type === 'object' && isRecord(value)) {
    for (const key of schema.required ?? []) {
      if (!(key in value)) {
        errors.push(`${path}: missing required property "${key}"`);
      }
    }
    for (const [key, child] of Object.entries(schema.properties ?? {})) {
      if (key in value) {
        validateValue(value[key], child, `${path}.${key}`, errors);
      }
    }
  }
  if (schema.type === 'array' && Array.isArray(value) && schema.items !== undefined) {
    const items = schema.items;
    value.forEach((entry, index) => {
      validateValue(entry, items, `${path}[${index}]`, errors);
    });
  }
}

/** `undefined` means the schema names a type this validator does not know. */
function matchesType(value: unknown, type: string): boolean | undefined {
  switch (type) {
    case 'object':
      return isRecord(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    default:
      return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Enum options in these schemas are primitives; compare structured ones by JSON. */
function sameJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function formatOption(value: unknown): string {
  return JSON.stringify(value) ?? String(value);
}

/** Shared by the report result and trajectory step schemas. */
const USAGE_SCHEMA: JsonSchema = {
  type: 'object',
  description: 'Token and cost usage (EvalUsage): non-negative numbers.',
  required: ['inputTokens', 'outputTokens', 'costUsd'],
  properties: {
    inputTokens: { type: 'number', description: 'Input tokens consumed.' },
    outputTokens: { type: 'number', description: 'Output tokens produced.' },
    costUsd: { type: 'number', description: 'Cost in US dollars.' },
  },
};

/** Schema for an `EvalSuite` manifest (`src/eval/suite.ts`). */
export const EVAL_SUITE_SCHEMA: JsonSchema = {
  type: 'object',
  description: 'Eval suite manifest: schemaVersion 1, a name, and a list of tasks.',
  required: ['schemaVersion', 'name', 'tasks'],
  properties: {
    schemaVersion: { type: 'integer', enum: [1], description: 'Manifest format version.' },
    name: { type: 'string', description: 'Stable suite name.' },
    description: { type: 'string', description: 'Optional human summary.' },
    tasks: {
      type: 'array',
      description: 'Tasks to execute; ids must be unique (enforced by the loader).',
      items: {
        type: 'object',
        required: ['id', 'prompt'],
        properties: {
          id: { type: 'string', description: 'Unique task id.' },
          prompt: { type: 'string', description: 'Instruction given to the agent.' },
          system: { type: 'string', description: 'Optional system prompt.' },
          tags: {
            type: 'array',
            description: 'Suite-only labels.',
            items: { type: 'string' },
          },
          expectedArtifact: {
            type: 'object',
            description: 'Artifact the task must produce (ArtifactCheck).',
            required: ['path'],
            properties: {
              path: { type: 'string', description: 'Relative path inside the task root.' },
              containsAnyOf: {
                type: 'array',
                description: 'Passes when at least one marker is present.',
                items: { type: 'string' },
              },
              excludes: {
                type: 'array',
                description: 'Fails when any marker is present.',
                items: { type: 'string' },
              },
              maxBytes: { type: 'integer', description: 'Optional read cap in bytes.' },
            },
          },
          acceptCommand: {
            type: 'string',
            description: 'Optional shell command that must exit 0.',
          },
          maxTurns: { type: 'integer', description: 'Optional positive turn limit.' },
          timeoutMs: { type: 'integer', description: 'Optional positive timeout in milliseconds.' },
        },
      },
    },
  },
};

/** Schema for an `EvalReport` (`src/eval/types.ts`). */
export const EVAL_REPORT_SCHEMA: JsonSchema = {
  type: 'object',
  description: 'Eval run report: run identity, totals, and one result per task.',
  required: ['suite', 'model', 'runAt', 'total', 'passed', 'failed', 'durationMs', 'results'],
  properties: {
    suite: { type: 'string' },
    model: { type: 'string' },
    runAt: { type: 'string', description: 'ISO-8601 timestamp of the run.' },
    total: { type: 'number' },
    passed: { type: 'number' },
    failed: { type: 'number' },
    durationMs: { type: 'number' },
    results: {
      type: 'array',
      items: {
        type: 'object',
        required: ['taskId', 'ok', 'reason', 'durationMs'],
        properties: {
          taskId: { type: 'string' },
          ok: { type: 'boolean' },
          reason: { type: 'string' },
          durationMs: { type: 'number' },
          usage: USAGE_SCHEMA,
        },
      },
    },
  },
};

/** Schema for one `TrajectoryRecord`, the unit of a trajectories JSONL file. */
export const TRAJECTORY_SCHEMA: JsonSchema = {
  type: 'object',
  description: 'Agent trajectory record: run identity, ordered steps and cumulative usage.',
  required: ['schemaVersion', 'runId', 'taskId', 'suite', 'model', 'startedAt', 'steps', 'usage'],
  properties: {
    schemaVersion: { type: 'integer', enum: [1], description: 'Record format version.' },
    runId: { type: 'string' },
    taskId: { type: 'string' },
    suite: { type: 'string' },
    model: { type: 'string' },
    provider: { type: 'string' },
    startedAt: { type: 'string', description: 'ISO-8601 timestamp.' },
    endedAt: { type: 'string', description: 'ISO-8601 timestamp; set on finalize.' },
    ok: { type: 'boolean', description: 'Outcome; set on finalize.' },
    reason: { type: 'string', description: 'Outcome reason; set on finalize.' },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        required: ['index', 'at', 'type'],
        properties: {
          index: { type: 'integer', description: 'Zero-based position in the record.' },
          at: { type: 'string', description: 'ISO-8601 timestamp.' },
          type: {
            type: 'string',
            enum: ['message', 'tool_call', 'tool_result', 'usage', 'error'],
          },
          role: { type: 'string', enum: ['system', 'user', 'assistant', 'tool'] },
          content: { type: 'string' },
          toolName: { type: 'string' },
          // toolInput is `unknown`: any JSON value is allowed.
          toolOutput: { type: 'string' },
          ok: { type: 'boolean' },
          usage: USAGE_SCHEMA,
        },
      },
    },
    usage: USAGE_SCHEMA,
    fingerprint: {
      type: 'object',
      description: 'Reproducibility fields; leaves are strings, finite numbers, or booleans.',
    },
  },
};
