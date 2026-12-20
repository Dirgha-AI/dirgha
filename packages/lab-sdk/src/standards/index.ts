/**
 * Standards-shaped import adapters. See `types.ts` for the honesty contract:
 * fixtures only, no conformance claimed, no network or instrument access.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export {
  STANDARDS_FORMATS,
  STANDARDS_IMPORT_SCHEMA,
  finishImport,
  failedImport,
  slug,
  sourceFor,
  type ProtocolDraft,
  type StandardsConformance,
  type StandardsFormat,
  type StandardsImportResult,
  type StandardsImportSource,
} from "./types.js";
export { importSila2Fixture } from "./sila2.js";
export { importOpcUaFixture } from "./opcua.js";
export { importLadsFixture } from "./lads.js";
