# Extensions manager — install, permissions, enable/disable/update

The Desktop surface for local extensions (`dirgha.extension/1` manifests).
An extension contributes tools, commands, hooks or MCP servers to the agent
process — never to this window.

| Module | Responsibility |
|---|---|
| `extensionManifest.ts` | Parse + validate a local manifest; the capability vocabulary |
| `extensionRegistry.ts` | Injectable `ExtensionRegistryClient`, bridge adapter, fail-closed resolver |
| `desktopExtensionRegistry.ts` | Picks the Tauri bridge when a native host exists |
| `useExtensions.ts` | Load/install/enable/update/remove over the client |
| `extensionPresentation.ts` | Capability labels and descriptions (i18n defaults) |
| `ExtensionsManagerPage.tsx` | Installed list, install form, row actions |
| `ExtensionPermissionPrompt.tsx` | Capability consent dialog shown before enabling |

## Invariants

- **The renderer never executes extension code and never installs on its own.**
  No import of a manifest's `entry`, no unpacking of packages, no fetch from a
  registry. Installing is a user action that hands the manifest to the native
  host; the host owns loading, sandboxing and activation.
- **Fail closed.** No bridge/registry configured means every operation rejects
  with `EXTENSION_REGISTRY_UNAVAILABLE` and the page says why. Unknown
  capability names in a manifest or a host response are refused, never hidden:
  a permission the prompt cannot show is not one the user can consent to.
- **Enable needs an explicit acknowledgement.** The prompt lists every
  requested capability; the acknowledged list travels with `setEnabled` so the
  host can re-verify and refuse on a mismatch. Disabling acknowledges nothing.
- **Update and remove ask first.** Both go through `confirmAction`; removal is
  marked destructive.
- **One client per page.** Tests inject a fake `ExtensionRegistryClient`;
  production resolves the Tauri bridge once per mount.
- Modules stay under 400 lines. Layout reuses the management workspace styles;
  local CSS only for rows, toggle and the consent dialog.

## Tests

```bash
cd desktop
npx vitest run src/features/extensions/manager
npx tsc --noEmit -p tsconfig.json
```

`ExtensionsManagerPage.widths.test.tsx` renders at 320/768/1440 and asserts
`data-narrow` plus that every primary control stays in the DOM. jsdom has no
layout engine, so it cannot prove pixels; it proves reachability.

## Never

- Never call a registry URL from the renderer to install or download.
- Never enable an extension whose manifest failed validation.
- Never present a capability the prompt does not describe.
- Never swallow a bridge error into an empty list — "no extensions" and
  "could not read extensions" are different states.
