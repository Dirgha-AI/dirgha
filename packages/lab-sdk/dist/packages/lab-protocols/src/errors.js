/**
 * Typed catalog errors with stable, machine-readable codes.
 *
 * Licensed under the Apache License, Version 2.0.
 */
/** Catalog failure; `code` is stable across releases, messages are not. */
export class ProtocolCatalogError extends Error {
    code;
    protocolId;
    version;
    catalogId;
    errors;
    constructor(code, message, details = {}) {
        super(`${code}: ${message}${details.errors !== undefined && details.errors.length > 0 ? ` (${details.errors.join("; ")})` : ""}`);
        this.name = "ProtocolCatalogError";
        this.code = code;
        this.protocolId = details.protocolId ?? null;
        this.version = details.version ?? null;
        this.catalogId = details.catalogId ?? null;
        this.errors = [...(details.errors ?? [])];
    }
}
