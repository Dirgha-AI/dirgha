/**
 * Formal task spec parsing and Lean theorem-stub rendering.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  FORMAL_TASK_KIND,
  type FormalCounterexampleFixture,
  type FormalFixFixture,
  type FormalLeanSpec,
  type FormalModel,
  type FormalPropertyKind,
  type FormalTaskSpec,
  type FormalTransition,
} from "./types.js";

export class FormalSpecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FormalSpecError";
  }
}

const PROPERTY_KINDS: readonly FormalPropertyKind[] = [
  "state_machine",
  "permission",
  "concurrency",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new FormalSpecError(`${field} must be a non-empty string`);
  }
  return value.trim();
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new FormalSpecError(`${field} must be a string`);
  return value;
}

function parseTransitions(value: unknown, field: string): FormalTransition[] {
  if (!Array.isArray(value)) throw new FormalSpecError(`${field} must be an array`);
  return value.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new FormalSpecError(`${field}[${index}] must be an object`);
    }
    const from = requireNonEmptyString(entry.from, `${field}[${index}].from`);
    const to = requireNonEmptyString(entry.to, `${field}[${index}].to`);
    const label = optionalString(entry.label, `${field}[${index}].label`);
    return label === undefined ? { from, to } : { from, to, label };
  });
}

function parseModel(value: unknown): FormalModel | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new FormalSpecError("model must be an object");
  const initial = requireNonEmptyString(value.initial, "model.initial");
  const transitions = parseTransitions(value.transitions, "model.transitions");
  let states: string[] | undefined;
  if (value.states !== undefined) {
    if (!Array.isArray(value.states)) {
      throw new FormalSpecError("model.states must be an array of strings");
    }
    states = value.states.map((state, index) =>
      requireNonEmptyString(state, `model.states[${index}]`),
    );
  }
  let forbiddenStates: string[] | undefined;
  if (value.forbiddenStates !== undefined) {
    if (!Array.isArray(value.forbiddenStates)) {
      throw new FormalSpecError("model.forbiddenStates must be an array of strings");
    }
    forbiddenStates = value.forbiddenStates.map((state, index) =>
      requireNonEmptyString(state, `model.forbiddenStates[${index}]`),
    );
  }
  return {
    initial,
    transitions,
    ...(states ? { states } : {}),
    ...(forbiddenStates ? { forbiddenStates } : {}),
  };
}

function parseCounterexample(value: unknown): FormalCounterexampleFixture | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new FormalSpecError("counterexample must be an object");
  const summary = requireNonEmptyString(value.summary, "counterexample.summary");
  if (!Array.isArray(value.trace) || value.trace.length === 0) {
    throw new FormalSpecError("counterexample.trace must be a non-empty array");
  }
  const trace = value.trace.map((step, index) =>
    requireNonEmptyString(step, `counterexample.trace[${index}]`),
  );
  const violatedProperty = optionalString(
    value.violatedProperty,
    "counterexample.violatedProperty",
  );
  const expected = optionalString(value.expected, "counterexample.expected");
  const actual = optionalString(value.actual, "counterexample.actual");
  return {
    summary,
    trace,
    ...(violatedProperty ? { violatedProperty } : {}),
    ...(expected ? { expected } : {}),
    ...(actual ? { actual } : {}),
  };
}

function parseFix(value: unknown): FormalFixFixture | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new FormalSpecError("fix must be an object");
  const summary = requireNonEmptyString(value.summary, "fix.summary");
  let files: Record<string, string> | undefined;
  if (value.files !== undefined) {
    if (!isRecord(value.files)) throw new FormalSpecError("fix.files must be an object");
    files = {};
    for (const [path, content] of Object.entries(value.files)) {
      if (path.trim().length === 0) throw new FormalSpecError("fix.files keys must be non-empty");
      if (typeof content !== "string") {
        throw new FormalSpecError(`fix.files[${path}] must be a string`);
      }
      files[path] = content;
    }
  }
  const patch = optionalString(value.patch, "fix.patch");
  if ((!files || Object.keys(files).length === 0) && (!patch || patch.trim().length === 0)) {
    throw new FormalSpecError("fix must include files or patch");
  }
  return {
    summary,
    ...(files ? { files } : {}),
    ...(patch ? { patch } : {}),
  };
}

function parseLean(value: unknown): FormalLeanSpec | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new FormalSpecError("lean must be an object");
  let imports: string[] | undefined;
  if (value.imports !== undefined) {
    if (!Array.isArray(value.imports)) {
      throw new FormalSpecError("lean.imports must be an array of strings");
    }
    imports = value.imports.map((entry, index) =>
      requireNonEmptyString(entry, `lean.imports[${index}]`),
    );
  }
  const proposition = optionalString(value.proposition, "lean.proposition");
  const theorem = optionalString(value.theorem, "lean.theorem");
  const proof = optionalString(value.proof, "lean.proof");
  if (proposition !== undefined && proposition.trim().length === 0) {
    throw new FormalSpecError("lean.proposition must be non-empty when present");
  }
  if (theorem !== undefined && theorem.trim().length === 0) {
    throw new FormalSpecError("lean.theorem must be non-empty when present");
  }
  return {
    ...(imports ? { imports } : {}),
    ...(proposition !== undefined ? { proposition: proposition.trim() } : {}),
    ...(theorem !== undefined ? { theorem: theorem.trim() } : {}),
    ...(proof !== undefined ? { proof } : {}),
  };
}

/** Validate an untrusted JSON value as a formal task spec. */
export function parseFormalTaskSpec(raw: unknown): FormalTaskSpec {
  if (!isRecord(raw)) throw new FormalSpecError("task spec must be a JSON object");
  if (raw.kind !== FORMAL_TASK_KIND) {
    throw new FormalSpecError(`task spec kind must be "${FORMAL_TASK_KIND}"`);
  }
  const id = requireNonEmptyString(raw.id, "id");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) {
    throw new FormalSpecError("id must contain only letters, digits, dot, underscore or hyphen");
  }
  const title = optionalString(raw.title, "title");
  if (!isRecord(raw.property)) throw new FormalSpecError("property must be an object");
  const kind = raw.property.kind;
  if (typeof kind !== "string" || !PROPERTY_KINDS.includes(kind as FormalPropertyKind)) {
    throw new FormalSpecError(`property.kind must be one of: ${PROPERTY_KINDS.join(", ")}`);
  }
  const property = {
    kind: kind as FormalPropertyKind,
    name: requireNonEmptyString(raw.property.name, "property.name"),
    description: requireNonEmptyString(raw.property.description, "property.description"),
  };
  const lean = parseLean(raw.lean);
  const model = parseModel(raw.model);
  const counterexample = parseCounterexample(raw.counterexample);
  const fix = parseFix(raw.fix);
  return {
    kind: FORMAL_TASK_KIND,
    id,
    ...(title ? { title } : {}),
    property,
    ...(lean ? { lean } : {}),
    ...(model ? { model } : {}),
    ...(counterexample ? { counterexample } : {}),
    ...(fix ? { fix } : {}),
  };
}

export interface RenderedLeanTask {
  taskId: string;
  theoremName: string;
  theoremFile: string;
  attemptFile: string;
  theoremSource: string;
  attemptSource: string;
  proposition: string;
  proof: string;
}

export function leanIdentifier(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_]/g, "_").replace(/_+/g, "_");
  const prefixed = /^[A-Za-z]/.test(cleaned) ? cleaned : `t_${cleaned}`;
  return prefixed;
}

export function safeFileStem(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^[.]+/, "_") || "task";
}

/** Default propositions keep the generated theorem shape tied to the property kind. */
export function defaultProposition(kind: FormalPropertyKind): string {
  switch (kind) {
    case "state_machine":
      return `∀ (State : Type) (init : State → Prop) (step : State → State → Prop) (inv : State → Prop), (∀ s, init s → inv s) → (∀ s t, inv s → step s t → inv t) → ∀ s, init s → inv s`;
    case "permission":
      return `∀ (Principal : Type) (allowed : Principal → Prop) (granted : Principal → Prop), (∀ p, granted p → allowed p) → ∀ p, granted p → allowed p`;
    case "concurrency":
      return `∀ (State : Type) (init : State → Prop) (step : State → State → Prop) (safe : State → Prop), (∀ s, init s → safe s) → (∀ s t, safe s → step s t → safe t) → ∀ s, init s → safe s`;
  }
}

function splitStatement(statement: string): { header: string; body?: string } {
  const marker = statement.indexOf(":= by");
  if (marker < 0) return { header: statement.trim() };
  const header = statement.slice(0, marker).trim();
  const body = statement.slice(marker + 5).trim();
  return body.length > 0 ? { header, body } : { header };
}

function indentProof(proof: string): string {
  const lines = proof.replace(/\r\n/g, "\n").split("\n");
  while (lines.length > 0 && lines[0].trim() === "") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  return lines.map((line) => (line.trim().length === 0 ? "" : `  ${line}`)).join("\n");
}

/**
 * Render a Lean theorem stub (with `sorry`) and a proof attempt file from a
 * task spec. The theorem name is derived from the task id and property kind.
 */
export function renderLeanTask(spec: FormalTaskSpec): RenderedLeanTask {
  const theoremName = `${leanIdentifier(spec.id)}_${spec.property.kind}`;
  const imports =
    spec.lean?.imports && spec.lean.imports.length > 0
      ? spec.lean.imports
      : ["Init"];
  const proposition =
    spec.lean?.proposition ?? defaultProposition(spec.property.kind);
  const proof = spec.lean?.proof?.trim() ? spec.lean.proof : "sorry";
  const stem = safeFileStem(spec.id);
  const headerComments = [
    `-- Generated by dirgha formal from task ${spec.id}.`,
    `-- Property (${spec.property.kind}): ${spec.property.name} — ${spec.property.description}`,
  ];

  const declaration =
    spec.lean?.theorem ??
    `theorem ${theoremName} : ${proposition} := by`;
  const split = splitStatement(declaration);

  const theoremSource = [
    ...headerComments,
    ...imports.map((entry) => `import ${entry}`),
    "",
    `${split.header} := by`,
    "  sorry",
    "",
  ].join("\n");

  const attemptBody = split.body && split.body.length > 0 ? split.body : proof;
  const attemptSource = [
    ...headerComments,
    ...imports.map((entry) => `import ${entry}`),
    "",
    `${split.header} := by`,
    indentProof(attemptBody),
    "",
  ].join("\n");

  return {
    taskId: spec.id,
    theoremName,
    theoremFile: `${stem}.Theorem.lean`,
    attemptFile: `${stem}.Attempt.lean`,
    theoremSource,
    attemptSource,
    proposition,
    proof: attemptBody,
  };
}
