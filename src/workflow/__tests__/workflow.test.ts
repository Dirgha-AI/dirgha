/**
 * Typed workflow/step contract tests (MO1): deterministic order, golden
 * trace, memoization, retry, timeout, approval hooks and runtime validation.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import {
  StepApprovalDeniedError,
  StepApprovalRequiredError,
  StepOutputValidationError,
  StepTimeoutError,
  UnsupportedCheckpointVersionError,
  CheckpointIntegrityError,
  WorkflowValidationError,
  computeStepMemoKey,
  executeWorkflow,
  type StepDefinition,
  type WorkflowDefinition,
} from "../index.js";

const FIXED_NOW = () => "2026-12-19T00:00:00.000Z";

function arithmeticWorkflow(calls: string[] = []): WorkflowDefinition {
  return {
    id: "arithmetic",
    version: "1.0.0",
    steps: [
      {
        id: "load",
        inputs: { value: { type: "number" } },
        outputs: { value: { type: "number" } },
        run: (input) => {
          calls.push("load");
          return { value: input.value as number };
        },
      },
      {
        id: "double",
        dependsOn: ["load"],
        inputs: { value: { type: "number" } },
        outputs: { value: { type: "number" } },
        input: ({ outputs }) => ({ value: outputs.load.value }),
        run: (input) => {
          calls.push("double");
          return { value: (input.value as number) * 2 };
        },
      },
      {
        id: "add",
        dependsOn: ["load", "double"],
        inputs: { value: { type: "number" } },
        outputs: { value: { type: "number" } },
        input: ({ outputs }) => ({ value: (outputs.load.value as number) + (outputs.double.value as number) }),
        run: (input) => {
          calls.push("add");
          return { value: input.value as number };
        },
      },
      {
        id: "format",
        dependsOn: ["add"],
        inputs: { value: { type: "number" } },
        outputs: { text: { type: "string" } },
        input: ({ outputs }) => ({ value: outputs.add.value }),
        run: (input) => {
          calls.push("format");
          return { text: `result=${input.value as number}` };
        },
      },
    ],
  };
}

describe("typed workflow contract", () => {
  it("executes in deterministic topological order and matches the golden trace", async () => {
    const workflow = arithmeticWorkflow();
    const result = await executeWorkflow(workflow, {
      input: { value: 2 },
      now: FIXED_NOW,
    });

    expect(result.status).toBe("completed");
    expect(result.executedSteps).toEqual(["load", "double", "add", "format"]);
    expect(result.memoizedSteps).toEqual([]);
    expect(result.outputs).toEqual({
      load: { value: 2 },
      double: { value: 4 },
      add: { value: 6 },
      format: { text: "result=6" },
    });

    // Golden memo keys are pinned literals (sha256 over canonical material).
    const loadKey = "memo:sha256:8a2d8d7df080ebe6233aeb07c54c4eccc1e0b40ee9a89a805f35a04776c46a68";
    const doubleKey = "memo:sha256:d9074a11354a3c3952a8b839cc3c92709114d572a639006ea4dfcaf65641e311";
    const addKey = "memo:sha256:7f6b242ea9c45e7ecd77c3c51a752532a814a9689be020c48d8b67fa882cf9f3";
    const formatKey = "memo:sha256:7810e2870ab97d1414710877976d31d90a6d8792371500c7f769f1c9e302270d";

    expect(result.trace).toEqual([
      { seq: 1, type: "workflow_started", workflowId: "arithmetic", workflowVersion: "1.0.0" },
      { seq: 2, type: "step_started", stepId: "load", attempt: 1, memoKey: loadKey },
      {
        seq: 3,
        type: "step_completed",
        stepId: "load",
        attempt: 1,
        memoKey: loadKey,
        output: { value: 2 },
      },
      { seq: 4, type: "step_started", stepId: "double", attempt: 1, memoKey: doubleKey },
      {
        seq: 5,
        type: "step_completed",
        stepId: "double",
        attempt: 1,
        memoKey: doubleKey,
        output: { value: 4 },
      },
      { seq: 6, type: "step_started", stepId: "add", attempt: 1, memoKey: addKey },
      {
        seq: 7,
        type: "step_completed",
        stepId: "add",
        attempt: 1,
        memoKey: addKey,
        output: { value: 6 },
      },
      { seq: 8, type: "step_started", stepId: "format", attempt: 1, memoKey: formatKey },
      {
        seq: 9,
        type: "step_completed",
        stepId: "format",
        attempt: 1,
        memoKey: formatKey,
        output: { text: "result=6" },
      },
      {
        seq: 10,
        type: "workflow_completed",
        workflowId: "arithmetic",
        outputs: result.outputs,
      },
    ]);

    // Golden trace is byte-stable across fresh runs with the same clock.
    const again = await executeWorkflow(workflow, { input: { value: 2 }, now: FIXED_NOW });
    expect(JSON.stringify(again.trace)).toBe(JSON.stringify(result.trace));
    expect(JSON.stringify(again.checkpoint)).toBe(JSON.stringify(result.checkpoint));
  });

  it("memoized steps are not re-run when resuming from a checkpoint", async () => {
    const calls: string[] = [];
    const workflow = arithmeticWorkflow(calls);
    const first = await executeWorkflow(workflow, { input: { value: 2 }, now: FIXED_NOW });
    expect(calls).toEqual(["load", "double", "add", "format"]);

    const second = await executeWorkflow(workflow, {
      input: { value: 2 },
      checkpoint: first.checkpoint,
      now: FIXED_NOW,
    });
    expect(second.status).toBe("completed");
    expect(calls).toEqual(["load", "double", "add", "format"]);
    expect(second.executedSteps).toEqual([]);
    expect(second.memoizedSteps).toEqual(["load", "double", "add", "format"]);
    expect(second.outputs).toEqual(first.outputs);
    expect(second.trace.some((event) => event.type === "step_memoized")).toBe(true);
    expect(second.trace.some((event) => event.type === "step_started")).toBe(false);
  });

  it("changed input or memo-key invalidates only the affected step", async () => {
    const calls: string[] = [];
    const workflow = arithmeticWorkflow(calls);
    const first = await executeWorkflow(workflow, { input: { value: 2 }, now: FIXED_NOW });
    expect(calls).toHaveLength(4);

    const changedInput = await executeWorkflow(workflow, {
      input: { value: 5 },
      checkpoint: first.checkpoint,
      now: FIXED_NOW,
    });
    expect(changedInput.executedSteps).toEqual(["load", "double", "add", "format"]);
    expect(changedInput.outputs.format).toEqual({ text: "result=15" });
    expect(calls).toHaveLength(8);

    // Change the static memo key on one step: only that step re-runs.
    const bumped: WorkflowDefinition = {
      ...workflow,
      steps: workflow.steps.map((step) =>
        step.id === "format" ? { ...step, memoKey: "v2" } : step,
      ),
    };
    const callsBefore = calls.length;
    const afterMemoBump = await executeWorkflow(bumped, {
      input: { value: 5 },
      checkpoint: changedInput.checkpoint,
      now: FIXED_NOW,
    });
    expect(afterMemoBump.executedSteps).toEqual(["format"]);
    expect(afterMemoBump.memoizedSteps).toEqual(["load", "double", "add"]);
    expect(calls.slice(callsBefore)).toEqual(["format"]);
  });

  it("resumes a v1 checkpoint after upgrade and writes a v2 checksummed checkpoint", async () => {
    const calls: string[] = [];
    const workflow: WorkflowDefinition = {
      id: "upgrade-flow",
      version: "1.0.0",
      steps: [
        {
          id: "first",
          inputs: { value: { type: "number" } },
          outputs: { value: { type: "number" } },
          run: (input) => {
            calls.push("first");
            return { value: (input.value as number) + 1 };
          },
        },
        {
          id: "second",
          dependsOn: ["first"],
          inputs: { value: { type: "number" } },
          outputs: { value: { type: "number" } },
          input: ({ outputs }) => ({ value: outputs.first.value }),
          run: (input) => {
            calls.push("second");
            return { value: (input.value as number) * 10 };
          },
        },
      ],
    };
    const firstInput = { value: 3 };
    const v1Checkpoint = {
      schema: "dirgha.checkpoint",
      version: 1,
      payload: {
        workflowId: "upgrade-flow",
        workflowVersion: "1.0.0",
        status: "running",
        steps: {
          first: {
            stepId: "first",
            memoKey: computeStepMemoKey({
              workflowId: "upgrade-flow",
              workflowVersion: "1.0.0",
              stepId: "first",
              input: firstInput,
            }),
            status: "completed",
            output: { value: 4 },
            attempts: 1,
          },
        },
      },
    };

    const result = await executeWorkflow(workflow, {
      input: firstInput,
      checkpoint: v1Checkpoint,
      now: FIXED_NOW,
    });
    expect(result.status).toBe("completed");
    expect(calls).toEqual(["second"]);
    expect(result.memoizedSteps).toEqual(["first"]);
    expect(result.executedSteps).toEqual(["second"]);
    expect(result.outputs).toEqual({ first: { value: 4 }, second: { value: 40 } });
    expect(result.checkpoint.version).toBe(2);
    expect(result.checkpoint.checksum).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  it("unknown or newer checkpoint versions fail closed with a named error", async () => {
    const workflow = arithmeticWorkflow();
    for (const version of [0, 3, 99]) {
      const checkpoint = {
        schema: "dirgha.checkpoint",
        version,
        payload: { workflowId: "arithmetic", workflowVersion: "1.0.0", status: "running", steps: {} },
      };
      await expect(
        executeWorkflow(workflow, { input: { value: 2 }, checkpoint }),
      ).rejects.toSatisfy((error: unknown) => {
        expect(error).toBeInstanceOf(UnsupportedCheckpointVersionError);
        expect(error).toMatchObject({
          name: "UnsupportedCheckpointVersionError",
          code: "CHECKPOINT_VERSION_UNSUPPORTED",
          version,
        });
        return true;
      });
    }
  });

  it("rejects a tampered checkpoint checksum", async () => {
    const workflow = arithmeticWorkflow();
    const first = await executeWorkflow(workflow, { input: { value: 2 }, now: FIXED_NOW });
    const tampered = JSON.parse(JSON.stringify(first.checkpoint)) as typeof first.checkpoint;
    tampered.payload.steps.load.output.value = 999;
    await expect(
      executeWorkflow(workflow, { input: { value: 2 }, checkpoint: tampered }),
    ).rejects.toMatchObject({
      name: "CheckpointIntegrityError",
      code: "CHECKPOINT_INTEGRITY_FAILED",
    });
    await expect(
      executeWorkflow(workflow, { input: { value: 2 }, checkpoint: tampered }),
    ).rejects.toBeInstanceOf(CheckpointIntegrityError);
  });

  it("retries failed steps according to the retry policy and traces attempts", async () => {
    let attempts = 0;
    const workflow: WorkflowDefinition = {
      id: "retry-flow",
      version: "1",
      steps: [
        {
          id: "flaky",
          inputs: {},
          outputs: { ok: { type: "boolean" } },
          retry: { maxAttempts: 3, delayMs: 5 },
          run: () => {
            attempts += 1;
            if (attempts < 3) throw new Error(`boom-${attempts}`);
            return { ok: true };
          },
        },
      ],
    };
    const sleeps: number[] = [];
    const result = await executeWorkflow(workflow, {
      now: FIXED_NOW,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(result.status).toBe("completed");
    expect(attempts).toBe(3);
    expect(sleeps).toEqual([5, 5]);
    expect(result.trace.filter((event) => event.type === "step_retried")).toHaveLength(2);
    expect(result.trace.at(-1)).toMatchObject({ type: "workflow_completed" });
    expect(result.checkpoint.payload.steps.flaky).toMatchObject({ attempts: 3, status: "completed" });
  });

  it("fails after retries are exhausted and preserves completed-step checkpoint state", async () => {
    const workflow: WorkflowDefinition = {
      id: "exhausted",
      version: "1",
      steps: [
        {
          id: "ok",
          inputs: {},
          outputs: { value: { type: "number" } },
          run: () => ({ value: 1 }),
        },
        {
          id: "bad",
          dependsOn: ["ok"],
          inputs: {},
          outputs: { value: { type: "number" } },
          retry: { maxAttempts: 2 },
          run: () => {
            throw new Error("always fails");
          },
        },
      ],
    };
    const result = await executeWorkflow(workflow, { now: FIXED_NOW });
    expect(result.status).toBe("failed");
    expect(result.error).toMatchObject({
      name: "Error",
      code: "STEP_FAILED",
      message: "always fails",
      stepId: "bad",
    });
    expect(result.executedSteps).toEqual(["ok"]);
    expect(result.checkpoint.payload.steps.ok).toMatchObject({ output: { value: 1 } });
    expect(result.checkpoint.payload.steps.bad).toBeUndefined();
    expect(result.checkpoint.payload.status).toBe("failed");
  });

  it("enforces per-step timeouts with a named timeout error", async () => {
    const workflow: WorkflowDefinition = {
      id: "timeout-flow",
      version: "1",
      steps: [
        {
          id: "slow",
          inputs: {},
          outputs: { ok: { type: "boolean" } },
          timeoutMs: 10,
          retry: { maxAttempts: 2 },
          run: () => new Promise(() => {}),
        },
      ],
    };
    const result = await executeWorkflow(workflow, { now: FIXED_NOW });
    expect(result.status).toBe("failed");
    expect(result.error).toMatchObject({
      name: "StepTimeoutError",
      code: "STEP_TIMEOUT",
      stepId: "slow",
    });
    expect(result.trace.filter((event) => event.type === "step_timed_out")).toHaveLength(2);
    expect(result.trace.filter((event) => event.type === "step_retried")).toHaveLength(1);
    expect(new StepTimeoutError("slow", 10).code).toBe("STEP_TIMEOUT");
  });

  it("runs approval hooks before a step and fail-closes on denial or missing hook", async () => {
    let runs = 0;
    const baseStep: StepDefinition = {
      id: "deploy",
      inputs: { env: { type: "string" } },
      outputs: { deployed: { type: "boolean" } },
      requiresApproval: "production deploy",
      run: () => {
        runs += 1;
        return { deployed: true };
      },
    };
    const workflow: WorkflowDefinition = { id: "approval-flow", version: "1", steps: [baseStep] };
    const requests: unknown[] = [];

    const approved = await executeWorkflow(workflow, {
      input: { env: "prod" },
      now: FIXED_NOW,
      approvalHook: async (request) => {
        requests.push(request);
        return { approved: true, reason: "ok" };
      },
    });
    expect(approved.status).toBe("completed");
    expect(runs).toBe(1);
    expect(requests).toEqual([
      {
        workflowId: "approval-flow",
        stepId: "deploy",
        memoKey: expect.stringMatching(/^memo:sha256:[a-f0-9]{64}$/),
        input: { env: "prod" },
        reason: "production deploy",
      },
    ]);
    expect(approved.trace.map((event) => event.type)).toEqual([
      "workflow_started",
      "step_approval_requested",
      "step_approval_decided",
      "step_started",
      "step_completed",
      "workflow_completed",
    ]);

    const denied = await executeWorkflow(workflow, {
      input: { env: "prod" },
      approvalHook: () => ({ approved: false, reason: "no" }),
      now: FIXED_NOW,
    });
    expect(denied.status).toBe("failed");
    expect(denied.error).toMatchObject({
      name: "StepApprovalDeniedError",
      code: "STEP_APPROVAL_DENIED",
    });
    expect(runs).toBe(1);

    const missing = await executeWorkflow(workflow, {
      input: { env: "prod" },
      now: FIXED_NOW,
    });
    expect(missing.status).toBe("failed");
    expect(missing.error).toMatchObject({
      name: "StepApprovalRequiredError",
      code: "STEP_APPROVAL_REQUIRED",
    });
    expect(new StepApprovalDeniedError("deploy").code).toBe("STEP_APPROVAL_DENIED");
    expect(new StepApprovalRequiredError("deploy").code).toBe("STEP_APPROVAL_REQUIRED");

    // Resuming from the approved checkpoint memoizes the step without re-asking.
    const resumed = await executeWorkflow(workflow, {
      input: { env: "prod" },
      checkpoint: approved.checkpoint,
      approvalHook: () => {
        throw new Error("approval hook must not be called for memoized steps");
      },
      now: FIXED_NOW,
    });
    expect(resumed.status).toBe("completed");
    expect(resumed.memoizedSteps).toEqual(["deploy"]);
    expect(runs).toBe(1);
  });

  it("validates workflow definitions, inputs and outputs at runtime", async () => {
    const step = (overrides: Partial<StepDefinition> = {}): StepDefinition => ({
      id: "s",
      inputs: { text: { type: "string" } },
      outputs: { out: { type: "string" } },
      run: (input) => ({ out: input.text as string }),
      ...overrides,
    });

    const invalidDefinitions: Array<[string, unknown]> = [
      ["empty id", { id: "", version: "1", steps: [step()] }],
      ["duplicate id", { id: "w", version: "1", steps: [step(), step()] }],
      ["unknown dependency", { id: "w", version: "1", steps: [step({ dependsOn: ["ghost"] })] }],
      [
        "cycle",
        {
          id: "w",
          version: "1",
          steps: [
            step({ id: "a", dependsOn: ["b"] }),
            step({ id: "b", dependsOn: ["a"] }),
          ],
        },
      ],
      ["bad retry", { id: "w", version: "1", steps: [step({ retry: { maxAttempts: 0 } })] }],
      ["bad timeout", { id: "w", version: "1", steps: [step({ timeoutMs: 0 })] }],
      ["bad field type", { id: "w", version: "1", steps: [step({ inputs: { text: { type: "date" as never } } })] }],
    ];
    for (const [label, definition] of invalidDefinitions) {
      await expect(
        executeWorkflow(definition as WorkflowDefinition, { input: { text: "x" } }),
        label,
      ).rejects.toBeInstanceOf(WorkflowValidationError);
    }

    const workflow: WorkflowDefinition = { id: "w", version: "1", steps: [step()] };
    await expect(
      executeWorkflow(workflow, { input: { text: 42 as never } }),
    ).rejects.toMatchObject({ name: "WorkflowValidationError", code: "WORKFLOW_INVALID" });
    await expect(
      executeWorkflow(workflow, { input: { text: "x", extra: "nope" } }),
    ).rejects.toMatchObject({ name: "WorkflowValidationError", code: "WORKFLOW_INVALID" });

    const badOutput: WorkflowDefinition = {
      id: "w",
      version: "1",
      steps: [step({ run: () => ({ out: 123 as never }) })],
    };
    const failed = await executeWorkflow(badOutput, { input: { text: "x" }, now: FIXED_NOW });
    expect(failed.status).toBe("failed");
    expect(failed.error).toMatchObject({
      name: "StepOutputValidationError",
      code: "STEP_OUTPUT_INVALID",
      stepId: "s",
    });
    expect(new StepOutputValidationError("s", "bad").code).toBe("STEP_OUTPUT_INVALID");
  });
});
