/** Clean instrument adapter boundary layered on the frozen LabDriver contract. */

import type {
  CompiledAction,
  DriverExecuteContext,
  DriverExecuteResult,
  DriverMode,
  LabActionEffect,
  LabCapability,
  LabCapabilityAction,
  LabDriver,
  LabRiskLevel,
} from "../../lab-contracts/src/index.js";

/** Declarative action descriptor advertised by an adapter. */
export interface DriverCapabilityDescriptor extends LabCapabilityAction {
  readonly name: string;
  readonly effect: LabActionEffect;
  readonly risk: LabRiskLevel;
  readonly reversible: boolean;
}

export type DriverConnectionState = "connected" | "unavailable" | "disconnected";

export interface DriverConnectionStatus {
  readonly state: DriverConnectionState;
  readonly adapter: string;
  readonly mode: DriverMode;
  readonly instrument_id: string;
  readonly kind: string;
  readonly message: string;
  readonly shadow: boolean;
  readonly checked_at: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface DriverStatus extends DriverConnectionStatus {
  readonly capability_health: LabCapability["health"];
  readonly action_count: number;
}

/**
 * Adapter boundary with explicit connection lifecycle. It extends the frozen
 * `LabDriver` contract so adapters can run through the existing conformance
 * kit and registry without a translation shim.
 */
export interface LabDriverAdapter extends LabDriver {
  readonly adapter: string;
  readonly instrumentId: string;
  connect(): Promise<DriverConnectionStatus>;
  descriptors(): readonly DriverCapabilityDescriptor[];
  status(): Promise<DriverStatus>;
  disconnect(): Promise<void>;
  execute(command: CompiledAction, context?: DriverExecuteContext): Promise<DriverExecuteResult>;
}

export function cloneDescriptors(descriptors: readonly DriverCapabilityDescriptor[]): DriverCapabilityDescriptor[] {
  return descriptors.map((descriptor) => ({
    name: descriptor.name,
    effect: descriptor.effect,
    risk: descriptor.risk,
    reversible: descriptor.reversible,
    ...(descriptor.parameters === undefined ? {} : { parameters: structuredClone(descriptor.parameters) }),
  }));
}

export function unavailableExecute(code: string, message: string): DriverExecuteResult {
  return { status: "failed", observations: [], artifacts: [], error: { code, message } };
}
