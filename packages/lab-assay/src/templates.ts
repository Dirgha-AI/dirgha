/**
 * Parameterized assay protocol templates for Dirgha Lab.
 *
 * A template turns a small, validated parameter set (replicate count, sample
 * IDs, control inclusion) into a contract-valid LabProtocol plus deterministic
 * metadata. Generation uses no clock, randomness, or external state.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  LAB_PROTOCOL_SCHEMA,
  validateProtocol,
  type LabProtocol,
  type LabProtocolStep,
  type LabRiskLevel,
} from "../../lab-contracts/src/index.js";
import { compareStrings, isNonEmptyString, isRecord, sha256 } from "./internal.js";

export const ASSAY_TEMPLATE_SCHEMA = "dirgha.lab.assay-template/1" as const;

/** Assay families are listed in deterministic lexical order. */
export const ASSAY_FAMILIES = ["fluorescence", "thermostability"] as const;
export type AssayFamily = (typeof ASSAY_FAMILIES)[number];

export interface AssayTemplateBuildOptions {
  /** Replicates per sample. Production QC requires at least two. */
  readonly replicates: number;
  readonly sampleIds: readonly string[];
  /** Include positive and negative control steps. Default: true. */
  readonly includeControl?: boolean;
}

export type ThermostabilityTemplateOptions = AssayTemplateBuildOptions;
export type FluorescenceTemplateOptions = AssayTemplateBuildOptions;

export interface AssayTemplateMetadata {
  readonly schema: typeof ASSAY_TEMPLATE_SCHEMA;
  readonly template_id: string;
  readonly family: AssayFamily;
  readonly version: string;
  readonly replicates: number;
  readonly sample_count: number;
  readonly sample_ids: readonly string[];
  readonly includes_control: boolean;
  readonly step_count: number;
  /** Canonical SHA-256 of the generated protocol. */
  readonly protocol_sha256: string;
}

export interface AssayTemplateBuild {
  readonly protocol: LabProtocol;
  readonly metadata: AssayTemplateMetadata;
}

export interface AssayTemplateDefinition {
  readonly id: string;
  readonly family: AssayFamily;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly build: (options: AssayTemplateBuildOptions) => AssayTemplateBuild;
}

export interface AssayTemplateSummary {
  readonly id: string;
  readonly family: AssayFamily;
  readonly name: string;
  readonly version: string;
  readonly description: string;
}

/** Raised when template parameters cannot produce a valid protocol. */
export class AssayTemplateInputError extends Error {
  readonly errors: readonly string[];

  constructor(errors: readonly string[]) {
    super(`Invalid assay template input: ${errors.join("; ")}`);
    this.name = "AssayTemplateInputError";
    this.errors = [...errors];
  }
}

interface ResolvedTemplateOptions {
  readonly replicates: number;
  readonly sampleIds: readonly string[];
  readonly includeControl: boolean;
}

interface TemplateSpec {
  readonly templateId: string;
  readonly family: AssayFamily;
  readonly name: string;
  readonly version: string;
  readonly options: ResolvedTemplateOptions;
  readonly steps: readonly LabProtocolStep[];
  readonly hazards: readonly LabRiskLevel[];
  readonly stopConditions: readonly string[];
}

const TEMPLATE_VERSION = "1.0.0";

function resolveTemplateOptions(raw: unknown): ResolvedTemplateOptions {
  if (!isRecord(raw)) throw new AssayTemplateInputError(["template options must be an object"]);

  const errors: string[] = [];
  const replicates = raw.replicates;
  if (typeof replicates !== "number" || !Number.isSafeInteger(replicates) || replicates < 2) {
    errors.push("replicates must be an integer >= 2");
  }

  const sampleIds = raw.sampleIds;
  const resolvedSampleIds: string[] = [];
  if (!Array.isArray(sampleIds) || sampleIds.length === 0) {
    errors.push("sampleIds must be a non-empty array");
  } else {
    const seen = new Set<string>();
    sampleIds.forEach((sampleId, index) => {
      if (!isNonEmptyString(sampleId)) {
        errors.push(`sampleIds[${index}] must be a non-empty string`);
        return;
      }
      if (seen.has(sampleId)) {
        errors.push(`sampleIds[${index}] must be unique`);
        return;
      }
      seen.add(sampleId);
      resolvedSampleIds.push(sampleId);
    });
  }

  const includeControl = raw.includeControl;
  if (includeControl !== undefined && typeof includeControl !== "boolean") {
    errors.push("includeControl must be a boolean when supplied");
  }
  if (errors.length > 0) throw new AssayTemplateInputError(errors);

  return {
    replicates: replicates as number,
    sampleIds: resolvedSampleIds,
    includeControl: includeControl !== false,
  };
}

/**
 * Canonical JSON: object keys sorted recursively, array order preserved.
 * Deterministic for every value the templates emit.
 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort(compareStrings);
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

function buildTemplate(spec: TemplateSpec): AssayTemplateBuild {
  const protocol: LabProtocol = {
    schema: LAB_PROTOCOL_SCHEMA,
    protocol_id: spec.templateId,
    version: spec.version,
    name: spec.name,
    steps: spec.steps.map((step) => ({
      ...step,
      parameters: { ...step.parameters },
      ...(step.preconditions === undefined ? {} : { preconditions: [...step.preconditions] }),
      ...(step.postconditions === undefined ? {} : { postconditions: [...step.postconditions] }),
    })),
    parameters: {
      assay_family: spec.family,
      include_control: spec.options.includeControl,
      replicates: spec.options.replicates,
      sample_count: spec.options.sampleIds.length,
      sample_ids: [...spec.options.sampleIds],
    },
    hazards: [...new Set(spec.hazards)],
    stop_conditions: [...spec.stopConditions],
    metadata: {
      generated_by: "@dirgha/lab-assay",
      template_id: spec.templateId,
    },
  };

  const protocolErrors = validateProtocol(protocol);
  if (protocolErrors.length > 0) {
    throw new AssayTemplateInputError([
      `generated protocol failed contract validation: ${protocolErrors.join("; ")}`,
    ]);
  }

  return {
    protocol,
    metadata: {
      schema: ASSAY_TEMPLATE_SCHEMA,
      template_id: spec.templateId,
      family: spec.family,
      version: spec.version,
      replicates: spec.options.replicates,
      sample_count: spec.options.sampleIds.length,
      sample_ids: [...spec.options.sampleIds],
      includes_control: spec.options.includeControl,
      step_count: protocol.steps.length,
      protocol_sha256: sha256(canonicalJson(protocol)),
    },
  };
}

function preparationStep(options: ResolvedTemplateOptions): LabProtocolStep {
  return {
    id: "prepare-samples",
    action: "prepare_samples",
    instrument: "sample-prep",
    parameters: {
      replicates: options.replicates,
      sample_ids: [...options.sampleIds],
    },
    postconditions: ["each sample is aliquoted into the configured replicate count"],
    max_duration_s: 900,
    hazard: "low",
  };
}

function controlStep(options: ResolvedTemplateOptions): LabProtocolStep[] {
  if (!options.includeControl) return [];
  return [{
    id: "load-controls",
    action: "load_controls",
    instrument: "sample-prep",
    parameters: { controls: ["negative-control", "positive-control"] },
    postconditions: ["positive and negative controls are loaded"],
    max_duration_s: 300,
    hazard: "low",
  }];
}

function acquisitionStep(family: AssayFamily): LabProtocolStep {
  return {
    id: "acquire-data",
    action: "acquire_data",
    instrument: family === "thermostability" ? "thermocycler" : "plate-reader",
    parameters: family === "thermostability"
      ? { channels_nm: [330, 350], samples_per_s: 1 }
      : { channels_nm: [485, 535], samples_per_s: 10 },
    postconditions: ["raw acquisition artifacts are persisted before analysis"],
    max_duration_s: 120,
    hazard: "low",
  };
}

function qcStep(options: ResolvedTemplateOptions): LabProtocolStep {
  return {
    id: "review-qc",
    action: "review_qc",
    instrument: "analysis",
    parameters: {
      max_cv: 0.05,
      min_replicates: 2,
      require_controls: options.includeControl,
    },
    preconditions: ["raw acquisition artifacts are persisted"],
    max_duration_s: 120,
    hazard: "low",
  };
}

function thermostabilitySteps(options: ResolvedTemplateOptions): LabProtocolStep[] {
  return [
    preparationStep(options),
    ...controlStep(options),
    {
      id: "run-thermal-ramp",
      action: "run_thermostability",
      instrument: "thermocycler",
      parameters: {
        end_c: 99,
        min_replicates: 2,
        ramp_rate_c_per_min: 1,
        replicates: options.replicates,
        start_c: 25,
      },
      preconditions: ["samples and controls loaded"],
      max_duration_s: 5400,
      hazard: "moderate",
    },
    acquisitionStep("thermostability"),
    qcStep(options),
  ];
}

function fluorescenceSteps(options: ResolvedTemplateOptions): LabProtocolStep[] {
  return [
    preparationStep(options),
    ...controlStep(options),
    {
      id: "run-fluorescence",
      action: "run_fluorescence",
      instrument: "plate-reader",
      parameters: {
        emission_nm: 535,
        excitation_nm: 485,
        integration_s: 1,
        min_replicates: 2,
        replicates: options.replicates,
      },
      preconditions: ["samples and controls loaded"],
      max_duration_s: 1800,
      hazard: "low",
    },
    acquisitionStep("fluorescence"),
    qcStep(options),
  ];
}

export function buildThermostabilityTemplate(options: ThermostabilityTemplateOptions): AssayTemplateBuild {
  const resolved = resolveTemplateOptions(options);
  return buildTemplate({
    templateId: "thermostability-standard",
    family: "thermostability",
    name: "Thermostability melting curve (standard)",
    version: TEMPLATE_VERSION,
    options: resolved,
    steps: thermostabilitySteps(resolved),
    hazards: ["low", "moderate"],
    stopConditions: [
      "instrument temperature exceeds 100 C",
      "sample evaporation is detected",
      "control QC fails",
    ],
  });
}

export function buildFluorescenceTemplate(options: FluorescenceTemplateOptions): AssayTemplateBuild {
  const resolved = resolveTemplateOptions(options);
  return buildTemplate({
    templateId: "fluorescence-standard",
    family: "fluorescence",
    name: "Fluorescence intensity (standard)",
    version: TEMPLATE_VERSION,
    options: resolved,
    steps: fluorescenceSteps(resolved),
    hazards: ["low"],
    stopConditions: [
      "detector saturation is detected",
      "control QC fails",
      "unexpected temperature drift exceeds 2 C",
    ],
  });
}

const TEMPLATE_DEFINITIONS: readonly AssayTemplateDefinition[] = [
  {
    id: "fluorescence-standard",
    family: "fluorescence",
    name: "Fluorescence intensity (standard)",
    version: TEMPLATE_VERSION,
    description: "Plate-reader fluorescence intensity protocol with optional controls and QC review.",
    build: (options) => buildFluorescenceTemplate(options),
  },
  {
    id: "thermostability-standard",
    family: "thermostability",
    name: "Thermostability melting curve (standard)",
    version: TEMPLATE_VERSION,
    description: "Thermal-ramp melting protocol with optional controls and QC review.",
    build: (options) => buildThermostabilityTemplate(options),
  },
];

/**
 * List template summaries in deterministic order: by template ID, then family.
 * Optionally filter to one assay family.
 */
export function listAssayTemplates(family?: AssayFamily): readonly AssayTemplateSummary[] {
  if (family !== undefined && !(ASSAY_FAMILIES as readonly unknown[]).includes(family)) {
    throw new AssayTemplateInputError([`family must be one of: ${ASSAY_FAMILIES.join(", ")}`]);
  }
  return TEMPLATE_DEFINITIONS
    .filter((template) => family === undefined || template.family === family)
    .map(({ id, family: templateFamily, name, version, description }) => ({
      id,
      family: templateFamily,
      name,
      version,
      description,
    }))
    .sort((left, right) => compareStrings(left.id, right.id) || compareStrings(left.family, right.family));
}

/** Look up a template by ID. Unknown IDs fail closed. */
export function getAssayTemplate(id: string): AssayTemplateDefinition {
  if (!isNonEmptyString(id)) {
    throw new AssayTemplateInputError(["template id must be a non-empty string"]);
  }
  const template = TEMPLATE_DEFINITIONS.find((entry) => entry.id === id);
  if (template === undefined) {
    throw new AssayTemplateInputError([`unknown assay template: ${id}`]);
  }
  return template;
}
