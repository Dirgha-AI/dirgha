# Typed workflows and versioned checkpoints

<!-- evidence: src/context/__tests__/workspace-checkpoints.test.ts src/context/__tests__/workflow-prompt.test.ts -->

This slice defines a typed workflow/step contract (`src/workflow/`) and a
versioned, checksummed checkpoint envelope. It is the foundation for resumable
long-horizon runs; it does not add durable waits, signals or timers.

## Workflow contract

A `WorkflowDefinition` has an `id`, a `version` and an ordered list of
`StepDefinition`s. Every step declares:

- `id` (unique, non-empty) and optional `description`
- `inputs` and `outputs`: runtime-checked field schemas (`string`, `number`,
  `boolean`, `object`, `array`, `json`, optional `required` and `enum`)
- `memoKey`: optional static component to invalidate cached results
- `dependsOn`: step ids that must complete first
- `input`: optional resolver from workflow input + prior outputs to the
  step's typed input (defaults to the workflow input)
- `retry`: `{ maxAttempts, delayMs? }`
- `timeoutMs`: per-attempt timeout; the step receives an `AbortSignal`
- `requiresApproval`: boolean or reason string, evaluated through the
  `approvalHook` before the step runs
- `run(input, context)`: the step body

`validateWorkflowDefinition` rejects malformed contracts eagerly: duplicate
step ids, unknown dependencies, dependency cycles, invalid retry/timeout
values, and invalid schemas. Inputs and outputs are validated at runtime;
unknown keys are rejected.

### Deterministic order and memoization

`resolveExecutionOrder` runs a deterministic topological sort where ready
steps are taken in declaration order. `computeStepMemoKey` hashes the RFC 8785
canonical JSON of `{ workflowId, workflowVersion, stepId, memoKey, input }`.
Completed steps are stored in the checkpoint payload under their memoization
key; resuming with the same contract and input emits `step_memoized` and never
calls `run` again. Changing the input, workflow version or static `memoKey`
re-runs only the affected step.

### Trace

`executeWorkflow` emits a deterministic trace with monotonic `seq` and no
wall-clock timestamps: `workflow_started`, `step_approval_requested`,
`step_approval_decided`, `step_started`, `step_completed`, `step_memoized`,
`step_retried`, `step_timed_out`, `step_failed`, `workflow_completed` and
`workflow_failed`. Definition/input validation errors and checkpoint envelope
errors throw named errors; step runtime failures return `status: "failed"`
with a checkpoint and trace.

## Checkpoint schema versioning

Current wire format (`src/workflow/checkpoint.ts`):

```json
{
  "schema": "dirgha.checkpoint",
  "version": 2,
  "checksum": "sha256:<hex>",
  "payload": {}
}
```

- `checksum` is SHA-256 over the canonical JSON of `{ schema, version, payload }`.
- **v1 migration:** `{ schema, version: 1, payload }` envelopes carry no
  checksum and are migrated in memory on decode. The session checkpoint tool
  also accepts legacy flat checkpoint files as v1 when
  `acceptLegacyPayload` is enabled.
- **Fail closed:** any integer version other than 1 or 2 throws
  `UnsupportedCheckpointVersionError` (`CHECKPOINT_VERSION_UNSUPPORTED`).
- **Integrity:** a missing/malformed checksum or a payload/schema edit throws
  `CheckpointIntegrityError` (`CHECKPOINT_INTEGRITY_FAILED`). Malformed
  envelopes throw `CheckpointFormatError` (`CHECKPOINT_FORMAT_INVALID`).

The session checkpoint tool (`src/tools/checkpoint.ts`) writes v2 envelopes
and verifies them on restore/list; legacy flat files restore after upgrade.
`app_server/checkpoints.py` reads both formats and verifies the v2 checksum
before exposing a checkpoint to the desktop timeline.

## Honest limits

- Workflow checkpoints persist the latest completed-step map only; failed
  step attempts are not journaled.
- No durable wait-for-signal/timer or approval expiry yet; approval hooks are
  in-process callbacks.
- `dependsOn` is a DAG ordering primitive, not a full workflow DSL with
  branching or parallel lanes.
- Migrated v1 session files are upgraded in memory, not rewritten on read.
