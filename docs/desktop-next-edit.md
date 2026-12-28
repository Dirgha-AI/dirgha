# Desktop next-edit suggestions

<!-- evidence: desktop/src/features/inspector/FilesPanel.nextEdit.test.tsx -->

Status: implemented in the desktop renderer with a deterministic local
provider and an injectable provider interface. No model-backed provider is
wired yet; a future provider plugs into `NextEditProvider` without changing
the UI or latency pipeline.

## What works

- **Prediction contract** (`desktop/src/features/nextEdit/types.ts`):
  recent diff hunks + cursor + candidate locations in, ranked suggestions
  with a concrete 1-based range edit out.
- **Deterministic ranking** (`ranking.ts`): pure and clock-free. Candidates
  score on introduced/removed identifiers, renames, import -> usage
  transitions, and test <-> implementation file pairs; ties break on path,
  line, column and id.
- **Local provider** (`provider.ts`): turns the open file into candidate
  lines, builds one line hunk per user edit, and calls the ranker.
- **Latency budget** (`latency.ts`): injectable clock and timers. The runner
  aborts the provider at the budget (default 800 ms), reports measured
  latency from the triggering edit (`lastEditAt`) to shown/aborted, and
  ignores any provider resolution that arrives after the deadline.
- **UI** (`NextEditGhost.tsx`, `useNextEdit.ts`, `FilesPanel.tsx`): an
  overlay ghost diff anchored near the predicted line with a small hint
  indicator. Tab or the Accept button applies the edit to the draft; Esc or
  Dismiss clears it. Typing, file switches, disabling the toggle and unmount
  cancel in-flight predictions. Nothing applies without an explicit accept.
- **Shared opt-in setting** (`settings.ts`,
  `NextEditSettingsCard.tsx`): off by default; the checkbox writes
  `editor.inlineCompletions.enabled` through `settings/update`, the same
  preference inline ghost text uses. No localStorage and no content
  telemetry.

## What is mock-only / missing

- The default provider is a deterministic local ranker over the open file,
  not a learned next-edit model. Cross-file paired changes need a richer
  candidate source (or an injected provider) that supplies candidate lines
  from other files.
- The settings card writes the shared preference patch. The app-server
  config model/validation for the `editor` root belongs to the ghost-text
  settings slice; until that lands the server rejects the patch and the
  Settings dialog surfaces the error (fail closed).
- The overlay is a DOM layer positioned from the predicted line at the
  editor's configured 20 px line height; it does not yet follow editor
  scrolling inside a long file.

## Verification

From `desktop/`:

```bash
npx vitest run src/features/nextEdit src/features/inspector/FilesPanel.nextEdit.test.tsx src/features/settings/NextEditSettingsCard.test.tsx
npx tsc --noEmit -p desktop/tsconfig.json
```

The latency test runs 20 fake-provider samples on an injectable clock and
asserts p95 < 800 ms, then proves a hanging provider is aborted at the
budget and a late resolution produces no ghost text.
