# Product compatibility and upgrade order

This directory records the tested combination of Dirgha products for a release.
It is a release artefact, not a live status page; the website links here instead
of copying version numbers into marketing pages.

The canonical module map is [`../MODULES.md`](../MODULES.md) (backed by
[`modules.manifest.json`](../../modules.manifest.json) and `dirgha modules`),
and the release train is described in [`../RELEASES.md`](../RELEASES.md).

## Current matrix

See [`manifest-2026-12-21.json`](manifest-2026-12-21.json).

| Product | Package | Latest tag | Compatibility status |
|---|---|---|---|
| Dirgha | 2.2.7 | v2.2.7 | Standalone, embedded Lokahi gate, native desktop smoke and web 0.1.24 tested |
| Arniko | 0.2.3 (Cargo workspace 0.2.0) | v0.3.0-pilot.1 | **Version drift** — no external compatibility claim |
| Lokahi | 1.3.3 | v1.3.2 | **Package ahead of tag** — no external compatibility claim |
| Abundance | 0.1.1 | v0.1.1 | Tagged; optional payment rail, no live-settlement claim |

## Upgrade order

1. Back up the control plane and record the master-key custody location.
2. Upgrade Dirgha and run `dirgha demo` (offline, 7/7).
3. Upgrade Arniko, then rerun any configured scans and compare SARIF output.
4. Upgrade Lokahi, then verify policy manifests and gate digests.
5. Upgrade Abundance only if live settlement is configured; otherwise leave it
   unchanged.
6. Verify old receipts and audit exports from the restored backup.
7. Run the Linux native desktop smoke and the web critical-route checks.

Never move a published tag to reconcile versions. Cut a new patch release.

## What this matrix does not prove

- Arniko and Lokahi external compatibility is blocked on their version drift.
- Abundance live settlement is not exercised by the Dirgha demo or mock billing.
- No HA or multi-tenant isolation claim is made.
