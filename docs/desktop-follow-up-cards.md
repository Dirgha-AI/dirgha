# Desktop follow-up cards

<!-- evidence: desktop/src/features/recommendations/RecommendationCards.test.tsx -->

After a Turn finishes, the desktop offers two to four follow-up prompts as
cards above the composer — "Add tests", "Explain the diff", "Open changed
file", and so on. A card is a *prompt*, not an action: accepting one puts its
text in the composer draft and focuses the prompt, and the reader decides
whether to send it. Dismissing a card removes it for that Turn.

Code: `desktop/src/features/recommendations/`.

## What the reader sees

| Moment | What happens |
| --- | --- |
| Turn finishes | The newest finished Turn's transcript is reduced to a small context and the provider is asked once. |
| Cards appear | Two to four chips sit between the conversation and the Goal rail, inside the composer region, so the conversation's clearance grows with them instead of scrolling under them. |
| Accept | The prompt is inserted at the composer caret (an existing draft is kept), focus moves to the prompt, and the card is hidden. An "Open changed file" card also opens the inspector's changes surface. |
| Dismiss | The card is hidden for this Session. The draft is untouched. |
| A new Turn starts | Every card and every pending provider request is dropped; nothing is shown while a Turn is streaming. |
| Switching Sessions | Dismissals do not travel; the next Session starts fresh. |

The row is not a dialog and takes no focus on its own. Each card has two
ordinary buttons — accept and dismiss — reachable with Tab. Arrow keys move
between cards, Escape dismisses the focused card and moves focus to the card
that took its place, or back to the composer when none is left. The row never
covers the composer and never submits anything.

## The provider seam

`RecommendationProvider` (`types.ts`) is the only generation boundary:

```ts
interface RecommendationProvider {
  recommend(request: {
    context: RecommendationContext;
    signal?: AbortSignal;
  }): Promise<Recommendation[]>;
}
```

`RecommendationContext` is derived from the transcript alone
(`context.ts`): how the Turn ended, its instruction, the paths it changed,
whether it recorded a diff, the last command it ran, its last test outcome,
and whether it failed. Building it reads no files, calls no model and does no
network I/O.

- **The app** uses `createLocalRecommendationProvider` (`localProvider.ts`):
  deterministic ordered rules, so the same transcript always produces the
  same cards. Ordering follows what a reader most likely wants next after
  that shape of answer — a failure leads with "Diagnose the failure", edits
  without tests lead with "Add tests", a command-only Turn leads with a
  re-run, and a plain explanation falls back to "Summarize the outcome" and
  "What should I do next?".
- **Tests** inject fakes: one that resolves on demand, one that rejects, one
  that throws before returning a promise, and one that returns malformed
  cards.
- **A model-backed provider** can join later without the surface changing.
  It must keep the same guarantees: no answer while aborted, no tearing the
  composer down when it fails.

## Failure behaviour

Fail closed and stay quiet:

- A provider that rejects, throws synchronously, or returns something that
  is not a list of well-formed cards produces **no cards** and no error
  banner. The composer is untouched.
- Cards with an unknown kind, an empty title or prompt, a duplicate id, or
  more than four entries are dropped. A card is a prompt someone will send,
  so a malformed one is discarded rather than rendered.
- An answer that lands after a newer Turn started, or after the reader left
  the Session, is ignored.
- No provider call is made while a Turn is queued, running or waiting for
  approval, nor when the shell is busy.

## Widths and layout

The row subscribes to the shell's existing breakpoints
(`app/layout.ts`), so it agrees with the rest of the desktop:

| Width | Layout |
| --- | --- |
| ≤ 720 px | `stacked` — one card per row, titles wrap |
| ≤ 1180 px | `wrap` — two balanced columns |
| wider | `row` — chips flow on one line |

Nothing is width-gated away: every card and its dismiss button stay in the
DOM at every width, so the keyboard path and the acceptance tests hold at
320, 768 and 1440 px.

## Tests

`desktop/src/features/recommendations/*.test.ts(x)`:

| File | Covers |
| --- | --- |
| `context.test.ts` | newest finished Turn, active Turns, changed paths, commands, test outcomes, failures, other Turns' items, caps |
| `localProvider.test.ts` | rule ordering per shape, always two to four cards, deterministic output, no network, abort |
| `useRecommendations.test.tsx` | generation from context, silence while streaming, silent provider failure, accept/dismiss, stale answers, Session reset, output filtering |
| `RecommendationCards.test.tsx` | 320/768/1440 layouts, accept and dismiss by name, arrow keys, Escape focus handoff, hidden while busy |
| `recommendationComposer.test.tsx` | accepting inserts (and appends beside) the prompt, never sends, dismiss keeps the draft, composer stays usable, no cards while streaming |

Run them with:

```bash
cd desktop && npx vitest run src/features/recommendations
```
