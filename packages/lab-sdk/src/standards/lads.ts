/**
 * LADS-shaped fixture adapter.
 *
 * The input is a JSON sample shaped like a laboratory analytical data exchange
 * document (`header`, `samples[]`, `measurements[]`). It is parsed
 * structurally only; no XML schema, vendor file format or instrument readout
 * is implemented and no LADS conformance is claimed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { LabProtocolStep } from "../../../lab-contracts/src/index.js";
import {
  failedImport,
  finishImport,
  isNonEmptyString,
  isRecord,
  slug,
  sourceFor,
  uniqueStepId,
  type StandardsImportResult,
} from "./types.js";

const FORMAT = "lads-shaped" as const;

function scalar(value: unknown): value is string | number | boolean {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

export function importLadsFixture(input: unknown): StandardsImportResult {
  const source = sourceFor(FORMAT, "1.0");
  if (!isRecord(input)) return failedImport(FORMAT, source, ["LADS-shaped fixture must be an object"]);
  const header = isRecord(input.header) ? input.header : {};
  const measurements = input.measurements ?? [];
  if (!Array.isArray(measurements)) return failedImport(FORMAT, source, ["measurements must be an array"]);

  const instrument = isNonEmptyString(header.instrument) ? header.instrument : undefined;
  const steps: LabProtocolStep[] = [];
  const used = new Set<string>();
  const errors: string[] = [];

  for (const [index, measurement] of measurements.entries()) {
    if (!isRecord(measurement)) {
      errors.push(`measurements[${index}] must be an object`);
      continue;
    }
    if (!isNonEmptyString(measurement.id)) {
      errors.push(`measurements[${index}].id must be a non-empty string`);
      continue;
    }
    const technique = isNonEmptyString(measurement.technique) ? measurement.technique : "measurement";
    const parameters: Record<string, unknown> = { measurement_id: measurement.id };
    for (const field of ["wavelength_nm", "absorbance", "value", "unit", "sample_id", "temperature_c"] as const) {
      if (scalar(measurement[field])) parameters[field] = measurement[field];
    }
    steps.push({
      id: uniqueStepId(`${slug(technique)}_${slug(measurement.id)}`, used),
      action: slug(technique),
      ...(instrument === undefined ? {} : { instrument }),
      parameters,
    });
  }

  if (steps.length === 0) errors.push("fixture produced no steps");
  if (errors.length > 0) return failedImport(FORMAT, source, errors);

  const title = isNonEmptyString(header.title) ? header.title : "LADS-shaped fixture";
  return finishImport(FORMAT, source, {
    protocol_id: `lads_import_${slug(isNonEmptyString(header.document_id) ? header.document_id : title)}`,
    name: `${title} (LADS-shaped fixture)`,
    steps,
  });
}
