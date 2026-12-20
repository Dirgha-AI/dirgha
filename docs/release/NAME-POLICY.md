# Competitor-Name Policy for Vendored Trees

This document records how the neutral-name release gate
(`scripts/release/check-competitor-names.mjs`, denylist
`scripts/release/names.denylist.txt`) treats competitor/product names that live in
**vendored upstream source** rather than in Dirgha-authored files. Charter rule:
competitor names must not appear in pushed artifacts; internal research docs may
name them. Our own authored code, comments, docs and extension text are scrubbed to
neutral descriptions. Vendored third-party source is a deliberate exception and is
documented here rather than edited.

## Vendored trees that contain denylisted names

Only one vendored tree contains denylisted names in a shipped path:

| Vendor tree | Upstream | Version / pin | Licence | Shipped hits |
|---|---|---|---|---|
| `app_server/_upstream/` | `HKUDS/DeepCode` (Data Intelligence Lab @ HKU) | `2.5.0`, commit `54f8a5d97aac1a9bd59ec8e3560adca80788cb9e` | MIT (`app_server/_upstream/LICENSE`) | 77 |

Breakdown of the 77 hits by term:

| Term | Hits |
|---|---|
| `Codex` | 53 |
| `Claude Code` | 22 |
| `Cursor` | 2 |

They are concentrated in upstream-authored docstrings, source comments and the
bundled `core/skills/builtin/skill-creator/` skill content (32 hits in
`core/skills` alone). None of them are in Dirgha-authored copy.

No other vendored tree (`vendor/qmd`, `vendor/rtk`, `crates/*`, `packages/*`)
contains denylisted names in a shipped path.

## Why they are retained (attribution / licence)

- `app_server/_upstream/` is a verbatim import of the pinned `HKUDS/DeepCode`
  runtime, recorded in `app_server/_upstream/PROVENANCE.json`. The import is
  deliberate and auditable: 286 files had absolute imports namespace-rewritten
  to `app_server._upstream.*`, plus exactly three named post-rewrite patches.
- The upstream `LICENSE` (MIT) requires the copyright and permission notice to be
  preserved in all copies or substantial portions. Editing the vendored source —
  including its docstrings and skill content — would create a fourth, unrecorded
  divergence from the pin and weaken the provenance guarantee we rely on when
  re-importing upstream releases.
- These names describe **how upstream behaves and interoperates** (for example,
  config fields and session formats upstream reads and writes). Rewriting them to
  neutral wording would misdescribe upstream semantics and is out of scope for a
  vendor-verbatim tree.

## Distribution in release artifacts

Yes — the vendored runtime is distributed. `desktop/scripts/build-sidecar.py`
freezes `app_server/_upstream/**` into the PyInstaller `onedir` bundle shipped as a
Tauri resource in the desktop app, and explicitly copies these data trees:

- `app_server/_upstream/core/skills/builtin` (contains the 32-hit `skill-creator` content),
- `app_server/_upstream/core/application/goal_prompts`,
- `app_server/_upstream/core/mcp/presets.json`.

The source is not the raw Markdown a user edits; it is frozen Python modules plus
bundled data that the app-server runtime needs to serve delegated JSON-RPC
methods.

## Resolution

**Neutralise at build time.** The `_upstream` tree stays MIT-licensed,
verbatim-vendored and provenance-pinned *in git* — so the import is still a
clean, auditable pin and the MIT notice in `app_server/_upstream/LICENSE` plus
`PROVENANCE.json` remain untouched. At *build* time, before the desktop
PyInstaller freeze, `desktop/scripts/build-sidecar.py` runs
`scripts/release/neutralise-vendored-names.mjs`, which copies `app_server/_upstream`
into the build output and rewrites **only** the human-readable text — source
comments, Python docstrings, prose string literals and Markdown / text data —
to neutral wording. It never touches identifiers, imports, type annotations or
single-token string literals, preserves every copyright/licence header (including
the upstream MIT notice) byte-for-byte, and is deterministic and idempotent.

The shipped artifact is therefore built from the neutralised copy, while the
git source and its attribution surfaces (`LICENSE`, `NOTICE`,
`THIRD_PARTY_NOTICES.md`, `PROVENANCE.json`) remain verbatim. This is the
third option below ("neutralise vendored comments"), realised without creating a
divergence from the pin: the divergence exists only in the throwaway build copy,
never in the repository.

The neutraliser verifies its output with the same denylist and whole-word
matching as `check-competitor-names.mjs` and fails the build if a shipped name
remains. The gate itself only matches a name as a *standalone* word, so a
qualified code symbol such as `sqlite3.Cursor` (the stdlib type, not the product)
is not a competitor mention and does not fail the gate.

For reference, the options considered were, in order of preference:

1. **Teach the gate to classify vendored trees** the way it already classifies
   legal-attribution files (report "retained with attribution" instead of
   "shipped product copy").
2. **Bundle-derived filtering**: exclude the non-executable `skill-creator`
   skill Markdown from the desktop data bundle while keeping the frozen modules.
3. **Neutralise vendored comments**: rewrite non-licence docstrings and skill
   content to neutral wording. (Chosen, at build time.)

We deliberately do **not** edit `LICENSE`, THIRD_PARTY_NOTICES.md, CREDITS.md,
PROVENANCE.json or NOTICE — those are the attribution surfaces the charter
protects.

## Status after the build-time neutralisation

| Category | Before | After |
|---|---|---|
| (a) Dirgha-authored shipped (code/comments/docs/extension) | 40 | 0 |
| (b) Vendored upstream shipped (`app_server/_upstream`) | 77 | 0 (neutralised at build time) |
| (c) Generated shipped | 0 | 0 |
| (d) Internal research / legal / tests (non-shipped) | 14 | 8 |

The 8 remaining non-shipped hits are the allowed surfaces: `CREDITS.md`,
`THIRD_PARTY_NOTICES.md`, `docs/release/desktop-science-inspector-m37.md`, and
test-file comments in `__tests__/`.

Shipped-path hits from categories (a), (b) and (c) are now **0**.