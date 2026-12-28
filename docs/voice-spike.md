# Voice spike: provider-agnostic realtime session state machine

<!-- evidence: src/voice/__tests__/realtime.test.ts -->

**Status: spike — not shipped.** This document specifies a state machine
over a provider seam. It does not ship a provider integration, captures
no audio, and claims no realtime latency. There is no network call, no
audio-device access, and no desktop or CLI behaviour change in this
slice. Code lives in `src/voice/realtime.ts` (interface + session
controller) and `src/voice/localFallback.ts` (deterministic simulated
provider for tests and demos). Tests live in
`src/voice/__tests__/realtime.test.ts`.

The existing voice paths are unrelated and unchanged:

- `desktop/src/features/execution/useDictation.ts` — push-to-talk: record
  locally, upload the clip on stop, transcribe, insert at the caret.
  Configured from Settings → General → Voice input (dictation)
  (`desktop/src/features/settings/DictationSettingsCard.tsx`), which writes
  the user-level `dictation` block through `settings/update` and can test the
  saved endpoint; the composer re-reads `dictation/status` when that block
  changes.
- `src/cli/slash/voice.ts` — `/voice`: record for N seconds, transcribe,
  submit as prompt.

This spike is the streaming-shaped counterpart of those file-based
paths: a session that moves through listening, thinking and speaking
while a provider streams events. Nothing here is wired to a microphone
or a speaker.

## Interface

```ts
interface AudioChunk {
  /** Caller-assigned, unique per session. Used for at-most-once delivery. */
  chunkId: string;
  data: Uint8Array;
  sampleRateHz?: number;
}

interface VoiceProvider {
  readonly id: string;          // e.g. "local-fallback"
  readonly simulated: boolean;  // true only for simulated providers
  connect(): Promise<void>;
  sendAudio(chunk: AudioChunk): Promise<void> | void;
  receiveEvent(handler: (event: ProviderVoiceEvent) => void): () => void;
  interrupt(): Promise<void> | void;
  close(): Promise<void> | void;
}
```

Provider events carry `providerId`, `simulated`, and a per-connection
monotonic `seq` starting at 1: `user_speech_started`,
`partial_transcript`, `final_transcript`, `assistant_thinking`,
`assistant_delta`, `assistant_audio`, `assistant_complete`,
`disconnected`, `error`.

Every session event the controller emits carries `sessionId`,
`providerId`, and `simulated`. Controller-generated transitions (for
example `state_changed`) are stamped with the attached provider's
identity, so fallback output is always labelled and can never be
silently mistaken for a real provider.

## State machine

Session states: `idle → connecting → listening → thinking → speaking`,
with `error` and `closed` reachable from any state (cleanup is never
blocked by the happy path).

```text
idle ──► connecting ──► listening ◄──► thinking
                           ▲              │
                           │              ▼
                speaking ──┘        speaking ──► listening
                             ▲              ▲
               assistant_delta / audio   final_transcript ──► thinking
```

| Event | Effect |
|---|---|
| `start()` / reconnect success | `→ connecting → listening` |
| `final_transcript` | `listening → thinking` |
| `assistant_thinking` | `→ thinking` |
| `assistant_delta`, `assistant_audio` | `→ speaking` |
| `assistant_complete` | `speaking / thinking → listening` |
| `user_speech_started`, partial while `speaking`/`thinking` | barge-in: cancel turn, `→ listening` |
| `interrupt()` | barge-in: cancel turn, `→ listening` |
| `disconnected` | `→ connecting`, reconnect, flush buffered audio, `→ listening` |
| provider `error` / throw | `→ error`, unsubscribe, close provider, drop buffers |
| `close()` | `→ closed` from any state; idempotent |
| elapsed > `maxSessionDurationMs` | `session_expired`, then `closed` (reason `max_duration`) |

Controller guarantees:

- **Barge-in.** New user speech or `interrupt()` during a turn cancels
  the current assistant turn: `provider.interrupt()` is called, the turn
  id is remembered, late events for that turn are dropped, and the
  session returns to `listening`.
- **Ordering.** Events are deduped on `${epoch}:${seq}`, where `epoch`
  bumps on every successful (re)connect. Duplicate sequence numbers are
  dropped. Per utterance, stale partials (sequence below the latest
  partial) and any partial or final after the final transcript are
  dropped without reordering the accepted stream.
- **Reconnect without duplicate audio.** Audio sent while disconnected
  is buffered in order. Already-delivered chunk ids are remembered for
  the session, so the post-reconnect flush sends each buffered chunk
  exactly once and never replays delivered audio.
- **Maximum session duration.** Checked on every `sendAudio` and every
  provider event, plus a public `checkDuration()` the host must tick
  for quiet sessions. Default budget is 10 minutes.
- **Provider identity.** No event clears `providerId`/`simulated`, and
  the local fallback always reports `simulated: true` with
  `[simulated …]` text markers and zero-byte assistant audio.

## Local fallback

`LocalFallbackProvider` emits one canned turn per first audio chunk of
an utterance (`utt-1`/`turn-1`, …), one event per microtask, with
`step()` available to tests that need to pause mid-utterance. It
records accepted chunks for inspection (`sentChunkIds`) and supports
`simulateDisconnect()` / `simulateError()` for reconnect and cleanup
tests. After `close()`, `connect()` throws: a closed provider is not
revived. It never captures audio; its transcripts are fixed strings.

## Provider acceptance criteria

A real provider may be added only when it meets all of these:

1. `receiveEvent` handlers stay registered across `connect()` and
   disconnect/reconnect cycles (the controller subscribes once).
2. Monotonic `seq` per connection, `providerId` stamped on every
   event, `simulated: false` only when the events carry real model
   output (never for canned or cached output).
3. `interrupt()` cancels pending assistant output; `close()` stops
   emission and releases resources. Late events after either are a
   bug in the provider.
4. Disconnect is signalled with a `disconnected` event, not silence;
   `connect()` after disconnect re-establishes the connection.
5. Consent and privacy requirements below are satisfied before any
   audio leaves the device.

No provider is bundled or implied by this spike.

## Latency budget targets (unmeasured)

Targets only — **none of these numbers has been measured**, and this
spike claims no realtime behaviour. Budgets would be measured on named
hardware with published raw samples before any latency claim is made.

| Segment | Spike target | Measured |
|---|---|---|
| Speech-start → first partial transcript | < 300 ms | unmeasured |
| Final transcript → first assistant audio | < 800 ms | unmeasured |
| Barge-in → assistant audio stops | < 250 ms | unmeasured |
| Reconnect (immediate attempt) → listening | < 500 ms | unmeasured |
| Session overhead per event (state machine) | < 1 ms | unmeasured |

## Privacy and consent requirements

- **Explicit consent before capture.** No microphone access, audio
  capture, or audio upload happens before the user grants consent for
  that session. Consent state, not just device availability, gates
  start.
- **Visible state.** While a session is active, the UI shows that
  listening is in progress, including the provider id and simulated
  label, so the user can tell a demo from a real provider.
- **No silent substitution.** Falling back to the local fallback (or
  any provider) must be visible; session events keep the provider
  identity, and the fallback never presents canned output as real.
- **Data handling.** Audio and transcripts leave the device only to
  the consented, named provider for that session. Retention, training
  use, and subprocessor handling are the provider's documented terms,
  surfaced before consent. The local fallback retains nothing.
- **Retention and deletion.** Session ends (`closed`/`error`) drop
  buffered audio and close the provider. Transcripts kept for display
  are kept only under the same retention rules as the rest of the
  workspace.
- **Opt-out.** Closing the session, revoking microphone access, or
  interrupting a turn immediately stops capture and assistant audio.

## Known limits / non-goals

- No provider integration, no network transport, no audio devices.
- No desktop or CLI wiring; `useDictation` and `/voice` are unchanged.
- No latency, quality, or language claims. All targets above are
  unmeasured.
- No concurrency beyond one session per controller; each controller
  owns its provider subscription until it closes.

## Verification

```sh
npx vitest run src/voice/__tests__/realtime.test.ts
npm run typecheck
```
