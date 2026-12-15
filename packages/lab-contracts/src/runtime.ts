/** Vendor-neutral workcell runtime contracts. */

import type { LabCapability, LabObservation, LabProvenance } from "./index.js";
import type { CompiledAction } from "./compiler.js";

export const WORKCELL_SCHEMA = "dirgha.lab.workcell/1" as const;

export interface LabWorkcell {
  readonly schema: typeof WORKCELL_SCHEMA;
  readonly workcell_id: string;
  readonly instruments: readonly LabCapability[];
  readonly provenance: LabProvenance;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface LabCommand {
  readonly command_id: string;
  readonly action: CompiledAction;
  readonly arguments_digest: string;
  /** Required for physical actions; bound to the approved protocol and parameters. */
  readonly approval_ref?: string;
}

export interface LabCommandResult {
  readonly command_id: string;
  readonly status: "succeeded" | "failed" | "unknown";
  readonly observations: readonly LabObservation[];
  readonly artifacts: readonly { readonly sha256: string; readonly uri?: string }[];
  readonly error?: {
    readonly code: string;
    readonly message: string;
  };
}

export interface LabRuntimeStatus {
  readonly state: "idle" | "running" | "paused" | "faulted" | "stopped";
  readonly active_command_id: string | null;
  readonly message: string;
}

export interface LabRuntime {
  readonly name: string;
  reset(): Promise<void>;
  health(): Promise<LabRuntimeStatus>;
  execute(command: LabCommand): Promise<LabCommandResult>;
  stop(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function validateWorkcell(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) return ["workcell must be an object"];
  if (raw.schema !== WORKCELL_SCHEMA) errors.push(`schema must be ${WORKCELL_SCHEMA}`);
  if (!isNonEmptyString(raw.workcell_id)) errors.push("workcell_id must be a non-empty string");
  if (!Array.isArray(raw.instruments) || raw.instruments.length === 0) errors.push("instruments must be a non-empty array");
  if (!["real", "simulated"].includes(String(raw.provenance))) errors.push("provenance must be real or simulated");
  if (raw.metadata !== undefined && !isRecord(raw.metadata)) errors.push("metadata must be an object");
  return errors;
}
