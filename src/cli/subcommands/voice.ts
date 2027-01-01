/**
 * dirgha voice — Record speech from microphone (or read an audio file) and
 * transcribe it through the voice engine ported from Sancho.
 *
 * Usage:
 *   dirgha voice                    Record 10s → transcribe → print text
 *   dirgha voice "prompt"           Record → transcribe → send as ask prompt
 *   dirgha voice --list             List audio input devices
 *   dirgha voice --file <path>      Transcribe an audio file (no recording)
 *   dirgha voice --models           List providers, models and availability
 *   dirgha voice engines            List engines with licence and availability
 *   dirgha voice --packs            List offline speech packs
 *   dirgha voice --install-pack <id> / --remove-pack <id>
 *
 * Options: --provider/--engine, --model, --language/--lang, --seconds,
 * --auto-stop, --device, --stream, --speak, --tts-provider, --voice, --out,
 * --base-url, --api-key, --json, --verbose. See VOICE_USAGE for the full text.
 *
 * Existing behaviour is preserved: with no flags it records 10 s and prints
 * the transcript; a trailing prompt is appended to the transcript and sent to
 * `dirgha ask`; `--list` now actually lists input devices.
 */

import { randomUUID } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Subcommand } from "./index.js";
import {
  VOICE_USAGE,
  parseVoiceArgs,
  type VoiceArgs,
} from "../../voice/args.js";
import { describeVoiceError } from "../../voice/errors.js";
import { formatDeviceList, formatEngineLicence, formatModelListings, formatPackListings } from "../../voice/format.js";
import {
  createTtsProvider,
  listVoiceModels,
  readVoiceConfig,
  resolveAsrPlan,
  resolveTtsPlan,
  transcribeWithPlan,
  type ProviderBuildOptions,
  type VoiceConfigFile,
  type VoicePlan,
} from "../../voice/registry.js";
import {
  detectRecorder,
  listAudioInputDevices,
  readAudioFile,
  recordAudio,
  recordUntilSilence,
  type RecorderName,
} from "../../voice/recorder.js";
import {
  SPEECH_PACKS,
  createFileSpeechPackStore,
  downloadSpeechPack,
  getSpeechPackStatus,
  removeSpeechPack,
  speechPackById,
  type SpeechPackFetcher,
  type SpeechPackStore,
} from "../../voice/speech-packs.js";
import { createVoiceTelemetrySink } from "../../voice/telemetry.js";
import { createCliTtsAdapter, detectAudioPlayer, playAudioFile, type AudioPlayer } from "../../voice/tts.js";
import { createReadBackSpeechController } from "../../voice/voice-ux.js";
import { beginDictation, receiveDictation } from "../../voice/dictation.js";
import type { AsrStreamEvent, VoiceAttempt } from "../../voice/types.js";

export interface VoiceCommandDeps {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof fetch;
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
  readonly config?: VoiceConfigFile;
  readonly detectRecorder?: (env: Readonly<Record<string, string | undefined>>) => RecorderName | null;
  readonly recordAudio?: typeof recordAudio;
  readonly recordUntilSilence?: typeof recordUntilSilence;
  readonly readAudioFile?: typeof readAudioFile;
  readonly listAudioInputDevices?: typeof listAudioInputDevices;
  readonly transcribeWithPlan?: typeof transcribeWithPlan;
  readonly createTtsProvider?: typeof createTtsProvider;
  readonly playAudioFile?: typeof playAudioFile;
  readonly detectAudioPlayer?: typeof detectAudioPlayer;
  readonly speechPackStore?: SpeechPackStore;
  readonly speechPackFetcher?: SpeechPackFetcher;
  readonly ask?: (prompt: string, ctx: unknown) => Promise<number>;
  readonly tempDir?: string;
}

const RECORDER_HELP =
  "❌ No audio recorder found.\n" +
  "Install one:\n" +
  "  Linux:  apt install alsa-utils   (arecord)\n" +
  "  macOS:  brew install sox\n" +
  "  Any:    apt install ffmpeg\n";

function writeOut(deps: VoiceCommandDeps, text: string): void {
  (deps.stdout ?? ((chunk: string) => process.stdout.write(chunk)))(text);
}

function writeErr(deps: VoiceCommandDeps, text: string): void {
  (deps.stderr ?? ((chunk: string) => process.stderr.write(chunk)))(text);
}

function repairMessage(reason: string | undefined, text: string, confidence: number | null | undefined): string {
  if (reason === "low_confidence") {
    const score = typeof confidence === "number" ? ` (${confidence.toFixed(2)})` : "";
    return `❌ Transcription confidence is too low${score}. Heard: "${text}"\nTry again, or type the prompt.\n`;
  }
  if (reason === "no_speech") return "❌ No speech detected.\n";
  return "❌ Transcription returned empty. Try speaking louder or check your mic.\n";
}

async function handleModels(args: VoiceArgs, deps: VoiceCommandDeps): Promise<number> {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const listings = listVoiceModels(env, platform);
  const store = deps.speechPackStore ?? createFileSpeechPackStore();
  const statuses = await Promise.all(SPEECH_PACKS.map((pack) => getSpeechPackStatus(pack.id, store)));
  if (args.engines) {
    if (args.enginesAction === "licence" || args.enginesAction === "license") {
      const target = args.enginesTarget;
      if (target === undefined) {
        writeErr(deps, "usage: dirgha voice engines licence <engine-or-pack-id>\n");
        return 1;
      }
      const listing = listings.find((entry) => entry.provider === target.toLowerCase());
      const pack = speechPackById(target);
      const text = formatEngineLicence(listing, pack);
      if (text === null) {
        writeErr(deps, `❌ Unknown engine or pack "${target}". Run dirgha voice engines.\n`);
        return 1;
      }
      writeOut(deps, `${text}\n`);
      return 0;
    }
    if (args.json) {
      writeOut(deps, JSON.stringify({ engines: listings, packs: SPEECH_PACKS.map((pack, index) => ({ ...pack, status: statuses[index] })) }, null, 2) + "\n");
      return 0;
    }
    writeOut(deps, `${formatModelListings(listings)}\n\n${formatPackListings(SPEECH_PACKS, statuses)}\n`);
    return 0;
  }
  if (args.json) {
    writeOut(deps, JSON.stringify(listings, null, 2) + "\n");
    return 0;
  }
  writeOut(deps, `${formatModelListings(listings)}\n`);
  return 0;
}

async function handlePacks(args: VoiceArgs, deps: VoiceCommandDeps): Promise<number> {
  const store = deps.speechPackStore ?? createFileSpeechPackStore();
  if (args.installPack !== undefined) {
    const pack = speechPackById(args.installPack);
    if (pack === undefined) {
      writeErr(deps, `❌ Unknown speech pack "${args.installPack}". Run dirgha voice --packs.\n`);
      return 1;
    }
    const result = await downloadSpeechPack(pack, {
      store,
      ...(deps.speechPackFetcher === undefined ? {} : { fetcher: deps.speechPackFetcher }),
    });
    if (!result.ok) {
      writeErr(deps, `❌ Speech pack "${pack.id}" failed: ${result.reason}${result.message ? ` (${result.message})` : ""}\n`);
      return 1;
    }
    if (args.json) {
      writeOut(deps, JSON.stringify(result, null, 2) + "\n");
    } else {
      writeOut(deps, `✓ Installed speech pack ${pack.id} (${result.status.sizeBytes ?? pack.sizeBytes} bytes, sha256 ${result.sha256})\n`);
    }
    return 0;
  }
  if (args.removePack !== undefined) {
    const pack = speechPackById(args.removePack);
    if (pack === undefined) {
      writeErr(deps, `❌ Unknown speech pack "${args.removePack}". Run dirgha voice --packs.\n`);
      return 1;
    }
    const status = await removeSpeechPack(pack.id, { store });
    if (args.json) {
      writeOut(deps, JSON.stringify(status, null, 2) + "\n");
    } else {
      writeOut(deps, `✓ Removed speech pack ${pack.id}\n`);
    }
    return 0;
  }
  const statuses = await Promise.all(SPEECH_PACKS.map((pack) => getSpeechPackStatus(pack.id, store)));
  if (args.json) {
    writeOut(deps, JSON.stringify(SPEECH_PACKS.map((pack, index) => ({ ...pack, status: statuses[index] })), null, 2) + "\n");
    return 0;
  }
  writeOut(deps, `${formatPackListings(SPEECH_PACKS, statuses)}\n`);
  return 0;
}

function handleList(args: VoiceArgs, deps: VoiceCommandDeps): number {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const result = (deps.listAudioInputDevices ?? listAudioInputDevices)({ env, platform });
  if (result.recorder === null) {
    writeErr(deps, RECORDER_HELP);
    return 1;
  }
  if (args.json) {
    writeOut(deps, JSON.stringify({ recorder: result.recorder, devices: result.devices }, null, 2) + "\n");
    return 0;
  }
  writeOut(deps, `${formatDeviceList(result)}\n`);
  return 0;
}

async function speakTranscript(
  text: string,
  args: VoiceArgs,
  plan: VoicePlan,
  deps: VoiceCommandDeps,
  env: Readonly<Record<string, string | undefined>>,
  config: VoiceConfigFile,
  platform: NodeJS.Platform,
  telemetry: ReturnType<typeof createVoiceTelemetrySink>,
): Promise<boolean> {
  let ttsPlan: VoicePlan;
  try {
    ttsPlan = resolveTtsPlan(
      {
        ttsProvider: args.ttsProvider,
        ttsModel: args.ttsModel,
        voice: args.voice,
        ...(args.baseUrl === undefined ? {} : { baseUrl: args.baseUrl }),
        ...(args.apiKey === undefined ? {} : { apiKey: args.apiKey }),
      },
      env,
      config,
      platform,
    );
  } catch (error) {
    writeErr(deps, `❌ ${describeVoiceError(error)}\n`);
    return false;
  }
  const buildOptions: ProviderBuildOptions = {
    env,
    platform,
    ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    ...(args.baseUrl === undefined ? {} : { baseUrl: args.baseUrl }),
    ...(args.apiKey === undefined ? {} : { apiKey: args.apiKey }),
    ...(args.voice === undefined ? {} : { voice: args.voice }),
  };
  const player: AudioPlayer | null | undefined = deps.detectAudioPlayer === undefined ? undefined : deps.detectAudioPlayer(env, platform);
  for (const candidate of ttsPlan.candidates) {
    try {
      const provider = (deps.createTtsProvider ?? createTtsProvider)(candidate.provider.id, candidate.model, buildOptions);
      const adapter = createCliTtsAdapter({
        provider,
        languageTag: plan.languageTag,
        ...(args.voice === undefined ? {} : { voice: args.voice }),
        ...(args.out === undefined ? {} : { outPath: args.out }),
        play: args.speak,
        ...(player === undefined ? {} : { player }),
        ...(deps.playAudioFile === undefined
          ? {}
          : { playFile: (path: string) => (deps.playAudioFile as typeof playAudioFile)(path, { ...(player === undefined ? {} : { player }), env, platform }) }),
        env,
        platform,
      });
      const controller = createReadBackSpeechController(adapter, { telemetry, ...(deps.now === undefined ? {} : { now: deps.now }) });
      const outcome = await controller.speak(text, plan.languageTag);
      if (outcome === "ended") return true;
      if (args.verbose) {
        writeErr(deps, `[voice] tts ${candidate.provider.id}/${candidate.model}: ${outcome}\n`);
      }
    } catch (error) {
      if (args.verbose) {
        writeErr(deps, `[voice] tts ${candidate.provider.id}/${candidate.model}: ${describeVoiceError(error)}\n`);
      }
    }
  }
  writeErr(deps, "❌ Speech synthesis failed. Try --tts-provider openai-tts / openrouter-tts / local-tts, or check the key.\n");
  return false;
}

export async function runVoice(argv: string[], ctx: unknown, deps: VoiceCommandDeps = {}): Promise<number> {
  const args = parseVoiceArgs(argv);
  if (args.error !== undefined) {
    writeErr(deps, `❌ ${args.error}\nRun dirgha voice --help for usage.\n`);
    return 1;
  }
  if (args.help || argv[0] === "help") {
    writeOut(deps, `${VOICE_USAGE}\n`);
    return 0;
  }
  if (args.models || args.engines) return handleModels(args, deps);
  if (args.packs || args.installPack !== undefined || args.removePack !== undefined) return handlePacks(args, deps);
  if (args.list) return handleList(args, deps);

  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const now = deps.now ?? (() => Date.now());
  const config = deps.config ?? readVoiceConfig();

  let plan: VoicePlan;
  try {
    plan = resolveAsrPlan(
      {
        ...(args.provider === undefined ? {} : { provider: args.provider }),
        ...(args.model === undefined ? {} : { model: args.model }),
        ...(args.language === undefined ? {} : { language: args.language }),
        ...(args.baseUrl === undefined ? {} : { baseUrl: args.baseUrl }),
        ...(args.apiKey === undefined ? {} : { apiKey: args.apiKey }),
      },
      env,
      config,
      platform,
    );
  } catch (error) {
    writeErr(deps, `❌ ${describeVoiceError(error)}\n`);
    return 1;
  }

  let audio: Uint8Array;
  let filename: string | undefined;
  if (args.file !== undefined) {
    try {
      audio = (deps.readAudioFile ?? readAudioFile)(args.file);
    } catch (error) {
      writeErr(deps, `❌ ${describeVoiceError(error)}\n`);
      return 1;
    }
    filename = basename(args.file);
  } else {
    const recorder = (deps.detectRecorder ?? detectRecorder)(env);
    if (recorder === null) {
      writeErr(deps, RECORDER_HELP);
      return 1;
    }
    if (args.autoStop) {
      writeErr(deps, "🎤 Recording until you pause... (speak now)\n");
      const result = await (deps.recordUntilSilence ?? recordUntilSilence)(recorder, {
        ...(args.device === undefined ? {} : { device: args.device }),
      });
      if (result.reason === "no_speech") {
        writeErr(deps, "❌ No speech detected.\n");
        return 1;
      }
      if (result.reason === "error") {
        writeErr(deps, "❌ Recording failed.\n");
        return 1;
      }
      audio = result.wav;
    } else {
      const duration = args.seconds ?? 10;
      const outPath = join(deps.tempDir ?? tmpdir(), `dirgha-voice-${randomUUID().slice(0, 8)}.wav`);
      writeErr(deps, `🎤 Recording for ${duration} seconds... (speak now)\n`);
      const ok = (deps.recordAudio ?? recordAudio)(recorder, outPath, duration, {
        ...(args.device === undefined ? {} : { device: args.device }),
      });
      if (!ok) {
        writeErr(deps, "❌ Recording failed.\n");
        return 1;
      }
      try {
        audio = new Uint8Array(readFileSync(outPath));
      } finally {
        try {
          unlinkSync(outPath);
        } catch {
          // Temp cleanup is best-effort.
        }
      }
    }
  }

  writeErr(deps, "⏳ Transcribing...\n");
  const telemetry = createVoiceTelemetrySink();
  const startedAt = now();
  const attempts: VoiceAttempt[] = [];
  const onEvent = (event: AsrStreamEvent): void => {
    if (!args.stream) return;
    if (event.kind === "interim") writeErr(deps, `… ${event.text}\n`);
    else writeErr(deps, `✓ ${event.text}\n`);
  };
  const onAttempt = (attempt: VoiceAttempt): void => {
    attempts.push(attempt);
    if (args.verbose) {
      writeErr(
        deps,
        `[voice] ${attempt.provider}/${attempt.model} ${attempt.ok ? "ok" : `failed (${attempt.errorCode})`} ${attempt.durationMs ?? 0}ms\n`,
      );
    }
  };
  let result: Awaited<ReturnType<typeof transcribeWithPlan>>;
  try {
    result = await (deps.transcribeWithPlan ?? transcribeWithPlan)({
      audio,
      ...(filename === undefined ? {} : { filename }),
      plan,
      stream: args.stream,
      onEvent,
      onAttempt,
      buildOptions: {
        env,
        platform,
        ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
        ...(args.baseUrl === undefined ? {} : { baseUrl: args.baseUrl }),
        ...(args.apiKey === undefined ? {} : { apiKey: args.apiKey }),
      },
    });
  } catch (error) {
    telemetry.record({
      surface: "cli",
      locale: plan.languageTag,
      adapter: plan.candidates[0]?.provider.id ?? "none",
      outcome: "failed",
      atMs: now(),
      durationMs: Math.max(0, now() - startedAt),
    });
    writeErr(deps, `❌ ${describeVoiceError(error)}\n`);
    return 1;
  }

  const transcription = result.transcription;
  const session = receiveDictation(beginDictation(startedAt), {
    text: transcription.transcript,
    confidence: transcription.confidence ?? null,
    final: true,
  });
  if (session.status === "repair") {
    telemetry.record({
      surface: "cli",
      locale: plan.languageTag,
      adapter: result.provider,
      outcome: "repair",
      atMs: now(),
      durationMs: Math.max(0, now() - startedAt),
      ...(session.repairReason === undefined ? {} : { repair: session.repairReason }),
    });
    writeErr(deps, repairMessage(session.repairReason, transcription.transcript, transcription.confidence ?? null));
    if (args.json) {
      writeOut(
        deps,
        JSON.stringify(
          {
            text: transcription.transcript,
            status: "repair",
            repairReason: session.repairReason ?? "empty",
            provider: result.provider,
            model: result.model,
            confidence: transcription.confidence ?? null,
            language: transcription.languageTag ?? plan.languageTag,
            attempts,
            telemetry: telemetry.events(),
          },
          null,
          2,
        ) + "\n",
      );
    }
    return 1;
  }
  const text = session.text ?? transcription.transcript.trim();
  telemetry.record({
    surface: "cli",
    locale: plan.languageTag,
    adapter: result.provider,
    outcome: "accepted",
    atMs: now(),
    durationMs: Math.max(0, now() - startedAt),
  });

  if (args.json) {
    writeOut(
      deps,
      JSON.stringify(
        {
          text,
          status: "accepted",
          provider: result.provider,
          model: result.model,
          confidence: transcription.confidence ?? null,
          language: transcription.languageTag ?? plan.languageTag,
          segments: transcription.segments ?? [],
          attempts,
          streamed: result.streamed,
          telemetry: telemetry.events(),
        },
        null,
        2,
      ) + "\n",
    );
  } else {
    writeOut(deps, `${text}\n`);
  }

  if (args.speak || args.out !== undefined) {
    const ok = await speakTranscript(text, args, plan, deps, env, config, platform, telemetry);
    if (!ok) return 1;
  }

  const extra = args.positionals.join(" ").trim();
  if (extra.length > 0) {
    const fullPrompt = `${text}\n\n${extra}`;
    writeErr(deps, "\n📤 Sending to agent...\n");
    if (deps.ask !== undefined) return deps.ask(fullPrompt, ctx);
    const { askSubcommand } = await import("./ask.js");
    return askSubcommand.run([fullPrompt], ctx as never);
  }
  return 0;
}

export const voiceSubcommand: Subcommand = {
  name: "voice",
  description: "Record speech from microphone and transcribe it",
  async run(argv: string[], ctx: unknown): Promise<number> {
    return runVoice(argv, ctx);
  },
};
