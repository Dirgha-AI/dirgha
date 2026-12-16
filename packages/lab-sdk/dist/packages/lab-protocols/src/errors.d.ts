/**
 * Typed catalog errors with stable, machine-readable codes.
 *
 * Licensed under the Apache License, Version 2.0.
 */
export type ProtocolCatalogErrorCode = "UNKNOWN_PROTOCOL" | "DUPLICATE_PROTOCOL" | "INVALID_MANIFEST";
export interface ProtocolCatalogErrorDetails {
    readonly protocolId?: string;
    readonly version?: string;
    readonly catalogId?: string;
    readonly errors?: readonly string[];
}
/** Catalog failure; `code` is stable across releases, messages are not. */
export declare class ProtocolCatalogError extends Error {
    readonly code: ProtocolCatalogErrorCode;
    readonly protocolId: string | null;
    readonly version: string | null;
    readonly catalogId: string | null;
    readonly errors: readonly string[];
    constructor(code: ProtocolCatalogErrorCode, message: string, details?: ProtocolCatalogErrorDetails);
}
