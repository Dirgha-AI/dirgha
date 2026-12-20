/**
 * Model-aware routing table.
 *
 * Maps a client-requested model id to a `{ provider, model }` target using a
 * configurable table of exact, prefix, and default entries:
 *
 *   - an exact entry wins over any prefix entry;
 *   - among prefix entries the longest matching prefix wins, ties broken by
 *     table order;
 *   - a `default` entry matches any otherwise-unmatched model id;
 *   - when nothing matches, the explicit `unknownModelPolicy` applies:
 *     `"fail"` (the default, fail closed) throws `ModelRoutingError`, while
 *     `"fallback"` routes to the configured named `fallback` target.
 *
 * Malformed tables (missing matcher, duplicate default, empty provider/model,
 * fallback policy without a fallback target) are rejected at parse time so
 * startup fails closed.
 */

export interface ModelRouteTarget {
  provider: string;
  model: string;
}

export type ModelRouteEntry =
  | ({ exact: string } & ModelRouteTarget)
  | ({ prefix: string } & ModelRouteTarget)
  | ({ default: true } & ModelRouteTarget);

export type UnknownModelPolicy = "fail" | "fallback";

export interface ModelRoutingConfig {
  entries: ModelRouteEntry[];
  /** Unknown-model policy; defaults to `"fail"` (fail closed). */
  unknownModelPolicy?: UnknownModelPolicy;
  /** Named fallback target, required when `unknownModelPolicy` is `"fallback"`. */
  fallback?: ModelRouteTarget;
}

export type ModelRouteMatch = "exact" | "prefix" | "default" | "fallback";

export interface ResolvedModelRoute extends ModelRouteTarget {
  requestedModel: string;
  matched: ModelRouteMatch;
}

export type ModelRoutingErrorCode =
  | "invalid_routing_table"
  | "unknown_model"
  | "unknown_provider"
  | "wire_mismatch";

export class ModelRoutingError extends Error {
  readonly code: ModelRoutingErrorCode;
  constructor(code: ModelRoutingErrorCode, message: string) {
    super(message);
    this.name = "ModelRoutingError";
    this.code = code;
  }
}

/** Environment variable carrying the model routing table as JSON. */
export const MODEL_ROUTING_ENV = "DIRGHA_MODEL_ROUTING";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseTarget(raw: Record<string, unknown>, context: string): ModelRouteTarget {
  if (typeof raw.provider !== "string" || raw.provider.trim() === "") {
    throw new ModelRoutingError("invalid_routing_table", `${context} requires a non-empty provider.`);
  }
  if (typeof raw.model !== "string" || raw.model.trim() === "") {
    throw new ModelRoutingError("invalid_routing_table", `${context} requires a non-empty model.`);
  }
  return { provider: raw.provider.trim(), model: raw.model.trim() };
}

function parseEntry(raw: unknown, index: number): ModelRouteEntry {
  if (!isPlainObject(raw)) {
    throw new ModelRoutingError("invalid_routing_table", `Route entry ${index} must be an object.`);
  }
  const matchers = [
    raw.exact !== undefined,
    raw.prefix !== undefined,
    raw.default !== undefined,
  ].filter(Boolean).length;
  if (matchers !== 1) {
    throw new ModelRoutingError(
      "invalid_routing_table",
      `Route entry ${index} must have exactly one of 'exact', 'prefix', or 'default'.`,
    );
  }
  const target = parseTarget(raw, `Route entry ${index}`);
  if (raw.exact !== undefined) {
    if (typeof raw.exact !== "string" || raw.exact.trim() === "") {
      throw new ModelRoutingError("invalid_routing_table", `Route entry ${index} has an invalid 'exact' model.`);
    }
    return { exact: raw.exact.trim(), ...target };
  }
  if (raw.prefix !== undefined) {
    if (typeof raw.prefix !== "string" || raw.prefix.trim() === "") {
      throw new ModelRoutingError("invalid_routing_table", `Route entry ${index} has an invalid 'prefix'.`);
    }
    return { prefix: raw.prefix.trim(), ...target };
  }
  if (raw.default !== true) {
    throw new ModelRoutingError("invalid_routing_table", `Route entry ${index} 'default' must be true.`);
  }
  return { default: true, ...target };
}

/** Validates and normalises a model routing table configuration. */
export function parseModelRoutingConfig(raw: unknown): ModelRoutingConfig {
  if (!isPlainObject(raw)) {
    throw new ModelRoutingError("invalid_routing_table", `${MODEL_ROUTING_ENV}: expected an object.`);
  }
  if (!Array.isArray(raw.entries) || raw.entries.length === 0) {
    throw new ModelRoutingError("invalid_routing_table", `${MODEL_ROUTING_ENV}: 'entries' must be a non-empty array.`);
  }
  const entries = raw.entries.map((entry, index) => parseEntry(entry, index));
  const defaults = entries.filter((entry) => "default" in entry);
  if (defaults.length > 1) {
    throw new ModelRoutingError("invalid_routing_table", `${MODEL_ROUTING_ENV}: at most one default entry is allowed.`);
  }
  let unknownModelPolicy: UnknownModelPolicy = "fail";
  if (raw.unknownModelPolicy !== undefined) {
    if (raw.unknownModelPolicy !== "fail" && raw.unknownModelPolicy !== "fallback") {
      throw new ModelRoutingError(
        "invalid_routing_table",
        `${MODEL_ROUTING_ENV}: unknownModelPolicy must be 'fail' or 'fallback'.`,
      );
    }
    unknownModelPolicy = raw.unknownModelPolicy;
  }
  let fallback: ModelRouteTarget | undefined;
  if (raw.fallback !== undefined) {
    if (!isPlainObject(raw.fallback)) {
      throw new ModelRoutingError("invalid_routing_table", `${MODEL_ROUTING_ENV}: 'fallback' must be an object.`);
    }
    fallback = parseTarget(raw.fallback, `${MODEL_ROUTING_ENV}: fallback`);
  }
  if (unknownModelPolicy === "fallback" && !fallback) {
    throw new ModelRoutingError(
      "invalid_routing_table",
      `${MODEL_ROUTING_ENV}: unknownModelPolicy 'fallback' requires a fallback target.`,
    );
  }
  if (unknownModelPolicy === "fail" && fallback) {
    throw new ModelRoutingError(
      "invalid_routing_table",
      `${MODEL_ROUTING_ENV}: a fallback target requires unknownModelPolicy 'fallback'.`,
    );
  }
  return {
    entries,
    unknownModelPolicy,
    ...(fallback ? { fallback } : {}),
  };
}

/** Parses a model routing table from the environment; throws on malformed JSON/config. */
export function modelRoutingFromEnv(env: NodeJS.ProcessEnv = process.env): ModelRoutingConfig | undefined {
  const raw = env[MODEL_ROUTING_ENV];
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${MODEL_ROUTING_ENV} is not valid JSON`);
  }
  return parseModelRoutingConfig(parsed);
}

/**
 * Verifies every provider referenced by the routing table exists and, when
 * `wire` is provided, serves the same wire format (fail closed at startup).
 */
export function validateModelRoutingProviders(
  config: ModelRoutingConfig,
  providers: Record<string, { wire: "anthropic" | "openai" }>,
  wire?: "anthropic" | "openai",
): void {
  const targets: ModelRouteTarget[] = [...config.entries];
  if (config.fallback) targets.push(config.fallback);
  for (const target of targets) {
    const provider = providers[target.provider];
    if (!provider) {
      throw new ModelRoutingError(
        "unknown_provider",
        `Model routing references unknown provider '${target.provider}'.`,
      );
    }
    if (wire && provider.wire !== wire) {
      throw new ModelRoutingError(
        "wire_mismatch",
        `Model routing target provider '${target.provider}' serves the ${provider.wire} wire, not ${wire}.`,
      );
    }
  }
}

/** Resolves a requested model id to a provider/model target. */
export function resolveModelRoute(
  config: ModelRoutingConfig,
  requestedModel: string,
): ResolvedModelRoute {
  const model = typeof requestedModel === "string" ? requestedModel.trim() : "";

  if (model) {
    for (const entry of config.entries) {
      if ("exact" in entry && entry.exact === model) {
        return { requestedModel: model, provider: entry.provider, model: entry.model, matched: "exact" };
      }
    }
    let bestPrefix: ({ prefix: string } & ModelRouteTarget) | undefined;
    for (const entry of config.entries) {
      if (!("prefix" in entry)) continue;
      if (!model.startsWith(entry.prefix)) continue;
      if (!bestPrefix || entry.prefix.length > bestPrefix.prefix.length) bestPrefix = entry;
    }
    if (bestPrefix) {
      return {
        requestedModel: model,
        provider: bestPrefix.provider,
        model: bestPrefix.model,
        matched: "prefix",
      };
    }
    for (const entry of config.entries) {
      if ("default" in entry) {
        return { requestedModel: model, provider: entry.provider, model: entry.model, matched: "default" };
      }
    }
  }

  const policy = config.unknownModelPolicy ?? "fail";
  if (policy === "fallback" && config.fallback) {
    return {
      requestedModel: model || "unknown",
      provider: config.fallback.provider,
      model: config.fallback.model,
      matched: "fallback",
    };
  }
  throw new ModelRoutingError(
    "unknown_model",
    `Model '${model || "unknown"}' has no route and the unknown-model policy is fail-closed.`,
  );
}
