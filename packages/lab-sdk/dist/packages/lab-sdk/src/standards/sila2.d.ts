/**
 * SiLA 2-shaped fixture adapter.
 *
 * The input is a JSON sample shaped like a SiLA 2 Feature description
 * (`feature.identifier`, `commands[].parameters[]`, `properties[]`). It is
 * parsed structurally only; no gRPC/HTTP2 transport, discovery or TLS exists
 * here and no SiLA conformance is claimed.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { type StandardsImportResult } from "./types.js";
export declare function importSila2Fixture(input: unknown): StandardsImportResult;
