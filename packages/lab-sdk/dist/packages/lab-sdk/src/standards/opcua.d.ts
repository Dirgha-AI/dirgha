/**
 * OPC UA-shaped fixture adapter.
 *
 * The input is a JSON sample shaped like an OPC UA information model export
 * (`endpoint`, `variables[]`, `methods[]`). It is parsed structurally only; no
 * binary protocol, session, security policy or address-space browse exists
 * here and no OPC UA conformance is claimed.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { type StandardsImportResult } from "./types.js";
export declare function importOpcUaFixture(input: unknown): StandardsImportResult;
