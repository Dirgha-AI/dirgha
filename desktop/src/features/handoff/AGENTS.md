# `desktop/src/features/handoff/` — local session handoff

Purpose: **"Continue on another device"**. Export the open Session as one
versioned JSON document, copy it or save it, and validate a document arriving
from another Dirgha surface before anything is applied. Nothing is uploaded and
no app-server method is called on either side.

| Module | Responsibility |
|---|---|
| `handoffBundle.ts` | `dirgha.session-handoff/1` types, build from Session state, secret redaction, serialise, size/format/version validation |
| `HandoffDialog.tsx` | Send/Receive dialog: summary, clipboard, file save/open, validation errors, continuation |
| `handoffBundle.test.ts` | Round-trip, redaction, malformed/oversize/unknown-version rejection |
| `HandoffDialog.test.tsx` | 320/768/1440 DOM flow, copy/save seams, import validation |

Invariants:

- **Fail closed.** An unknown `format` or `schemaVersion`, a malformed or
  oversized document, an unexpected field, an invalid message shape or a
  credential-looking value is rejected with a named `HandoffError` code. Never
  partially import, never "best effort" a version this build does not know.
- **No secrets leave.** `buildSessionHandoff` redacts credential-looking values
  in every carried string and counts them; `serializeSessionHandoff` and
  `parseSessionHandoff` re-scan the whole document and refuse to proceed if a
  secret survives. Raw tool payloads and reasoning summaries are never carried.
- **Only supported fields.** Import rebuilds the bundle from validated fields;
  extra keys are an error rather than a silent drop. Round-trip of an exported
  bundle is byte-identical.
- **Local and deterministic.** No network, no runtime call, no clock inside the
  builder (`now` is injected, tests pin it). Clipboard and file seams are
  injected so tests do not depend on browser permissions.
- **Bounded.** `HANDOFF_MAX_BYTES` (512 KiB) is enforced before parse on import
  and before return on export; `HANDOFF_MAX_MESSAGES` bounds the transcript.

Extending the format:

1. Bump `HANDOFF_SCHEMA_VERSION` only for a breaking change; add the field to
   `BUNDLE_KEYS`/`SESSION_KEYS`/`MESSAGE_KEYS`, `parseDocument`, the builder and
   the round-trip test together.
2. A new carrier (a different surface) must still export `format` +
   `schemaVersion` first, so an older Desktop can name the version it cannot
   read.

Test command:

```bash
cd desktop && npx vitest run src/features/handoff
```

Remains: an imported bundle's conversation is shown and its last request seeds
a new local Session; replaying the full transcript into the runtime needs an
app-server import verb.
