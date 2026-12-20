/**
 * The marketplace catalog panel and the modules it is built from.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export {
  MarketplaceCatalogError,
  parseCatalogDetail,
  parseCatalogEntries,
  type MarketplaceCatalogDetail,
  type MarketplaceCatalogEntry,
} from "./marketplaceCatalog";
export {
  MARKETPLACE_FAILED,
  MARKETPLACE_INVALID,
  MARKETPLACE_UNAVAILABLE,
  MarketplaceError,
  MarketplaceUnavailableError,
  createTransportMarketplace,
  createUnavailableMarketplace,
  resolveMarketplace,
  type MarketplaceAvailability,
  type MarketplaceClient,
  type MarketplaceEnvironment,
  type MarketplaceTransport,
} from "./marketplaceClient";
export {
  catalogManifestMismatch,
  installCatalogEntry,
  type CatalogInstallResult,
} from "./installCatalogEntry";
export {
  MarketplacePanel,
  type MarketplacePanelProps,
} from "./MarketplacePanel";
export {
  useMarketplace,
  type MarketplaceInstallMessage,
} from "./useMarketplace";
