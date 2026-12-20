# docs/desktop

Purpose: desktop-specific operator docs.

- `RELEASE.md` — downloadable release runbook: local offline validation
  commands, required signing/notarization secrets, release manifest/update
  feed format, proven-vs-unproven matrix and honest gap list.

Invariants: no secrets or competitor names; commands must match the scripts in
`desktop/scripts/`, `scripts/desktop-release-dry-run.mjs` and
`.github/workflows/desktop-release.yml`. Update this file when those paths or
secrets change.

Test/verify command: `node scripts/desktop-release-dry-run.mjs`.
