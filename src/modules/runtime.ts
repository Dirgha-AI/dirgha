/**
 * Opt-in governed module runtime for the Dirgha CLI.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { randomUUID } from "node:crypto";
import { canonicalizeJcs, sha256Hex } from "../safety/lokahi-crypto.js";
import type { ToolCall } from "../kernel/types.js";
import type { ActionContextInput } from "../kernel/action-pipeline.js";
import {
  ACTION_EFFECTS,
  REVERSIBILITY_VALUES,
  createModuleHost,
  type ActionEffect,
  type EstimatedSpend,
  type ModuleHost,
  type Reversibility,
} from "./index.js";
import {
  createHttpLokahiBackend,
  type HttpLokahiBackendOptions,
} from "./lokahi/authzen.js";
import {
  createLokahiModule,
  type LokahiBackend,
} from "./lokahi/index.js";
import { createLabModule } from "./lab/index.js";

const DEFAULT_POLICY_PACK = "dirgha-cli-default/1";
const DEFAULT_JURISDICTION = "IN";
const DEFAULT_DATA_CLASS = "internal";
const DEFAULT_PRINCIPAL_ID = "dirgha-cli";
const DEFAULT_EFFECT: ActionEffect = "write";
const DEFAULT_REVERSIBILITY: Reversibility = "irreversible";
const DEFAULT_AGENT_VERSION = "0.0.0-dev";

export interface CliModuleHostOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly sessionId: string;
  readonly agentVersion?: string;
  /** Test seam; production always uses the AuthZEN HTTP backend. */
  readonly backendFactory?: (options: HttpLokahiBackendOptions) => LokahiBackend;
}

export interface CliModuleHostRuntime {
  readonly host: ModuleHost;
  readonly actionContextBuilder: (call: ToolCall) => ActionContextInput;
  readonly shutdown: () => Promise<void>;
}

function isSha256Digest(value: string): boolean {
  return /^sha256:[A-Za-z0-9_-]{16,}$/.test(value);
}

function readConfig(options: CliModuleHostOptions) {
  const env = options.env ?? process.env;
  const required = [
    "DIRGHA_LOKAHI_URL",
    "DIRGHA_LOKAHI_TOKEN",
    "DIRGHA_LOKAHI_ARTIFACT_DIGEST",
    "DIRGHA_LOKAHI_SIGNATURE_REF",
    "DIRGHA_POLICY_DIGEST",
  ] as const;
  const missing = required.filter((name) => {
    const value = env[name];
    return typeof value !== "string" || value.trim().length === 0;
  });
  if (missing.length > 0) {
    throw new Error(
      `Governed modules require non-empty ${missing.join(", ")} when DIRGHA_GOVERNED_MODULES=1`,
    );
  }

  const read = (name: string): string => env[name]!.trim();
  const optional = (name: string, fallback: string): string => {
    const value = env[name];
    if (value === undefined) return fallback;
    if (value.trim().length === 0) {
      throw new Error(`Governed modules require a non-empty ${name} when set`);
    }
    return value.trim();
  };

  const artifactDigest = read("DIRGHA_LOKAHI_ARTIFACT_DIGEST");
  const policyDigest = read("DIRGHA_POLICY_DIGEST");
  if (!isSha256Digest(artifactDigest)) {
    throw new Error("DIRGHA_LOKAHI_ARTIFACT_DIGEST must be a sha256 digest");
  }
  if (!isSha256Digest(policyDigest)) {
    throw new Error("DIRGHA_POLICY_DIGEST must be a sha256 digest");
  }

  const effect = optional("DIRGHA_ACTION_EFFECT", DEFAULT_EFFECT);
  if (!(ACTION_EFFECTS as readonly string[]).includes(effect)) {
    throw new Error(`DIRGHA_ACTION_EFFECT must be one of ${ACTION_EFFECTS.join(", ")}`);
  }
  const reversibility = optional("DIRGHA_REVERSIBILITY", DEFAULT_REVERSIBILITY);
  if (!(REVERSIBILITY_VALUES as readonly string[]).includes(reversibility)) {
    throw new Error(
      `DIRGHA_REVERSIBILITY must be one of ${REVERSIBILITY_VALUES.join(", ")}`,
    );
  }

  const spendFields = [
    "DIRGHA_ESTIMATED_SPEND_AMOUNT_MINOR",
    "DIRGHA_CURRENCY",
    "DIRGHA_SPEND_WINDOW",
  ] as const;
  let estimatedSpend: EstimatedSpend | undefined;
  if (effect === "spend") {
    const missingSpend = spendFields.filter((name) => {
      const value = env[name];
      return typeof value !== "string" || value.trim().length === 0;
    });
    if (missingSpend.length > 0) {
      throw new Error(
        `DIRGHA_ACTION_EFFECT=spend requires non-empty ${missingSpend.join(", ")}`,
      );
    }

    const rawAmount = env["DIRGHA_ESTIMATED_SPEND_AMOUNT_MINOR"]!.trim();
    const amountMinor = Number(rawAmount);
    if (!/^\d+$/.test(rawAmount) || !Number.isSafeInteger(amountMinor)) {
      throw new Error(
        "DIRGHA_ESTIMATED_SPEND_AMOUNT_MINOR must be a non-negative safe integer",
      );
    }
    const currency = env["DIRGHA_CURRENCY"]!.trim();
    if (!/^[A-Z]{3}$/.test(currency)) {
      throw new Error("DIRGHA_CURRENCY must be an ISO-4217 3-letter uppercase code");
    }
    const window = env["DIRGHA_SPEND_WINDOW"]!.trim();
    if (window.length === 0) {
      throw new Error("DIRGHA_SPEND_WINDOW must be a non-empty string");
    }
    estimatedSpend = { amountMinor, currency, window };
  } else if (spendFields.some((name) => env[name] !== undefined)) {
    throw new Error(
      `${spendFields.join(", ")} require DIRGHA_ACTION_EFFECT=spend`,
    );
  }

  const agentVersion = options.agentVersion?.trim() || DEFAULT_AGENT_VERSION;
  if (agentVersion.length === 0) {
    throw new Error("Governed modules require a non-empty CLI agent version");
  }

  return {
    backendOptions: {
      baseUrl: read("DIRGHA_LOKAHI_URL"),
      token: read("DIRGHA_LOKAHI_TOKEN"),
    },
    moduleOptions: {
      artifactDigest,
      signatureRef: read("DIRGHA_LOKAHI_SIGNATURE_REF"),
    },
    contextOptions: {
      policyPack: optional("DIRGHA_POLICY_PACK", DEFAULT_POLICY_PACK),
      policyDigest,
      jurisdiction: optional("DIRGHA_JURISDICTION", DEFAULT_JURISDICTION),
      dataClass: optional("DIRGHA_DATA_CLASS", DEFAULT_DATA_CLASS),
      principalId: optional("DIRGHA_PRINCIPAL_ID", DEFAULT_PRINCIPAL_ID),
      effect: effect as ActionEffect,
      reversibility: reversibility as Reversibility,
      ...(estimatedSpend !== undefined ? { estimatedSpend } : {}),
      agentVersion,
    },
  };
}

/**
 * Create the production CLI module runtime only on explicit opt-in.
 * Configuration and initialization failures never fall back to ungoverned tools.
 */
export async function createCliModuleHost(
  options: CliModuleHostOptions,
): Promise<CliModuleHostRuntime | null> {
  const env = options.env ?? process.env;
  if (env["DIRGHA_GOVERNED_MODULES"] !== "1") return null;

  let config: ReturnType<typeof readConfig>;
  try {
    config = readConfig(options);
  } catch (error) {
    throw new Error(
      `Invalid governed module configuration: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  let backend: LokahiBackend;
  try {
    backend = options.backendFactory
      ? options.backendFactory(config.backendOptions)
      : createHttpLokahiBackend(config.backendOptions);
  } catch (error) {
    throw new Error(
      `Invalid governed module backend configuration: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  const labEnabled = env["DIRGHA_LAB_MODULE"] === "1";
  const host = createModuleHost({
    modules: [
      createLokahiModule({ backend, ...config.moduleOptions }),
      ...(labEnabled ? [createLabModule()] : []),
    ],
    requiredModules: labEnabled ? ["lokahi", "lab"] : ["lokahi"],
  });
  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (): Promise<void> => {
    shutdownPromise ??= host.shutdown().then(() => undefined);
    return shutdownPromise;
  };

  try {
    const initialized = await host.initialize();
    if (!initialized.ok) {
      const details = initialized.failures
        .map((failure) => `${failure.code}: ${failure.message}`)
        .join("; ");
      throw new Error(`Governed module host initialization failed: ${details}`);
    }
  } catch (error) {
    await shutdown();
    throw new Error(
      `Governed module host unavailable: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  const context = config.contextOptions;
  return {
    host,
    shutdown,
    actionContextBuilder: (call: ToolCall): ActionContextInput => ({
      actionId: call.id,
      argumentsDigest: `sha256:${sha256Hex(canonicalizeJcs(call.input))}`,
      arguments: call.input,
      nonce: randomUUID(),
      principal: { id: context.principalId, type: "service" },
      agent: { id: "dirgha-cli", version: context.agentVersion },
      workspace: { id: options.cwd },
      session: { id: options.sessionId, traceId: options.sessionId },
      tool: { id: call.name, version: "1.0.0" },
      target: {
        resource: `workspace:${options.cwd}`,
        jurisdiction: context.jurisdiction,
        dataClass: context.dataClass,
      },
      effect: context.effect,
      reversibility: context.reversibility,
      ...(context.estimatedSpend !== undefined
        ? { estimatedSpend: context.estimatedSpend }
        : {}),
      policy: { pack: context.policyPack, digest: context.policyDigest },
    }),
  };
}
