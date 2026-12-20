# docs/desktop

Purpose: desktop operator/evidence docs.

- `VISUAL-EVIDENCE.md` — rendered screenshot matrix (320/768/1440), how to
  regenerate via `desktop/scripts/desktop-screenshots.mjs`, and the
  real-shell vs fixture-data honesty note.
- `RELEASE.md` — downloadable release runbook: local offline validation
  commands, required signing/notarization secrets, release manifest/update
  feed format, proven-vs-unproven matrix and honest gap list.

Invariants: no secrets or competitor names; commands must match the scripts in
`desktop/scripts/`, `scripts/desktop-release-dry-run.mjs` and
`.github/workflows/desktop-release.yml`. Update this file when those paths or
secrets change.

Test/verify command: `node scripts/desktop-release-dry-run.mjs`.
