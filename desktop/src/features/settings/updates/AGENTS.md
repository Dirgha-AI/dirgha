# desktop/src/features/settings/updates

Purpose: injectable, network-free update policy for the desktop Updates card.

- `semver.ts` — SemVer 2.0.0 precedence (incl. prereleases, build metadata).
- `updateChannel.ts` — channel acceptance, deterministic staged rollout,
  `checkForUpdate`, `checkForUpdateFromManifest`, consent-gated
  `installUpdate`, download-progress fixture, error classification.
- `releaseManifest.ts` — fail-closed validator for the release manifest format
  in `desktop/release-manifest.json` (hashes, sizes, signatures, channels,
  HTTPS URLs, downgrade refusal).

Entry points: `checkForUpdateFromManifest`, `installUpdate`,
`validateReleaseManifest`. No network, clock or storage access here; callers
inject fetchers.

Test command:
`cd desktop && npx vitest run src/features/settings/updates/`
