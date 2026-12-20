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
import { type StandardsImportResult } from "./types.js";
export declare function importLadsFixture(input: unknown): StandardsImportResult;
