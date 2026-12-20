# Extensions marketplace — catalog, detail, install through the registry

A self-contained catalog panel that sits beside the Extensions manager. It
lists extensions a marketplace transport offers, opens one to show what it
requests, and installs it by handing the validated `dirgha.extension/1`
manifest to the existing `ExtensionRegistryClient`.

| Module | Responsibility |
|---|---|
| `marketplaceCatalog.ts` | Typed entry/detail model + fail-closed parsing |
| `marketplaceClient.ts` | Injectable `MarketplaceTransport`, parsing client, honest unavailable resolver |
| `installCatalogEntry.ts` | Cross-checks catalog vs manifest, then `installFromManifest` |
| `useMarketplace.ts` | List/detail/install state over one client and one registry |
| `MarketplacePanel.tsx` | Catalog list, detail pane, install action |

## Invariants

- **No fabricated entries.** No transport means unavailable with a reason;
  an empty catalog is shown as empty; a read failure is an error, never an
  empty list.
- **The catalog is metadata, the manifest is truth.** Install refuses when the
  entry's id, version or capability set disagrees with the manifest text.
- **Install reuses the registry.** The marketplace never writes extension
  files, downloads code or enables anything; the install lands disabled and
  the Extensions page owns consent and enablement.
- **Fail closed on unknown capabilities.** An entry naming a capability this
  client cannot describe is refused at parse time.

## Tests

```bash
cd desktop
npx vitest run src/features/extensions/marketplace
npx tsc --noEmit
```
