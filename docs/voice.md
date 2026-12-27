# Voice: `dirgha voice` and `/voice`

`dirgha voice` records speech (or reads an audio file), transcribes it through
a provider chain, and optionally speaks the result back. `/voice` in the
interactive REPL and TUI uses the same engine and submits the transcript as
the next prompt.

The voice engine lives in `src/voice/`. It was ported from Sancho's voice
code: provider adapters and fallbacks, streaming plumbing, the dictation
state machine, read-back TTS, voice intents and the speech-pack catalogue.
No new npm dependencies were added.

## Quick start

```sh
dirgha voice                      # record 10 s, transcribe, print text
dirgha voice "explain this"       # record, transcribe, append prompt, send to ask
dirgha voice --file clip.wav      # transcribe an existing file (no recording)
dirgha voice --list               # list audio input devices
dirgha voice --models             # providers, models, availability, licences
dirgha voice engines              # engines + offline speech packs
dirgha voice --packs              # offline speech packs and install status
```

Existing behaviour is unchanged: with no flags `dirgha voice` records 10
seconds and prints the transcript; a trailing prompt is appended to the
transcript and sent to `dirgha ask`. `--list` was documented before but not
implemented; it now lists capture devices (`arecord -l` on Linux, ffmpeg
avfoundation/dshow elsewhere).

## Speech-to-text providers

| Provider | Id / alias | Credentials | Default model | Notes |
|---|---|---|---|---|
| Groq Whisper | `groq` | `GROQ_API_KEY` | `whisper-large-v3-turbo` | First in the default chain; verbose_json segments give confidence |
| OpenAI | `openai` | `OPENAI_API_KEY` | `whisper-1` | `gpt-4o-transcribe`, `gpt-4o-mini-transcribe` also listed |
| OpenRouter audio | `openrouter`, `openrouter-audio` | `OPENROUTER_API_KEY` | `openai/whisper-large-v3-turbo` | Multipart transcription endpoint |
| Self-hosted speech service | `sancho-speech`, `speech` | `DIRGHA_SPEECH_URL` or `--base-url` | `whisper-small` | `POST /v1/stt`; forwards confidence/segments only when the service sends them |
| Custom Whisper endpoint | `whisper-http`, `whisper` | `DIRGHA_WHISPER_URL` (+ `DIRGHA_WHISPER_API_KEY`) or `--base-url` | `whisper-1` | Any OpenAI-compatible `/audio/transcriptions` endpoint |
| Local whisper.cpp | `local-whisper`, `whisper.cpp` | `whisper-cli` on PATH + model file | `ggml-base.en.bin` | `--model /path/to/ggml-*.bin` or `DIRGHA_WHISPER_MODEL`; confidence stays `null` |
| Local parakeet-mlx | `local-parakeet`, `parakeet` | `parakeet-mlx` on PATH (Apple Silicon) | `mlx-community/parakeet-tdt-0.6b-v3` | Matches the desktop app's local dictation contract |
| Sarvam Saaras | `sarvam` | `SARVAM_API_KEY` | `saaras:v4` | Realtime streaming contract from Sarvam's API reference; not live-verified in this build |

### Selection and fallback

- **No `--provider`:** the chain is the configured provider
  (`DIRGHA_VOICE_PROVIDER` or `~/.dirgha/config.json` `voice.provider`), then
  `groq → openai → openrouter → sancho-speech → whisper-http → local-whisper →
  local-parakeet → sarvam`, skipping any provider that is not configured. A
  provider that fails (HTTP error, timeout, empty transcript) is recorded and
  the next candidate is tried.
- **Explicit `--provider` (alias `--engine`):** strict — only that provider is
  tried, and a missing key, binary, model or base URL fails before recording.
- **`--model` without `--provider`:** the provider is inferred from the model
  id or path (for example `whisper-1` → `openai`, `openai/whisper-large-v3` →
  `openrouter`, a `ggml-*.bin` path → `local-whisper`).
- **`--language` (alias `--lang`):** language hint, default `en`; falls back to
  `DIRGHA_VOICE_LANGUAGE`, then the config file.

`--verbose` prints each attempt (`provider/model ok|failed (code) Nms`) to
stderr. `--json` prints one machine-readable object on stdout:

```json
{
  "text": "hello world",
  "status": "accepted",
  "provider": "groq",
  "model": "whisper-large-v3-turbo",
  "confidence": 0.9,
  "language": "en",
  "segments": [{ "text": "hello", "startMs": 0, "endMs": 400, "confidence": 0.9 }],
  "attempts": [{ "provider": "groq", "model": "whisper-large-v3-turbo", "ok": true, "durationMs": 412 }],
  "streamed": false,
  "telemetry": [{ "surface": "cli", "locale": "en", "adapter": "groq", "outcome": "accepted", "atMs": 0, "durationMs": 412 }]
}
```

## Confidence and repair

Whisper `verbose_json` reports `avg_logprob` per segment; the engine exposes
`exp(avg_logprob)` as the segment confidence and the worst segment as the
transcript confidence. It is a tightening signal, not a calibrated accuracy
claim. Providers that do not return segments (OpenRouter audio, local engines,
sancho-speech without segments) leave confidence `null`.

The dictation state machine (`src/voice/dictation.ts`) sends a transcript to
repair instead of accepting it when it is empty or its confidence is below
`0.55`. On repair the CLI prints the reason and the heard text to stderr,
exits `1`, and never sends the transcript to `dirgha ask`. With `--json` the
result has `"status": "repair"` and a `repairReason` (`low_confidence`,
`no_speech` or `empty`).

## Streaming

`--stream` (alias `--streaming`) prints interim transcripts (`… text`) and
final transcripts (`✓ text`) to stderr. Providers with a native stream
(Sarvam realtime) emit their own interim/final events; every other provider
is served by its batch call as a single final event, with no invented
interims and no invented confidence. `streamed` in the JSON result is `true`
only when the provider streamed natively.

## Recording

- `--seconds <n>` (alias `--duration`): fixed-length recording, default 10,
  allowed range 1–300.
- `--auto-stop` (alias `--vad`): stream raw PCM16 and stop after ~3 s of
  silence once speech has been heard (RMS threshold 0.02), flush after 12 s
  with no speech, and cap the take at 60 s. The captured PCM is wrapped in a
  WAV container. `no_speech` exits `1`.
- `--device <name>`: input device passed to the recorder (see `--list`).
- Recorders: `arecord` (Linux), `sox` (macOS), `ffmpeg` (any platform; ALSA on
  Linux, AVFoundation on macOS, dshow on Windows).

## Text-to-speech

`--speak` reads the transcript back; `--out <path>` saves the synthesized
audio (and implies synthesis even without `--speak`).

| TTS provider | Id / alias | Credentials | Default model | Notes |
|---|---|---|---|---|
| OpenAI TTS | `openai-tts`, `openai` | `OPENAI_API_KEY` | `gpt-4o-mini-tts` | `POST /v1/audio/speech`, mp3 |
| HeyGen Voice Turbo via OpenRouter | `openrouter-tts`, `openrouter`, `heygen` | `OPENROUTER_API_KEY` | `heygen/heygen-voice-1-turbo` | Raw PCM16 wrapped into WAV; 2500-char cap; voice `bram` (default), role `kamala` → `nadine`; `DIRGHA_TTS_VOICE` overrides the non-kamala voice |
| Self-hosted Piper | `sancho-speech-tts`, `sancho-speech` | `DIRGHA_SPEECH_URL` or `--base-url` | `piper-hi-pratham` | `POST /v1/tts` |
| Sarvam Bulbul | `sarvam-tts`, `sarvam` | `SARVAM_API_KEY` | `bulbul:v4` | Base64 audio response |
| System speech engine | `local-tts`, `local`, `system` | none | `say` (macOS) / `espeak` (Linux) | No network, no key |

Playback uses the first player found on PATH: `afplay` (macOS), `ffplay`,
`mpv`, `paplay`, `aplay`, `play` (Linux). When no player exists and `--out`
is not set, the adapter reports `unavailable` and the CLI exits `1` after
printing the transcript. A TTS failure never discards the transcript: the
text is printed first, then the failure is reported and the exit code is `1`.

## `/voice` slash command

`/voice` accepts the same flags as `dirgha voice`:

- `/voice` or `/voice 5` — record 10 s (or 5 s), transcribe, submit the
  transcript as the next prompt.
- `/voice --file clip.wav --provider groq` — transcribe a file and submit it.
- `/voice --review` — hold the transcript in `pending_confirm` and show it;
  `/voice confirm` (or `/voice approve`) submits it, `/voice reject` (or
  `/voice cancel` / `/voice discard`) drops it. A spoken "confirm" / "approve"
  or "reject" / "cancel" resolves a held transcript through the voice-intent
  classifier.
- `/voice --models`, `/voice engines`, `/voice engines licence <id>`,
  `/voice --packs`, `/voice --list`, `/voice --help` — same listings as the
  CLI, returned as text.
- `/voice --speak` / `--out` — read back or save the transcript; a playback
  failure appends a warning but still submits the transcript.

## Speech packs and engines

`dirgha voice engines` lists ASR/TTS providers with availability and licence
plus the offline speech packs in the catalogue. `dirgha voice engines licence
<id>` prints licence and provenance for a provider or pack.

`dirgha voice --packs` lists packs; `--install-pack <id>` downloads the pack
and verifies its size and SHA-256 before storing it under
`~/.dirgha/voice/packs`; a mismatch fails closed (`checksum_mismatch`) and
leaves nothing installed. `--remove-pack <id>` removes it.

The catalogue currently has one pack, `streaming-zipformer-en-20m-mobile`
(Apache-2.0, 107,569,151 bytes, sha256
`753a5362538539212442efbfb8dd5748db82e35e7deaec5330f49c56e81e40fd`). The
sherpa-onnx on-device runtime is optional and is not bundled in this build,
so installing a pack does not yet change transcription; the CLI says so
rather than claiming offline transcription works.

## Configuration and environment

`~/.dirgha/config.json` may carry a `voice` block:

```json
{
  "voice": {
    "provider": "openai",
    "model": "whisper-1",
    "language": "hi",
    "tts": { "provider": "openai-tts", "voice": "nova" }
  }
}
```

Environment variables: `GROQ_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`,
`SARVAM_API_KEY`, `DIRGHA_SPEECH_URL`, `DIRGHA_WHISPER_URL`,
`DIRGHA_WHISPER_API_KEY`, `DIRGHA_WHISPER_MODEL`, `DIRGHA_VOICE_PROVIDER`,
`DIRGHA_VOICE_LANGUAGE`, `DIRGHA_TTS_PROVIDER`, `DIRGHA_TTS_VOICE`,
`DIRGHA_HEYGEN_TTS_MODEL`, `DIRGHA_HEYGEN_PCM_RATE`.

## Privacy and limits

- Telemetry events carry `surface`, `locale`, `adapter`, `outcome`, `atMs`,
  `durationMs` and an optional `repair` reason — never the transcript text.
- Provider HTTP failures keep only the status code, never the response body.
- Local engine child processes get a minimal environment (PATH, HOME, temp
  and cache dirs); provider API keys are never forwarded.
- `--api-key` overrides the key for one call; prefer environment variables so
  the key does not land in shell history.
- Sarvam realtime streaming follows the documented contract and is not
  live-verified in this build.
- The speech-pack runtime is not bundled; packs can be listed, installed,
  verified and removed only.

## Tests

- `src/voice/__tests__/asr-stream.test.ts` — confidence normalisation,
  segment parsing, WAV PCM extraction, stream iteration and final collapsing.
- `src/voice/__tests__/providers.test.ts` — Whisper/Groq/OpenAI, OpenRouter
  audio, sancho-speech, Sarvam (batch + realtime), local whisper.cpp and
  parakeet-mlx, error mapping and deadlines.
- `src/voice/__tests__/registry.test.ts` — plan resolution, aliases, model
  inference, fallback, streaming, listings and config reading.
- `src/voice/__tests__/speech-packs.test.ts` — catalogue, fail-closed
  download/verify, install/remove, status.
- `src/voice/__tests__/dictation.test.ts` — dictation state machine, read-back
  controller, voice intents, telemetry sink.
- `src/voice/__tests__/tts.test.ts` — TTS providers, CLI adapter, playback
  detection, duration estimate.
- `src/voice/__tests__/endpointing-recorder.test.ts` — RMS, endpoint detector,
  recorder commands, device listing, audio file reading, auto-stop capture.
- `src/voice/__tests__/cli-voice.test.ts` and
  `src/voice/__tests__/slash-voice.test.ts` — end-to-end CLI and `/voice`
  behaviour with injected fetch/recorder/player.
