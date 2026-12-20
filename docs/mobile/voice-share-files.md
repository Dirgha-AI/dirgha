# Mobile Voice, Share & Files (M9)

This slice adds the mobile input surfaces: hold-to-talk dictation, share-out,
inbound share intents, and file attachment. It adds no runtime dependencies.
Every native capability is an injectable adapter; when the corresponding
Capacitor plugin is not installed the code reports an honest unavailable state
and the keyboard dictation / `<input type="file">` paths keep working.

## Modules (`mobile/src/`)

| File | Responsibility |
| --- | --- |
| `voice/adapter.ts` | `SpeechAdapter` interface; honest unavailable adapter; Capacitor speech-plugin adapter; Web Speech adapter; auto-selection with a dynamic import that falls back cleanly. |
| `voice/dictation.ts` | Hold-to-talk controller (permission, offline, listening, denied, unavailable, error), one-shot final transcript delivery, cancel, and composer insertion. |
| `voice/views.ts` | Accessible dictation control: labelled button, `aria-pressed`, described-by hint, polite live region, per-state copy. |
| `share/share.ts` | Share-out payload validation (text, URL, files, 20 MiB total) and Web Share / Capacitor Share / unavailable adapters. |
| `share/inbound.ts` | Inbound Android share intent projection, validation (text/url/file, 20 MiB, mime match, basename-only names), dedupe, and the plugin-shaped source boundary. |
| `files/attachment.ts` | Attachment limits, type/size validation, injectable picker/read flow with progress and abort, browser input picker and native plugin picker. |
| `native/plugin-handle.ts` | Cleanup for native plugin listener handles (sync when ready, best-effort for promises). |

## Dictation

- **Baseline is the keyboard microphone.** It needs no permission, no STT cost
  and no code; the placeholder should invite it. In-app dictation is optional.
- **States.** `idle`, `requesting-permission`, `listening`, `denied`,
  `offline`, `unavailable`, `error`. The press flow checks connectivity
  first (offline never touches the microphone), then permission. A `prompt`
  result after a request means the platform only prompts on start (Web
  Speech); anything other than granted or prompt is refused before `start()`.
- **Transcript.** Partial results only update the visible state. The final
  transcript (or the last partial when a take ends without a final) is handed
  to `onTranscript` exactly once. `cancel()` discards the take and never
  inserts it.
- **Insertion.** `insertTranscript` replaces the selection (or appends),
  adds a single separating space only where words would collide, normalises
  CRLF, and returns the new caret position.
<!-- evidence: mobile/src/voice/dictation.test.ts -->
- **Privacy.** Prefer on-device recognition (`onDevice: true` on the start
  options where supported); a cloud recognizer needs explicit consent before
  audio leaves the device. The adapter reports only `on-device`/`cloud`/
  `unknown`, never a guessed mode.

## Share-out

- Payloads must contain text, an http(s) URL, or files. URLs are parsed and
  restricted to `http:`/`https:`; text is capped at 64 KiB; files are capped at
  20 MiB in total, matching the attachment limit.
- `createWebShareAdapter` uses `navigator.share` and `navigator.canShare`.
  File sharing requires a `toFile` converter, because the metadata contract
  cannot fabricate a browser `File`; without one `canShare` is false and
  `share` returns `unavailable` rather than silently dropping the files.
- `createCapacitorShareAdapter` accepts the plugin shape and maps files to
  their content URIs (all files need one). Dismissals map to `cancelled`.
- `loadShareAdapter` prefers the native plugin, then Web Share, then an
  honest unavailable adapter.

## Inbound share (Android intent)

- A small custom plugin projects `ACTION_SEND`/`ACTION_VIEW` into
  `InboundIntent` (`id`, `action`, `type`, `text`, `url`, `file`). This module
  never imports Android code; the shell supplies the plugin.
<!-- evidence: mobile/src/share/inbound.test.ts -->
- **Validation before the composer sees anything:** supported actions only;
  URL fields and URL-only text must be http(s) (script/data/file schemes are
  rejected, not inserted); text strips NUL/C0 controls, keeps tab/newline, and
  is capped at 64 KiB; files need a positive size, at most 20 MiB, an accepted
  mime type, a mime that matches the intent type, and a basename-only name
  (`../../etc/passwd` becomes `passwd`).
- **Delivery.** One pending intent is drained on start and cleared afterwards
  (even when rejected), live intents arrive through the listener, ids are
  deduped across both paths, and intents are handled in arrival order.
  `stop()` removes the listener and prevents further handoff.

## Attach

- `attachFile` picks one file, validates it (20 MiB cap, accepted types,
  non-empty, usable name), reads it with progress, and returns `attached`,
  `empty`, `rejected`, `cancelled` or `failed`.
- Progress is clamped to the validated size, monotonic, and suppressed after
  an abort. Aborting the signal during the read returns `cancelled`; a late
  picker result or late progress event is ignored.
- `createBrowserFilePicker` wraps `<input type="file">` and FileReader;
  `createPluginFilePicker` wraps a native picker plugin shape and forwards its
  read progress. Neither imports a plugin.

## Wiring

When the native plugins are added to `mobile/package.json` (all MIT in the
mobile research inventory), pass them in at the edge:

```ts
import { SpeechRecognition } from "@capacitor-community/speech-recognition";
import { Share } from "@capacitor/share";
const speech = createCapacitorSpeechAdapter(SpeechRecognition);
const share = createCapacitorShareAdapter(Share);
```

Until then `createAutoSpeechAdapter()` and `loadShareAdapter()` resolve to the
web or unavailable implementation without throwing.

## Tests

```bash
npx vitest run --config mobile/vitest.config.ts
npx tsc -p mobile/tsconfig.json --noEmit
```

Coverage: permission granted/denied/offline (dictation and adapter mapping),
20 MiB attach with monotonic progress plus mid-read cancel, file size/type
validation, share-out payload validation and adapter outcomes, inbound
text/url/file parsing with oversize and mime rejection, pending-intent drain,
id dedupe, ordered delivery, listener cleanup, and ARIA output of the
dictation control.
