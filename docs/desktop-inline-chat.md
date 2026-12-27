# Desktop inline editor chat

<!-- evidence: desktop/src/features/workbench/inlineChat/InlineChatHost.test.tsx -->

Inline editor chat in the desktop workbench: select a range (or place the
cursor), press the inline-chat chord (`Ctrl/Cmd+K` by default), describe the
edit, and watch a proposal stream in as a line diff. Nothing touches the
document until **Accept**.

Code: `desktop/src/features/workbench/inlineChat/`.

## The flow

| Step | What happens |
| --- | --- |
| Open | The chord is captured on the editor wrapper. The document, selection and cursor are read **once** and frozen for this popover. |
| Prompt | A small popover anchored to the editor takes the instruction. The selected text is part of the request context. |
| Stream | An injected adapter receives the request and reports text chunks; each chunk updates the diff preview. |
| Accept | The proposal replaces the captured range with exactly the streamed final text. |
| Reject | The popover closes; the document is untouched. |
| Retry | The same prompt and the same captured context run again; late chunks from the abandoned run are ignored. |
| Cancel / Escape | The run is aborted and the popover closes; nothing is written. |

The host refuses an accepted edit when the document changed since the
popover opened (offsets from a stale snapshot would land in the wrong
place), so a background refresh can never turn an accept into a misplaced
edit.

## The adapter seam

`InlineEditAdapter` (`inlineEdit.ts`) is the only model boundary:

```ts
type InlineEditAdapter = (
  request: InlineEditRequest,          // prompt + document + selection + edit range
  stream: { signal: AbortSignal; onChunk(text: string): void },
) => Promise<string>;                  // resolves with the final proposal
```

- **Tests** use a fake adapter that settles only when the test says so, so
  chunked delivery, retry races and cancel are deterministic.
- **The app** uses `createRuntimeInlineEditAdapter`: the app server has no
  bare completion endpoint, so one request runs as a normal Turn in its own
  ephemeral Session. That Session is created read-only before the model
  runs, streams `item.delta` text, is interrupted on abort, and is deleted
  afterwards. A future dedicated completion method only changes this file.

## Editor surface

`InlineChatHost` talks to an `InlineChatSurface` (read document, read
selection, read cursor, apply one edit, focus), not to Monaco. The workbench
supplies the Monaco-backed surface; tests use a plain textarea surface, so
the whole keyboard flow is exercisable without a real editor.

## Keyboard and accessibility

- `Ctrl/Cmd+K` (configurable in Settings → Sessions) opens the popover. The
  chord is captured before the editor and stops there, so the global
  command palette does not also toggle behind the popover. Elsewhere in the
  app the palette keeps its own shortcut.
- `Enter` sends, `Shift+Enter` adds a line, `Ctrl/Cmd+Enter` accepts once a
  proposal is ready, `Escape` closes.
- Accept / Retry / Reject / Cancel are ordinary buttons, reachable by Tab.
- The popover uses the shared `Dialog` primitive: focus moves to the prompt,
  Tab stays inside, and focus returns to the editor on close. The selection
  is never changed by the flow.
- The diff rows announce "Added line" / "Removed line" / "Unchanged line"
  to screen readers; line numbers are decorative.
- Layout adapts to the host pane width: compact (<480px) drops line numbers
  and the path, wide (≥1100px) shows the path and a wider reading area.

## Honest limits

- One request at a time per editor; the popover is modal within the wrapper
  while open.
- The runtime adapter requires a project-backed Session; without one the
  chord opens the popover, which says inline chat is not available instead
  of faking a proposal.
- Read-only editors (untrusted folder, active Turn, truncated file) do not
  open inline chat.
- Diff previews are capped at 400 rows; Accept still applies the whole
  proposal.

## Verification

```sh
cd desktop
npx vitest run src/features/workbench/inlineChat
npx tsc --noEmit
```

The suite covers the line diff, prompt/extraction, keybinding storage and
parsing, the lifecycle hook (streaming, accept-once, reject, retry races,
cancel, missing adapter, unmount), the host at 320/768/1440 widths, a
chunk-by-chunk streaming update, keyboard-only accept, Escape and
outside-press dismissal with focus restoration, selection preservation, and
no document mutation before Accept. The runtime adapter is tested against a
fake runtime for read-only Session creation, streaming, abort and failure.
