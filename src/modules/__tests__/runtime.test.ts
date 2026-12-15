/**
 * Offline tests for opt-in CLI governed-module activation.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolCall } from "../../kernel/types.js";
import { ModuleHost } from "../index.js";
import type { LokahiBackend } from "../lokahi/index.js";
import { createCliModuleHost } from "../runtime.js";
import { canonicalizeJcs, sha256Hex } from "../../safety/lokahi-crypto.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const REQUIRED_ENV: Record<string, string> = {
  DIRGHA_GOVERNED_MODULES: "1",
  DIRGHA_LOKAHI_URL: "https://lokahi.example.test",
  DIRGHA_LOKAHI_TOKEN: "test-token-not-a-secret",
  DIRGHA_LOKAHI_ARTIFACT_DIGEST: DIGEST,
  DIRGHA_LOKAHI_SIGNATURE_REF: "test-signing-key",
  DIRGHA_POLICY_DIGEST: DIGEST,
};
const SPEND_ENV: Record<string, string> = {
  ...REQUIRED_ENV,
  DIRGHA_ACTION_EFFECT: "spend",
  DIRGHA_ESTIMATED_SPEND_AMOUNT_MINOR: "1250",
  DIRGHA_CURRENCY: "USD",
  DIRGHA_SPEND_WINDOW: "per-action",
};

function healthyBackend(): LokahiBackend {
  return {
    health: vi.fn(async () => ({ healthy: true })),
    evaluate: vi.fn(async () => ({
      decision: true,
      context: { action_digest: DIGEST },
    })),
  };
}

function runtimeOptions(
  env: Record<string, string | undefined> = REQUIRED_ENV,
  backendFactory = () => healthyBackend(),
) {
  return {
    env,
    cwd: "/workspace/project",
    sessionId: "ses_cli_test",
    agentVersion: "9.8.7-test",
    backendFactory,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createCliModuleHost opt-in and configuration", () => {
  it.each([undefined, "", "0", "true", "01", " 1 "])(
    "returns null unless DIRGHA_GOVERNED_MODULES is exactly 1 (%s)",
    async (value) => {
      const backendFactory = vi.fn(() => healthyBackend());
      const result = await createCliModuleHost(runtimeOptions({
        ...REQUIRED_ENV,
        DIRGHA_GOVERNED_MODULES: value,
      }, backendFactory));
      expect(result).toBeNull();
      expect(backendFactory).not.toHaveBeenCalled();
    },
  );

  it.each([
    "DIRGHA_LOKAHI_URL",
    "DIRGHA_LOKAHI_TOKEN",
    "DIRGHA_LOKAHI_ARTIFACT_DIGEST",
    "DIRGHA_LOKAHI_SIGNATURE_REF",
    "DIRGHA_POLICY_DIGEST",
  ])("fails closed before backend creation when %s is missing", async (name) => {
    const env = { ...REQUIRED_ENV };
    delete env[name];
    const backendFactory = vi.fn(() => healthyBackend());
    await expect(createCliModuleHost(runtimeOptions(env, backendFactory)))
      .rejects.toThrow(new RegExp(`Invalid governed module configuration:.*${name}`));
    expect(backendFactory).not.toHaveBeenCalled();
  });

  it.each([
    ["DIRGHA_LOKAHI_ARTIFACT_DIGEST", "not-a-digest"],
    ["DIRGHA_POLICY_DIGEST", "sha256:short"],
    ["DIRGHA_ACTION_EFFECT", "unknown"],
    ["DIRGHA_REVERSIBILITY", "unknown"],
    ["DIRGHA_POLICY_PACK", "   "],
    ["DIRGHA_JURISDICTION", ""],
    ["DIRGHA_DATA_CLASS", " "],
    ["DIRGHA_PRINCIPAL_ID", ""],
  ])("rejects invalid %s configuration", async (name, value) => {
    const backendFactory = vi.fn(() => healthyBackend());
    await expect(createCliModuleHost(runtimeOptions({
      ...REQUIRED_ENV,
      [name]: value,
    }, backendFactory))).rejects.toThrow(name);
    expect(backendFactory).not.toHaveBeenCalled();
  });

  it.each([
    "DIRGHA_ESTIMATED_SPEND_AMOUNT_MINOR",
    "DIRGHA_CURRENCY",
    "DIRGHA_SPEND_WINDOW",
  ])("requires %s when the action effect is spend", async (name) => {
    const env = { ...SPEND_ENV };
    delete env[name];
    const backendFactory = vi.fn(() => healthyBackend());
    await expect(createCliModuleHost(runtimeOptions(env, backendFactory)))
      .rejects.toThrow(new RegExp(`Invalid governed module configuration:.*spend requires.*${name}`));
    expect(backendFactory).not.toHaveBeenCalled();
  });

  it.each(["-1", "1.5", "abc", "", "9007199254740992"])(
    "rejects invalid spend amount %s",
    async (value) => {
      const backendFactory = vi.fn(() => healthyBackend());
      await expect(createCliModuleHost(runtimeOptions({
        ...SPEND_ENV,
        DIRGHA_ESTIMATED_SPEND_AMOUNT_MINOR: value,
      }, backendFactory))).rejects.toThrow(/DIRGHA_ESTIMATED_SPEND_AMOUNT_MINOR/);
      expect(backendFactory).not.toHaveBeenCalled();
    },
  );

  it.each(["US", "USD1", "usd", ""])("rejects invalid currency %s", async (value) => {
    const backendFactory = vi.fn(() => healthyBackend());
    await expect(createCliModuleHost(runtimeOptions({
      ...SPEND_ENV,
      DIRGHA_CURRENCY: value,
    }, backendFactory))).rejects.toThrow(/DIRGHA_CURRENCY/);
    expect(backendFactory).not.toHaveBeenCalled();
  });

  it("rejects an empty spend window", async () => {
    const backendFactory = vi.fn(() => healthyBackend());
    await expect(createCliModuleHost(runtimeOptions({
      ...SPEND_ENV,
      DIRGHA_SPEND_WINDOW: "   ",
    }, backendFactory))).rejects.toThrow(/DIRGHA_SPEND_WINDOW/);
    expect(backendFactory).not.toHaveBeenCalled();
  });

  it.each([
    "DIRGHA_ESTIMATED_SPEND_AMOUNT_MINOR",
    "DIRGHA_CURRENCY",
    "DIRGHA_SPEND_WINDOW",
  ])("rejects %s when the action effect is not spend", async (name) => {
    const backendFactory = vi.fn(() => healthyBackend());
    await expect(createCliModuleHost(runtimeOptions({
      ...SPEND_ENV,
      DIRGHA_ACTION_EFFECT: "write",
    }, backendFactory))).rejects.toThrow(
      new RegExp(`Invalid governed module configuration:.*${name}.*require DIRGHA_ACTION_EFFECT=spend`),
    );
    expect(backendFactory).not.toHaveBeenCalled();
  });

  it("rejects an invalid production backend URL without making a request", async () => {
    await expect(createCliModuleHost({
      ...runtimeOptions({
        ...REQUIRED_ENV,
        DIRGHA_LOKAHI_URL: "http://remote.example.test",
      }),
      backendFactory: undefined,
    })).rejects.toThrow(/Invalid governed module backend configuration:.*loopback/);
  });
});

describe("createCliModuleHost lifecycle", () => {
  it("initializes the Lokahi module and returns its host and builder", async () => {
    const backend = healthyBackend();
    const backendFactory = vi.fn(() => backend);
    const runtime = await createCliModuleHost(runtimeOptions(REQUIRED_ENV, backendFactory));
    expect(runtime).not.toBeNull();
    expect(backendFactory).toHaveBeenCalledWith({
      baseUrl: REQUIRED_ENV["DIRGHA_LOKAHI_URL"],
      token: REQUIRED_ENV["DIRGHA_LOKAHI_TOKEN"],
    });
    expect(backend.health).toHaveBeenCalledTimes(1);
    expect(runtime!.host.listModules()).toHaveLength(1);
    expect(runtime!.host.listModules()[0]).toMatchObject({
      name: "lokahi",
      artifact: {
        digest: REQUIRED_ENV["DIRGHA_LOKAHI_ARTIFACT_DIGEST"],
        signatureRef: REQUIRED_ENV["DIRGHA_LOKAHI_SIGNATURE_REF"],
      },
    });
    await runtime!.shutdown();
  });

  it("shuts down and throws when initialization reports unhealthy", async () => {
    const shutdown = vi.spyOn(ModuleHost.prototype, "shutdown");
    const backend: LokahiBackend = {
      health: async () => ({ healthy: false, message: "PDP unavailable" }),
      evaluate: async () => ({ decision: false, context: {} }),
    };
    await expect(createCliModuleHost(runtimeOptions(REQUIRED_ENV, () => backend)))
      .rejects.toThrow(/Governed module host unavailable:.*MODULE_UNHEALTHY/);
    expect(shutdown).toHaveBeenCalledTimes(1);
  });

  it("shuts down and preserves the error when initialization throws", async () => {
    const shutdown = vi.spyOn(ModuleHost.prototype, "shutdown");
    const backend: LokahiBackend = {
      health: async () => { throw new Error("health transport failed"); },
      evaluate: async () => ({ decision: false, context: {} }),
    };
    await expect(createCliModuleHost(runtimeOptions(REQUIRED_ENV, () => backend)))
      .rejects.toThrow(/Governed module host unavailable:.*MODULE_THREW/);
    expect(shutdown).toHaveBeenCalledTimes(1);
  });

  it("shuts down the underlying host exactly once across concurrent and later calls", async () => {
    const runtime = await createCliModuleHost(runtimeOptions());
    const shutdown = vi.spyOn(runtime!.host, "shutdown");
    await Promise.all([runtime!.shutdown(), runtime!.shutdown()]);
    await runtime!.shutdown();
    expect(shutdown).toHaveBeenCalledTimes(1);
  });
});

describe("CLI action context construction", () => {
  it("preserves exact call fields and configured policy metadata", async () => {
    const runtime = await createCliModuleHost(runtimeOptions({
      ...REQUIRED_ENV,
      DIRGHA_POLICY_PACK: "cli-policy/2",
      DIRGHA_JURISDICTION: "US",
      DIRGHA_DATA_CLASS: "confidential",
      DIRGHA_PRINCIPAL_ID: "principal_cli",
      DIRGHA_ACTION_EFFECT: "communicate",
      DIRGHA_REVERSIBILITY: "compensable",
    }));
    const input = { command: "echo hello", nested: { values: [1, true, null] } };
    const call: ToolCall = { id: "call_123", name: "shell", input };
    const context = runtime!.actionContextBuilder(call);
    expect(context).toMatchObject({
      actionId: call.id,
      argumentsDigest: `sha256:${sha256Hex(canonicalizeJcs(input))}`,
      arguments: input,
      principal: { id: "principal_cli", type: "service" },
      agent: { id: "dirgha-cli", version: "9.8.7-test" },
      workspace: { id: "/workspace/project" },
      session: { id: "ses_cli_test", traceId: "ses_cli_test" },
      tool: { id: "shell", version: "1.0.0" },
      target: {
        resource: "workspace:/workspace/project",
        jurisdiction: "US",
        dataClass: "confidential",
      },
      effect: "communicate",
      reversibility: "compensable",
      policy: { pack: "cli-policy/2", digest: DIGEST },
    });
    expect(context.arguments).toBe(input);
    expect(context.nonce).toMatch(/^[0-9a-f-]{36}$/);
    await runtime!.shutdown();
  });

  it("includes a validated estimatedSpend for spend actions", async () => {
    const runtime = await createCliModuleHost(runtimeOptions(SPEND_ENV));
    const context = runtime!.actionContextBuilder({ id: "call_spend", name: "payment", input: {} });
    expect(context).toMatchObject({
      effect: "spend",
      estimatedSpend: {
        amountMinor: 1250,
        currency: "USD",
        window: "per-action",
      },
    });
    await runtime!.shutdown();
  });

  it("accepts a zero spend amount", async () => {
    const runtime = await createCliModuleHost(runtimeOptions({
      ...SPEND_ENV,
      DIRGHA_ESTIMATED_SPEND_AMOUNT_MINOR: "0",
    }));
    expect(runtime!.actionContextBuilder({ id: "call_zero", name: "payment", input: {} }))
      .toMatchObject({ estimatedSpend: { amountMinor: 0 } });
    await runtime!.shutdown();
  });

  it("uses conservative defaults for optional policy context", async () => {
    const runtime = await createCliModuleHost(runtimeOptions());
    const context = runtime!.actionContextBuilder({ id: "call_1", name: "fs_write", input: {} });
    expect(context).toMatchObject({
      principal: { id: "dirgha-cli" },
      target: { jurisdiction: "IN", dataClass: "internal" },
      effect: "write",
      reversibility: "irreversible",
      policy: { pack: "dirgha-cli-default/1", digest: DIGEST },
    });
    expect(context).not.toHaveProperty("estimatedSpend");
    await runtime!.shutdown();
  });

  it("registers the lab module only when explicitly enabled", async () => {
    const runtime = await createCliModuleHost(runtimeOptions({
      ...REQUIRED_ENV,
      DIRGHA_LAB_MODULE: "1",
    }, () => ({
      health: async () => ({ healthy: true }),
      evaluate: async () => ({
        decision: false,
        context: { approval_status: "required", reasons: ["approval required"] },
      }),
    })));
    const context = {
      schema: "dirgha.action-context/1" as const,
      timestamp: "2026-12-15T00:00:00Z",
      ...runtime!.actionContextBuilder({
        id: "call_lab",
        name: "lab.execute",
        input: {
          workcell_id: "cell-1",
          protocol_sha256: "b".repeat(64),
          instrument_id: "reader-1",
          sample_ids: ["sample-1"],
          approval_ref: "approval-1",
        },
      }),
      tool: { id: "lab.execute", version: "0.1.0" },
      effect: "physical" as const,
      reversibility: "irreversible" as const,
      approvals: [],
    };
    const result = await runtime!.host.beforeAction(context);
    expect(result.decision, JSON.stringify(result)).toBe("ESCALATE");
    await runtime!.shutdown();
  });
});
