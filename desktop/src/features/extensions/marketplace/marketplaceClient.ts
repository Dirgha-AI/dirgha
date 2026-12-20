/**
 * The marketplace catalog seam.
 *
 * The panel talks to a `MarketplaceClient`; production resolves a transport,
 * tests inject a fake. A transport speaks raw JSON and the client parses it
 * through the catalog model, so a malformed catalog is a named error, never a
 * half-rendered card.
 *
 * Nothing here downloads extension code: the catalog is metadata and a
 * manifest text, and installing hands that manifest to the extension registry
 * (see `installCatalogEntry.ts`).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  MarketplaceCatalogError,
  parseCatalogDetail,
  parseCatalogEntries,
  type MarketplaceCatalogDetail,
  type MarketplaceCatalogEntry,
} from "./marketplaceCatalog";

export type MarketplaceAvailability =
  | { available: true }
  | { available: false; reason: string };

/**
 * The raw catalog source. `list` answers `{ entries: [...] }` and `detail`
 * answers one entry plus `manifest`; the client validates both. A transport
 * may reject when the source is down.
 */
export interface MarketplaceTransport {
  list(): Promise<unknown>;
  detail(id: string): Promise<unknown>;
}

export interface MarketplaceClient {
  readonly availability: MarketplaceAvailability;
  list(): Promise<MarketplaceCatalogEntry[]>;
  detail(id: string): Promise<MarketplaceCatalogDetail>;
}

export const MARKETPLACE_UNAVAILABLE = "MARKETPLACE_UNAVAILABLE";
export const MARKETPLACE_FAILED = "MARKETPLACE_FAILED";
export const MARKETPLACE_INVALID = "MARKETPLACE_INVALID";

export class MarketplaceError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "MarketplaceError";
  }
}

export class MarketplaceUnavailableError extends MarketplaceError {
  constructor(reason: string) {
    super(reason, MARKETPLACE_UNAVAILABLE);
    this.name = "MarketplaceUnavailableError";
  }
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** The client used when this window has no catalog source. */
export function createUnavailableMarketplace(reason: string): MarketplaceClient {
  const reject = () => Promise.reject(new MarketplaceUnavailableError(reason));
  return {
    availability: { available: false, reason },
    list: reject,
    detail: reject,
  };
}

function readPayload<T>(action: string, read: () => T): T {
  try {
    return read();
  } catch (cause) {
    if (cause instanceof MarketplaceCatalogError) {
      throw new MarketplaceError(
        `The marketplace ${action} is not readable: ${cause.message}`,
        MARKETPLACE_INVALID,
      );
    }
    throw cause;
  }
}

/** A catalog over an injected transport. */
export function createTransportMarketplace(
  transport: MarketplaceTransport,
): MarketplaceClient {
  const call = async <T>(
    action: string,
    request: () => Promise<unknown>,
    read: (value: unknown) => T,
  ): Promise<T> => {
    let value: unknown;
    try {
      value = await request();
    } catch (cause) {
      throw new MarketplaceError(
        `The marketplace could not ${action}: ${describe(cause)}`,
        MARKETPLACE_FAILED,
      );
    }
    return readPayload(action, () => read(value));
  };
  return {
    availability: { available: true },
    list: () => call("list extensions", () => transport.list(), parseCatalogEntries),
    detail: (id) => call(`open “${id}”`, () => transport.detail(id), parseCatalogDetail),
  };
}

export interface MarketplaceEnvironment {
  transport?: MarketplaceTransport | null;
}

/**
 * Pick the client from the environment. There is no production transport yet,
 * so without an injected one the marketplace is honestly unavailable instead
 * of showing invented entries.
 */
export function resolveMarketplace(
  environment: MarketplaceEnvironment = {},
): MarketplaceClient {
  if (environment.transport) return createTransportMarketplace(environment.transport);
  return createUnavailableMarketplace(
    "No marketplace catalog is configured in this window, so there is nothing to browse or install from. The renderer never downloads a catalog on its own; run a host that offers one, or install a local manifest from Extensions.",
  );
}
