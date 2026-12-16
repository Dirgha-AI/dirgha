/**
 * Versioned protocol catalog: creation, deterministic listing, lookup, and
 * workcell compilation.
 *
 * Catalog validation is structural. Compilation proves that a protocol's
 * steps resolve against a workcell's declared simulated capabilities; neither
 * is scientific validation or permission to execute physical actions.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { type CompilationResult, type LabWorkcell } from "../../lab-contracts/src/index.js";
import { type ProtocolCatalog, type ProtocolCatalogEntry, type ProtocolCatalogOptions, type ProtocolFilter, type ProtocolSummary } from "./types.js";
export declare const DEFAULT_CATALOG_ID = "dirgha-reference-protocols";
export declare const DEFAULT_CATALOG_VERSION = "1.0.0";
/**
 * Compare dotted versions numerically, falling back to string order for
 * non-numeric segments. `1.10.0` sorts after `1.9.0`.
 */
export declare function compareVersions(left: string, right: string): number;
/**
 * Validate every entry and refuse duplicate catalog ids or duplicate
 * `(protocol_id, version)` identities. Throws `ProtocolCatalogError`.
 */
export declare function createProtocolCatalog(entries: readonly ProtocolCatalogEntry[], options?: ProtocolCatalogOptions): ProtocolCatalog;
/**
 * Deterministic summaries sorted by family, protocol id, version, and catalog
 * id. Filters match exactly; `capability` uses the `instrument_id:action`
 * form.
 */
export declare function listProtocols(catalog: ProtocolCatalog, filter?: ProtocolFilter): ProtocolSummary[];
/**
 * Look up one entry by protocol id. With no version, the highest version is
 * returned. Throws `UNKNOWN_PROTOCOL` when nothing matches.
 */
export declare function getProtocol(catalog: ProtocolCatalog, protocolId: string, version?: string): ProtocolCatalogEntry;
/**
 * Compile an entry against a workcell. Declared `required_capabilities` are
 * checked first, then the protocol is compiled. Returns a `CompilationResult`;
 * it never throws for malformed protocol or workcell input.
 */
export declare function compileProtocolEntry(entry: ProtocolCatalogEntry, workcell: LabWorkcell): CompilationResult;
/** Reference catalog built from `REFERENCE_PROTOCOL_ENTRIES`. */
export declare const REFERENCE_PROTOCOL_CATALOG: ProtocolCatalog;
