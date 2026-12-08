/**
 * Offline integration tests for the optional governed tool-executor path.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolCall, ToolResult } from "../../kernel/types.js";
import type { ActionContextInput } from "../../kernel/action-pipeline.js";
import { canonicalizeJcs, sha256Hex } from "../../safety/lokahi-crypto.js";
import {
  createModuleHost,
  type ActionContext,
  type DirghaModule,
  type ModuleHost,
  type ModuleManifest,
} from "../../modules/index.js";
import { createToolExecutor, type ToolExecutorOptions } from "../exec.js";
import type { PermissionEngine } from "../permission.js";
import {
  createToolRegistry,
  type Tool,
  type ToolContext,
} from "../registry.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const WRONG_ARGUMENTS_DIGEST = `sha256:${"f".repeat(64)}`;
const hosts: ModuleHost[] = [];

function inputDigest(input: unknown): string {
  return `sha256:${sha256Hex(canonicalizeJcs(input))}`;
}

function makeManifest(): ModuleManifest {
  return {
    name: "policy",
    version: "1.0.0",
    apiVersion: 1,
    capabilities: ["policy.evaluate"],
    decisionOwnership: ["policy.evaluate"],
    licenses: ["Apache-2.0"],
    platforms: ["test"],
    isolation: "in-process",
    resources: {
      maxRssMb: 32,
      startupBudgetMs: 1_000,
      decisionBudgetP95Ms: 10,
    },
    artifact: {
      digest: DIGEST,
      signatureRef: "test-signing-key",
    },
  };
}

function makeActionInput(call: ToolCall): ActionContextInput {
  return {
    actionId: call.id,
    argumentsDigest: DIGEST,
    nonce: "test-nonce",
    principal: { id: "user-test", type: "human" },
    agent: { id: "agent-test", version: "2.1.7" },
    workspace: { id: "workspace-test", profile: "enterprise" },
    session: { id: "session-test", traceId: "trace-test" },
    tool: { id: call.name, version: "1.0.0" },
    target: {
      resource: "workspace:test",
      jurisdiction: "IN",
      dataClass: "internal",
    },
    effect: "read",
    reversibility: "reversible",
    policy: { pack: "test-policy/1", digest: DIGEST },
  };
}

function makeTool(result: ToolResult): { tool: Tool; execute: ReturnType<typeof vi.fn> } {
  const execute = vi.fn(async (_input: unknown, _ctx: ToolContext) => result);
  const tool: Tool = {
    name: "probe",
    description: "records governed execution",
    inputSchema: { type: "object", properties: {} },
    execute,
  };
  return { tool, execute };
}

function permissivePermission(): PermissionEngine {
  return {
    check: () => ({ allowed: true, reason: "test allow", requiresApproval: false }),
  };
}

function executorOptions(
  tool: Tool,
  overrides: Partial<ToolExecutorOptions> = {},
): ToolExecutorOptions {
  return {
    registry: createToolRegistry([tool]),
    cwd: "/test/workspace",
    env: {},
    sessionId: "session-test",
    permission: permissivePermission(),
    ...overrides,
  };
}

async function makeHost(
  decision: "ALLOW" | "DENY" | "INDETERMINATE" | "ESCALATE",
  afterAction?: DirghaModule["afterAction"],
): Promise<{ host: ModuleHost; beforeAction: ReturnType<typeof vi.fn> }> {
  const beforeAction = vi.fn(async (_context: ActionContext) => ({ decision }));
  const host = createModuleHost({
    modules: [{
      manifest: () => makeManifest(),
      init: async () => ({ healthy: true }),
      beforeAction,
      ...(afterAction !== undefined ? { afterAction } : {}),
    }],
  });
  hosts.push(host);
  expect((await host.initialize()).ok).toBe(true);
  return { host, beforeAction };
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.shutdown()));
});

describe("createToolExecutor governed actions", () => {
  const call: ToolCall = {
    id: "call-1",
    name: "probe",
    input: { path: "README.md" },
  };

  it("requires an action context builder when a module host is supplied", async () => {
    const { host } = await makeHost("ALLOW");
    const { tool } = makeTool({ content: "ok", isError: false });

    expect(() => createToolExecutor(executorOptions(tool, { moduleHost: host })))
      .toThrow(/moduleHost requires an actionContextBuilder/);
  });

  it("builds the effective call, executes ALLOW once, and preserves ToolResult metadata", async () => {
    const afterAction = vi.fn(async () => ({ evidenceRefs: [] }));
    const { host, beforeAction } = await makeHost("ALLOW", afterAction);
    const builder = vi.fn((effectiveCall: ToolCall) => makeActionInput(effectiveCall));
    const { tool, execute } = makeTool({
      content: "ok",
      isError: false,
      data: { answer: 42 },
      metadata: { tool: "probe" },
    });
    const executor = createToolExecutor(executorOptions(tool, {
      moduleHost: host,
      actionContextBuilder: builder,
    }));

    const result = await executor.execute(call, new AbortController().signal);

    expect(builder).toHaveBeenCalledTimes(1);
    expect(builder).toHaveBeenCalledWith(call);
    expect(beforeAction).toHaveBeenCalledTimes(1);
    expect(beforeAction.mock.calls[0]?.[0]).toMatchObject({
      schema: "dirgha.action-context/1",
      actionId: call.id,
      argumentsDigest: inputDigest(call.input),
      tool: { id: call.name },
      approvals: [],
    });
    expect(Object.isFrozen(beforeAction.mock.calls[0]?.[0])).toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(call.input, expect.objectContaining({
      cwd: "/test/workspace",
      sessionId: "session-test",
    }));
    expect(afterAction).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      ok: true,
      isError: false,
      content: "ok",
      value: { answer: 42 },
      data: { answer: 42 },
      metadata: {
        tool: "probe",
        decision: "ALLOW",
        reasonCode: "MODULES_ALLOW",
        actionDigest: expect.stringMatching(/^sha256:/),
        receiptInputs: {
          actionId: call.id,
          decision: "ALLOW",
          approvals: [],
        },
      },
    });
  });

  it("changes the host-visible argumentsDigest when call.input changes", async () => {
    const { host, beforeAction } = await makeHost("ALLOW");
    const { tool, execute } = makeTool({ content: "ok", isError: false });
    const executor = createToolExecutor(executorOptions(tool, {
      moduleHost: host,
      actionContextBuilder: (effectiveCall) => makeActionInput(effectiveCall),
    }));
    const firstCall: ToolCall = { ...call, input: { path: "README.md" } };
    const secondCall: ToolCall = { ...call, id: "call-2", input: { path: "CHANGED.md" } };

    await executor.execute(firstCall, new AbortController().signal);
    await executor.execute(secondCall, new AbortController().signal);

    const firstContext = beforeAction.mock.calls[0]?.[0] as ActionContext;
    const secondContext = beforeAction.mock.calls[1]?.[0] as ActionContext;
    expect(firstContext.argumentsDigest).toBe(inputDigest(firstCall.input));
    expect(secondContext.argumentsDigest).toBe(inputDigest(secondCall.input));
    expect(firstContext.argumentsDigest).not.toBe(secondContext.argumentsDigest);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("overrides a builder-provided wrong argumentsDigest with the computed input digest", async () => {
    const { host, beforeAction } = await makeHost("ALLOW");
    const { tool, execute } = makeTool({ content: "ok", isError: false });
    const builder = vi.fn((effectiveCall: ToolCall) => ({
      ...makeActionInput(effectiveCall),
      argumentsDigest: WRONG_ARGUMENTS_DIGEST,
    }));
    const executor = createToolExecutor(executorOptions(tool, {
      moduleHost: host,
      actionContextBuilder: builder,
    }));

    const result = await executor.execute(call, new AbortController().signal);

    const hostContext = beforeAction.mock.calls[0]?.[0] as ActionContext;
    expect(WRONG_ARGUMENTS_DIGEST).not.toBe(inputDigest(call.input));
    expect(hostContext.argumentsDigest).toBe(inputDigest(call.input));
    expect(hostContext.argumentsDigest).not.toBe(WRONG_ARGUMENTS_DIGEST);
    expect(execute).toHaveBeenCalledWith(call.input, expect.any(Object));
    expect(result.isError).toBe(false);
  });

  it("injects exact call.input into host arguments when the builder omits them", async () => {
    const { host, beforeAction } = await makeHost("ALLOW");
    const { tool } = makeTool({ content: "ok", isError: false });
    const builder = vi.fn((effectiveCall: ToolCall) => makeActionInput(effectiveCall));
    const executor = createToolExecutor(executorOptions(tool, {
      moduleHost: host,
      actionContextBuilder: builder,
    }));

    await executor.execute(call, new AbortController().signal);

    const hostContext = beforeAction.mock.calls[0]?.[0] as ActionContext;
    expect(builder.mock.results[0]?.value).not.toHaveProperty("arguments");
    expect(hostContext.arguments).toEqual(call.input);
  });

  it("overrides builder-provided arguments with exact call.input", async () => {
    const { host, beforeAction } = await makeHost("ALLOW");
    const { tool, execute } = makeTool({ content: "ok", isError: false });
    const spoofedArguments = { path: "spoofed.md" };
    const builder = vi.fn((effectiveCall: ToolCall) => ({
      ...makeActionInput(effectiveCall),
      arguments: spoofedArguments,
    }));
    const executor = createToolExecutor(executorOptions(tool, {
      moduleHost: host,
      actionContextBuilder: builder,
    }));

    await executor.execute(call, new AbortController().signal);

    const hostContext = beforeAction.mock.calls[0]?.[0] as ActionContext;
    expect(hostContext.arguments).toEqual(call.input);
    expect(hostContext.arguments).not.toEqual(spoofedArguments);
    expect(execute).toHaveBeenCalledWith(call.input, expect.any(Object));
  });

  it.each(["DENY", "INDETERMINATE", "ESCALATE"] as const)(
    "refuses %s without invoking the tool or afterAction",
    async (decision) => {
      const afterAction = vi.fn(async () => ({ evidenceRefs: [] }));
      const { host, beforeAction } = await makeHost(decision, afterAction);
      const { tool, execute } = makeTool({ content: "ok", isError: false });
      const executor = createToolExecutor(executorOptions(tool, {
        moduleHost: host,
        actionContextBuilder: (effectiveCall) => makeActionInput(effectiveCall),
      }));

      const result = await executor.execute(call, new AbortController().signal);

      expect(result.isError).toBe(true);
      expect(result.error?.kind).toBe(decision === "INDETERMINATE" ? "internal" : "permission");
      expect(result.metadata).toMatchObject({
        decision,
        reasonCode: decision === "ESCALATE" ? "APPROVAL_REQUIRED" : `MODULES_${decision}`,
      });
      expect(beforeAction).toHaveBeenCalledTimes(1);
      expect(execute).not.toHaveBeenCalled();
      expect(afterAction).not.toHaveBeenCalled();
    },
  );

  it("does not treat legacy permissionApproved as module approval for ESCALATE", async () => {
    const { host, beforeAction } = await makeHost("ESCALATE");
    const { tool, execute } = makeTool({ content: "ok", isError: false });
    const permission: PermissionEngine = {
      check: () => ({ allowed: true, reason: "legacy approval", requiresApproval: true }),
      checkCall: () => ({ allowed: true, reason: "legacy approval", requiresApproval: true }),
    };
    const executor = createToolExecutor(executorOptions(tool, {
      permission,
      moduleHost: host,
      actionContextBuilder: (effectiveCall) => makeActionInput(effectiveCall),
    }));

    const result = await executor.execute(
      call,
      new AbortController().signal,
      { permissionApproved: true },
    );

    expect(result.isError).toBe(true);
    expect(result.metadata).toMatchObject({
      decision: "ESCALATE",
      reasonCode: "APPROVAL_REQUIRED",
    });
    expect(beforeAction).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
  });

  it("returns a validation error before host evaluation when the builder context is invalid", async () => {
    const { host, beforeAction } = await makeHost("ALLOW");
    const { tool, execute } = makeTool({ content: "ok", isError: false });
    const executor = createToolExecutor(executorOptions(tool, {
      moduleHost: host,
      actionContextBuilder: (effectiveCall) => ({
        ...makeActionInput(effectiveCall),
        principal: { id: "" },
      }),
    }));

    const result = await executor.execute(call, new AbortController().signal);

    expect(result.isError).toBe(true);
    expect(result.error?.kind).toBe("malformed_input");
    expect(result.content).toContain("Invalid action context");
    expect(beforeAction).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("runs afterAction once and exposes evidence failures without changing success", async () => {
    const afterAction = vi.fn(async () => {
      throw new Error("evidence sink unavailable");
    });
    const { host } = await makeHost("ALLOW", afterAction);
    const { tool, execute } = makeTool({ content: "ok", isError: false });
    const executor = createToolExecutor(executorOptions(tool, {
      moduleHost: host,
      actionContextBuilder: (effectiveCall) => makeActionInput(effectiveCall),
    }));

    const result = await executor.execute(call, new AbortController().signal);

    expect(execute).toHaveBeenCalledTimes(1);
    expect(afterAction).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      ok: true,
      isError: false,
      content: "ok",
      metadata: {
        decision: "ALLOW",
        reasonCode: "MODULES_ALLOW",
        receiptInputs: { decision: "ALLOW" },
      },
    });
    expect(result.metadata?.afterActionFailures).toEqual([
      expect.objectContaining({ code: "MODULE_THREW", operation: "afterAction" }),
    ]);
  });

  it("keeps the no-host path unchanged and does not invoke a stray builder", async () => {
    const builder = vi.fn((effectiveCall: ToolCall) => makeActionInput(effectiveCall));
    const { tool, execute } = makeTool({
      content: "legacy",
      isError: false,
      data: { value: 7 },
      metadata: { legacy: true },
      durationMs: 7,
    });
    const executor = createToolExecutor(executorOptions(tool, {
      actionContextBuilder: builder,
    }));

    const result = await executor.execute(call, new AbortController().signal);

    expect(result).toEqual({
      ok: true,
      isError: false,
      content: "legacy",
      value: { value: 7 },
      data: { value: 7 },
      metadata: { legacy: true },
      durationMs: 7,
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(builder).not.toHaveBeenCalled();
  });
});
