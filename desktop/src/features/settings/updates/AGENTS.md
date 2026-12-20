# desktop/src/features/settings/updates

Purpose: injectable, network-free update policy for the desktop Updates card.

- `semver.ts` — SemVer 2.0.0 precedence (incl. prereleases, build metadata).
- `updateChannel.ts` — channel acceptance, deterministic staged rollout,
  `checkForUpdate`, `checkForUpdateFromManifest`, consent-gated
  `installUpdate`, download-progress fixture, error classification.
- `releaseManifest.ts` — fail-closed validator for the release manifest format
  in `desktop/release-manifest.json` (hashes, sizes, signatures, channels,
  HTTPS URLs, downgrade refusal).
- `releaseNotes.ts` / `releaseNotesSurface.tsx` — release-notes view model
  and safe surface: manifest `notesUrl` validated as HTTPS and rendered as a
  `noopener noreferrer` link; inline notes rendered as escaped text only.
- `updateRollback.ts` — honest post-failure rollback policy: offers rollback
  to a strictly older previous version and reports success only after the
  injected restore resolves.

Entry points: `checkForUpdateFromManifest`, `installUpdate`,
`validateReleaseManifest`, `releaseNotesView`, `ReleaseNotes`,
`rollbackOfferAfterFailure`, `rollbackUpdate`. No network, clock or storage
access here; callers inject fetchers and restore steps.

Test command:
`cd desktop && npx vitest run src/features/settings/updates/`
