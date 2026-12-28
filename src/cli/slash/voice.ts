/**
 * /voice — Record speech from mic (or read an audio file), transcribe through
 * the voice engine, and submit as the next prompt.
 *
 * Usage:
 *   /voice                 Record 10s → transcribe → submit
 *   /voice 5               Record 5s → transcribe → submit
 *   /voice --review        Record → transcribe → hold for /voice confirm | reject
 *   /voice confirm         Submit the held transcript (also: say "confirm"/"approve")
 *   /voice reject          Discard the held transcript (also: say "cancel"/"reject")
 *   /voice --file <path>   Transcribe an audio file
 *   /voice --models | engines | --packs | --list | --help
 *   Options: --provider/--engine, --model, --language/--lang, --seconds,
 *   --auto-stop, --device, --stream, --speak, --tts-provider, --voice, --out.
 *
 * The dictation state machine (dictating → pending_confirm → confirmed /
 * rejected, or repair on empty/low-confidence results) and final-only voice
 * intents are ported from Sancho. Accepted transcripts are returned as the
 * command output (the REPL prints them) and queued through ctx.submitPrompt
 * when the host provides one.
 */

import { randomUUID } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { SlashCommand } from "./types.js";
import { VOICE_USAGE, parseVoiceArgs, type VoiceArgs } from "../../voice/args.js";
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
import {
  beginDictation,
  confirmDictation,
  receiveDictation,
  rejectDictation,
  type DictationSession,
} from "../../voice/dictation.js";
import { voiceIntentFromText } from "../../voice/voice-intent.js";
import type { AsrStreamEvent } from "../../voice/types.js";

export interface VoiceSlashDeps {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof fetch;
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
  readonly tempDir?: string;
}

let pendingDictation: DictationSession | null = null;

/** Test hook: clears the held pending-confirm dictation. */
export function resetVoiceSlashStateForTests(): void {
  pendingDictation = null;
}

/** Test hook: the currently held pending-confirm dictation, if any. */
export function pendingVoiceDictation(): DictationSession | null {
  return pendingDictation;
}

function repairMessage(reason: string | undefined, text: string, confidence: number | null | undefined): string {
  if (reason === "low_confidence") {
    const score = typeof confidence === "number" ? ` (${confidence.toFixed(2)})` : "";
    return `❌ Heard that with low confidence${score}: "${text}"\nTry again, or type it.`;
  }
  if (reason === "no_speech") return "❌ No speech detected.";
  return "❌ No speech detected.";
}

function submitPrompt(ctx: unknown, text: string): void {
  const sink = (ctx as { submitPrompt?: (prompt: string) => void } | null)?.submitPrompt;
  if (typeof sink === "function") sink(text);
}

async function handleListing(args: VoiceArgs, deps: VoiceSlashDeps): Promise<string> {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const listings = listVoiceModels(env, platform);
  const store = deps.speechPackStore ?? createFileSpeechPackStore();
  const statuses = await Promise.all(SPEECH_PACKS.map((pack) => getSpeechPackStatus(pack.id, store)));
  if (args.engines) {
    if (args.enginesAction === "licence" || args.enginesAction === "license") {
      const target = args.enginesTarget;
      if (target === undefined) return "usage: /voice engines licence <engine-or-pack-id>";
      const text = formatEngineLicence(listings.find((entry) => entry.provider === target.toLowerCase()), speechPackById(target));
      return text ?? `❌ Unknown engine or pack "${target}". Run /voice engines.`;
    }
    return `${formatModelListings(listings)}\n\n${formatPackListings(SPEECH_PACKS, statuses)}`;
  }
  if (args.packs || args.installPack !== undefined || args.removePack !== undefined) {
    if (args.installPack !== undefined) {
      const pack = speechPackById(args.installPack);
      if (pack === undefined) return `❌ Unknown speech pack "${args.installPack}". Run /voice --packs.`;
      const result = await downloadSpeechPack(pack, {
        store,
        ...(deps.speechPackFetcher === undefined ? {} : { fetcher: deps.speechPackFetcher }),
      });
      return result.ok
        ? `✓ Installed speech pack ${pack.id} (sha256 ${result.sha256})`
        : `❌ Speech pack "${pack.id}" failed: ${result.reason}`;
    }
    if (args.removePack !== undefined) {
      const pack = speechPackById(args.removePack);
      if (pack === undefined) return `❌ Unknown speech pack "${args.removePack}". Run /voice --packs.`;
      await removeSpeechPack(pack.id, { store });
      return `✓ Removed speech pack ${pack.id}`;
    }
    return formatPackListings(SPEECH_PACKS, statuses);
  }
  return formatModelListings(listings);
}

async function speakTranscript(
  text: string,
  args: VoiceArgs,
  plan: VoicePlan,
  deps: VoiceSlashDeps,
  env: Readonly<Record<string, string | undefined>>,
  config: VoiceConfigFile,
  platform: NodeJS.Platform,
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
  } catch {
    return false;
  }
  const telemetry = createVoiceTelemetrySink();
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
    } catch {
      // Try the next TTS candidate.
    }
  }
  return false;
}

export async function runVoiceSlash(args: string[], ctx: unknown, deps: VoiceSlashDeps = {}): Promise<string | undefined> {
  const parsed = parseVoiceArgs(args);
  if (parsed.error !== undefined) return `❌ ${parsed.error} Run /voice --help for usage.`;
  if (parsed.help) return VOICE_USAGE;

  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const now = deps.now ?? (() => Date.now());
  const config = deps.config ?? readVoiceConfig();

  if (parsed.models || parsed.engines) return handleListing(parsed, deps);
  if (parsed.packs || parsed.installPack !== undefined || parsed.removePack !== undefined) return handleListing(parsed, deps);
  if (parsed.list) {
    const result = (deps.listAudioInputDevices ?? listAudioInputDevices)({ env, platform });
    if (result.recorder === null) return "❌ No audio recorder. Install arecord (Linux), sox (macOS) or ffmpeg.";
    return formatDeviceList(result);
  }

  // Positional intents: /voice confirm | approve | reject | cancel | discard.
  const first = parsed.positionals[0]?.toLowerCase();
  if (first === "confirm" || first === "approve") {
    if (pendingDictation === null || pendingDictation.status !== "pending_confirm") return "Nothing to confirm.";
    const confirmed = confirmDictation(pendingDictation);
    pendingDictation = null;
    if (confirmed.status !== "confirmed" || confirmed.text === undefined) return "Nothing to confirm.";
    submitPrompt(ctx, confirmed.text);
    return confirmed.text;
  }
  if (first === "reject" || first === "cancel" || first === "discard") {
    if (pendingDictation === null) return "Nothing to discard.";
    pendingDictation = rejectDictation(pendingDictation);
    pendingDictation = null;
    return "Discarded.";
  }

  // `/voice 5` — a bare numeric first positional is the recording length.
  let seconds = parsed.seconds;
  let promptWords = parsed.positionals;
  if (seconds === undefined && first !== undefined && /^\d+$/.test(first)) {
    const value = Number.parseInt(first, 10);
    if (value >= 1 && value <= 300) {
      seconds = value;
      promptWords = parsed.positionals.slice(1);
    }
  }

  let plan: VoicePlan;
  try {
    plan = resolveAsrPlan(
      {
        ...(parsed.provider === undefined ? {} : { provider: parsed.provider }),
        ...(parsed.model === undefined ? {} : { model: parsed.model }),
        ...(parsed.language === undefined ? {} : { language: parsed.language }),
        ...(parsed.baseUrl === undefined ? {} : { baseUrl: parsed.baseUrl }),
        ...(parsed.apiKey === undefined ? {} : { apiKey: parsed.apiKey }),
      },
      env,
      config,
      platform,
    );
  } catch (error) {
    return `❌ ${describeVoiceError(error)}`;
  }

  let audio: Uint8Array;
  let filename: string | undefined;
  if (parsed.file !== undefined) {
    try {
      audio = (deps.readAudioFile ?? readAudioFile)(parsed.file);
    } catch (error) {
      return `❌ ${describeVoiceError(error)}`;
    }
    filename = basename(parsed.file);
  } else {
    const recorder = (deps.detectRecorder ?? detectRecorder)(env);
    if (recorder === null) {
      return "❌ No audio recorder. Install arecord (Linux), sox (macOS) or ffmpeg.";
    }
    if (parsed.autoStop) {
      process.stderr.write("🎤 Recording until you pause... ");
      const result = await (deps.recordUntilSilence ?? recordUntilSilence)(recorder, {
        ...(parsed.device === undefined ? {} : { device: parsed.device }),
      });
      if (result.reason === "no_speech") return "❌ No speech detected.";
      if (result.reason === "error") return "❌ Recording failed.";
      audio = result.wav;
    } else {
      const duration = seconds ?? 10;
      const outPath = join(deps.tempDir ?? tmpdir(), `dirgha-voice-${randomUUID().slice(0, 8)}.wav`);
      process.stderr.write(`🎤 Recording ${duration}s... `);
      const ok = (deps.recordAudio ?? recordAudio)(recorder, outPath, duration, {
        ...(parsed.device === undefined ? {} : { device: parsed.device }),
      });
      if (!ok) return "❌ Recording failed.";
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

  process.stderr.write("⏳ Transcribing...\n");
  const onEvent = (event: AsrStreamEvent): void => {
    if (!parsed.stream) return;
    if (event.kind === "interim") process.stderr.write(`… ${event.text}\n`);
    else process.stderr.write(`✓ ${event.text}\n`);
  };
  let result: Awaited<ReturnType<typeof transcribeWithPlan>>;
  try {
    result = await (deps.transcribeWithPlan ?? transcribeWithPlan)({
      audio,
      ...(filename === undefined ? {} : { filename }),
      plan,
      stream: parsed.stream,
      onEvent,
      buildOptions: {
        env,
        platform,
        ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
        ...(parsed.baseUrl === undefined ? {} : { baseUrl: parsed.baseUrl }),
        ...(parsed.apiKey === undefined ? {} : { apiKey: parsed.apiKey }),
      },
    });
  } catch (error) {
    return `❌ ${describeVoiceError(error)}`;
  }

  const transcription = result.transcription;
  const text = transcription.transcript.trim();

  // Final-only voice intents: a confirm/reject phrase resolves a held dictation.
  if (pendingDictation !== null && pendingDictation.status === "pending_confirm") {
    const intent = voiceIntentFromText(text);
    if (intent?.kind === "confirm") {
      const confirmed = confirmDictation(pendingDictation);
      pendingDictation = null;
      if (confirmed.status === "confirmed" && confirmed.text !== undefined) {
        submitPrompt(ctx, confirmed.text);
        return confirmed.text;
      }
      return "Nothing to confirm.";
    }
    if (intent?.kind === "reject") {
      pendingDictation = rejectDictation(pendingDictation);
      pendingDictation = null;
      return "Discarded.";
    }
  }

  const session = receiveDictation(beginDictation(now()), {
    text,
    confidence: transcription.confidence ?? null,
    final: true,
  });
  if (session.status === "repair") {
    return repairMessage(session.repairReason, text, transcription.confidence ?? null);
  }
  const accepted = session.text ?? text;

  if (parsed.review) {
    pendingDictation = session;
    return `🎤 Heard: "${accepted}"\nRun /voice confirm to submit or /voice reject to discard.`;
  }

  let warning = "";
  if (parsed.speak || parsed.out !== undefined) {
    const ok = await speakTranscript(accepted, parsed, plan, deps, env, config, platform);
    if (!ok) warning = "\n⚠️ Speech playback failed.";
  }

  const fullPrompt = promptWords.length > 0 ? `${accepted}\n\n${promptWords.join(" ")}` : accepted;
  submitPrompt(ctx, fullPrompt);
  return `${fullPrompt}${warning}`;
}

export const voiceSlashCommand: SlashCommand = {
  name: "voice",
  description: "🎤 Record voice, transcribe, and submit as prompt",
  async execute(args: string[], ctx: unknown): Promise<string | undefined> {
    return runVoiceSlash(args, ctx);
  },
};
