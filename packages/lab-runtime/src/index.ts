/** Deterministic mock runtime for Dirgha Lab control-plane and policy tests. */

import { createHash } from "node:crypto";
import {
  validateCapability,
  validateWorkcell,
  type LabCapability,
  type LabCommand,
  type LabCommandResult,
  type LabRuntime,
  type LabRuntimeStatus,
  type LabWorkcell,
} from "../../lab-contracts/src/index.js";

export interface MockRuntimeOptions {
  readonly fail_action_ids?: readonly string[];
  readonly unavailable_instrument_ids?: readonly string[];
}

export interface MockAuditEvent {
  readonly sequence: number;
  readonly command_id: string;
  readonly action_id: string;
  readonly instrument_id: string;
  readonly status: LabCommandResult["status"];
  readonly previous_hash: string | null;
  readonly hash: string;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

function digest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class MockLabRuntime implements LabRuntime {
  readonly name = "mock-simulated";
  private readonly workcell: LabWorkcell;
  private readonly failActions: ReadonlySet<string>;
  private readonly unavailableInstruments: ReadonlySet<string>;
  private readonly validationErrors: readonly string[];
  private audit: MockAuditEvent[] = [];
  private state: LabRuntimeStatus["state"] = "idle";
  private activeCommandId: string | null = null;

  constructor(workcell: LabWorkcell, options: MockRuntimeOptions = {}) {
    this.workcell = structuredClone(workcell);
    const errors = validateWorkcell(this.workcell);
    const ids = new Set<string>();
    for (const [index, instrument] of (Array.isArray(this.workcell?.instruments) ? this.workcell.instruments : []).entries()) {
      errors.push(...validateCapability(instrument).map((error) => `instruments[${index}]: ${error}`));
      if (ids.has(instrument.instrument_id)) errors.push(`duplicate instrument_id ${instrument.instrument_id}`);
      ids.add(instrument.instrument_id);
    }
    this.validationErrors = errors;
    this.failActions = new Set(options.fail_action_ids ?? []);
    this.unavailableInstruments = new Set(options.unavailable_instrument_ids ?? []);
  }

  async reset(): Promise<void> {
    this.audit = [];
    this.state = this.validationErrors.length > 0 ? "faulted" : "idle";
    this.activeCommandId = null;
  }

  async health(): Promise<LabRuntimeStatus> {
    return {
      state: this.validationErrors.length > 0 ? "faulted" : this.state,
      active_command_id: this.activeCommandId,
      message: this.validationErrors.length > 0 ? this.validationErrors.join("; ") : this.name,
    };
  }

  async execute(command: LabCommand): Promise<LabCommandResult> {
    if (this.validationErrors.length > 0) return this.fail(command, "INVALID_WORKCELL", this.validationErrors.join("; "));
    if (this.state === "stopped") return this.fail(command, "RUNTIME_STOPPED", "runtime is stopped");
    if (!isRecord(command) || typeof command.command_id !== "string" || !command.command_id.trim()) {
      return this.fail(command, "INVALID_COMMAND", "command_id must be a non-empty string");
    }
    const action = command.action;
    if (!isRecord(action) || typeof action.id !== "string" || typeof action.instrument_id !== "string" || typeof action.capability !== "string") {
      return this.fail(command, "INVALID_COMMAND", "action identity is incomplete");
    }
    if (typeof command.arguments_digest !== "string" || !/^[a-f0-9]{64}$/.test(command.arguments_digest)) {
      return this.fail(command, "INVALID_ARGUMENTS_DIGEST", "arguments_digest must be lowercase sha256 hex");
    }
    const instrument = this.workcell.instruments.find((entry) => entry.instrument_id === action.instrument_id);
    if (!instrument) return this.fail(command, "UNKNOWN_INSTRUMENT", action.instrument_id);
    const capability = instrument.actions.find((entry) => entry.name === action.capability);
    if (!capability) return this.fail(command, "UNKNOWN_CAPABILITY", action.capability);
    if (action.effect === "physical" && action.risk === "low") {
      return this.fail(command, "PHYSICAL_LOW_RISK", "physical actions require moderate or higher risk");
    }
    if (capability.effect !== action.effect || capability.risk !== action.risk || capability.reversible !== action.reversible) {
      return this.fail(command, "CAPABILITY_METADATA_MISMATCH", `${action.instrument_id}:${action.capability}`);
    }
    if (action.effect === "physical" && (typeof command.approval_ref !== "string" || !command.approval_ref.trim())) {
      return this.fail(command, "APPROVAL_REQUIRED", "physical actions require approval_ref");
    }
    if (this.unavailableInstruments.has(action.instrument_id) || instrument.health !== "healthy") {
      return this.fail(command, "INSTRUMENT_UNAVAILABLE", action.instrument_id);
    }
    if (this.failActions.has(action.id)) return this.fail(command, "INJECTED_ACTION_FAILURE", action.id);

    this.state = "running";
    this.activeCommandId = command.command_id;
    const result: LabCommandResult = {
      command_id: command.command_id,
      status: "succeeded",
      observations: [],
      artifacts: [{ sha256: digest({ command_id: command.command_id, action_id: action.id, simulated: true }) }],
    };
    this.append(command, result.status);
    this.state = "idle";
    this.activeCommandId = null;
    return result;
  }

  async stop(): Promise<void> {
    this.state = "stopped";
    this.activeCommandId = null;
  }

  verifyAudit(): string[] {
    const errors: string[] = [];
    let previous: string | null = null;
    this.audit.forEach((event, index) => {
      if (event.sequence !== index) errors.push(`audit[${index}].sequence is inconsistent`);
      if (event.previous_hash !== previous) errors.push(`audit[${index}].previous_hash is inconsistent`);
      const { hash, ...unsigned } = event;
      if (digest(unsigned) !== hash) errors.push(`audit[${index}].hash does not match its content`);
      previous = event.hash;
    });
    return errors;
  }

  auditSnapshot(): readonly MockAuditEvent[] {
    return structuredClone(this.audit);
  }

  private fail(command: LabCommand, code: string, message: string): LabCommandResult {
    const result: LabCommandResult = {
      command_id: isRecord(command) && typeof command.command_id === "string" ? command.command_id : "invalid",
      status: "failed",
      observations: [],
      artifacts: [],
      error: { code, message },
    };
    this.append(command, result.status);
    this.state = "idle";
    this.activeCommandId = null;
    return result;
  }

  private append(command: LabCommand, status: LabCommandResult["status"]): void {
    const previous = this.audit.at(-1)?.hash ?? null;
    const unsigned = {
      sequence: this.audit.length,
      command_id: isRecord(command) && typeof command.command_id === "string" ? command.command_id : "invalid",
      action_id: isRecord(command?.action) && typeof command.action.id === "string" ? command.action.id : "invalid",
      instrument_id: isRecord(command?.action) && typeof command.action.instrument_id === "string" ? command.action.instrument_id : "invalid",
      status,
      previous_hash: previous,
    };
    this.audit.push({ ...unsigned, hash: digest(unsigned) });
  }
}
