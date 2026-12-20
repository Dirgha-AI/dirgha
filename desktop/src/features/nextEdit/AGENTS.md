# Next-edit suggestions (desktop)

Purpose: predict the next edit location(s) from recent diff hunks and the
cursor, rank candidates deterministically, and show an opt-in inline ghost
diff that only applies on an explicit accept (Tab or the Accept button).

Entry points:
- `types.ts` — shared request/suggestion/provider contracts.
- `settings.ts` — reads the shared `editor.inlineCompletions.enabled`
  preference (same toggle as inline ghost text) and builds the update patch.
- `ranking.ts` — pure deterministic candidate ranking and paired-change
  reasons (rename, import -> usage, test -> implementation).
- `provider.ts` — deterministic local provider, candidate builder from text,
  line-diff hunk builder.
- `latency.ts` — injectable clock/timer budget runner and p95 helper.
- `applyEdit.ts` — pure range replacement used only on accept.
- `useNextEdit.ts` — React session state; cancels superseded requests and
  drops late results.
- `NextEditGhost.tsx` / `NextEdit.module.css` — overlay ghost diff + hint.

Invariants:
- Opt-in: when the shared preference is off, no provider call is issued.
- Never apply without an explicit accept; dismiss/next edit only clears.
- Every request is aborted at the latency budget (default 800 ms); a late
  provider resolution must not produce ghost text.
- Ranking is pure and stable: score desc, then path, line, column, id.
- No editor content is logged or persisted by this module.

Test command (from `desktop/`):
`npx vitest run src/features/nextEdit src/features/inspector/FilesPanel.nextEdit.test.tsx src/features/settings/NextEditSettingsCard.test.tsx`
