/**
 * Argument parser shared by `dirgha voice` and the `/voice` slash command.
 *
 * Kept local to the voice module instead of extending src/cli/flags.ts: the
 * voice flags are self-contained and this avoids colliding with other CLI
 * flag work in flight. Supports `--flag value`, `--flag=value`, `-m value`
 * and boolean switches; unknown options are reported instead of silently
 * becoming prompt text.
 */

export interface VoiceArgs {
  readonly help: boolean;
  readonly list: boolean;
  readonly models: boolean;
  readonly engines: boolean;
  readonly enginesAction?: string;
  readonly enginesTarget?: string;
  readonly packs: boolean;
  readonly installPack?: string;
  readonly removePack?: string;
  readonly file?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly language?: string;
  readonly seconds?: number;
  readonly autoStop: boolean;
  readonly device?: string;
  readonly stream: boolean;
  readonly speak: boolean;
  readonly ttsProvider?: string;
  readonly ttsModel?: string;
  readonly voice?: string;
  readonly out?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly json: boolean;
  readonly verbose: boolean;
  readonly review: boolean;
  readonly positionals: readonly string[];
  readonly error?: string;
}

const BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
  "help",
  "h",
  "list",
  "models",
  "packs",
  "auto-stop",
  "vad",
  "stream",
  "streaming",
  "speak",
  "json",
  "verbose",
  "review",
]);

const VALUE_FLAGS: ReadonlySet<string> = new Set([
  "install-pack",
  "remove-pack",
  "file",
  "audio",
  "provider",
  "engine",
  "model",
  "language",
  "lang",
  "seconds",
  "duration",
  "device",
  "tts-provider",
  "tts-model",
  "voice",
  "out",
  "output",
  "base-url",
  "api-key",
]);

export function parseVoiceArgs(argv: readonly string[]): VoiceArgs {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  let error: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const key = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      if (eq >= 0) {
        flags[key] = arg.slice(eq + 1);
        continue;
      }
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
        continue;
      }
      if (VALUE_FLAGS.has(key)) {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) {
          error = `Option --${key} needs a value.`;
          continue;
        }
        flags[key] = next;
        i += 1;
        continue;
      }
      error = `Unknown option --${key}.`;
      continue;
    }
    if (arg === "-h") {
      flags.help = true;
      continue;
    }
    if (arg === "-m") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) {
        error = "Option -m needs a value.";
        continue;
      }
      flags.model = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      error = `Unknown option ${arg}.`;
      continue;
    }
    positionals.push(arg);
  }

  const str = (key: string): string | undefined => (typeof flags[key] === "string" ? (flags[key] as string) : undefined);
  const bool = (key: string): boolean => flags[key] === true;

  let engines = false;
  let enginesAction: string | undefined;
  let enginesTarget: string | undefined;
  let rest = positionals;
  if (positionals[0] === "engines") {
    engines = true;
    enginesAction = positionals[1];
    enginesTarget = positionals[2];
    rest = [];
  }

  let seconds: number | undefined;
  const secondsRaw = str("seconds") ?? str("duration");
  if (secondsRaw !== undefined) {
    const parsed = Number.parseInt(secondsRaw, 10);
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 300) {
      error = `Invalid --seconds value "${secondsRaw}" (expected 1-300).`;
    } else {
      seconds = parsed;
    }
  }

  return {
    help: bool("help") || bool("h"),
    list: bool("list"),
    models: bool("models"),
    engines,
    ...(enginesAction === undefined ? {} : { enginesAction }),
    ...(enginesTarget === undefined ? {} : { enginesTarget }),
    packs: bool("packs"),
    ...(str("install-pack") === undefined ? {} : { installPack: str("install-pack") }),
    ...(str("remove-pack") === undefined ? {} : { removePack: str("remove-pack") }),
    ...(str("file") === undefined && str("audio") === undefined ? {} : { file: str("file") ?? str("audio") }),
    ...(str("provider") === undefined && str("engine") === undefined ? {} : { provider: str("provider") ?? str("engine") }),
    ...(str("model") === undefined ? {} : { model: str("model") }),
    ...(str("language") === undefined && str("lang") === undefined ? {} : { language: str("language") ?? str("lang") }),
    ...(seconds === undefined ? {} : { seconds }),
    autoStop: bool("auto-stop") || bool("vad"),
    ...(str("device") === undefined ? {} : { device: str("device") }),
    stream: bool("stream") || bool("streaming"),
    speak: bool("speak"),
    ...(str("tts-provider") === undefined ? {} : { ttsProvider: str("tts-provider") }),
    ...(str("tts-model") === undefined ? {} : { ttsModel: str("tts-model") }),
    ...(str("voice") === undefined ? {} : { voice: str("voice") }),
    ...(str("out") === undefined && str("output") === undefined ? {} : { out: str("out") ?? str("output") }),
    ...(str("base-url") === undefined ? {} : { baseUrl: str("base-url") }),
    ...(str("api-key") === undefined ? {} : { apiKey: str("api-key") }),
    json: bool("json"),
    verbose: bool("verbose"),
    review: bool("review"),
    positionals: rest,
    ...(error === undefined ? {} : { error }),
  };
}

export const VOICE_USAGE = [
  "usage:",
  "  dirgha voice                    Record 10s → transcribe → print text",
  '  dirgha voice "prompt"           Record → transcribe → send as ask prompt',
  "  dirgha voice --list             List audio input devices",
  "  dirgha voice --file <path>      Transcribe an audio file (no recording)",
  "  dirgha voice --models           List voice providers, models and availability",
  "  dirgha voice engines            List engines with licence and availability",
  "  dirgha voice engines licence <id>  Show licence and provenance for an engine or pack",
  "  dirgha voice --packs            List offline speech packs",
  "  dirgha voice --install-pack <id>   Download and verify a speech pack",
  "  dirgha voice --remove-pack <id>    Remove an installed speech pack",
  "",
  "options:",
  "  --provider <id>     groq | openai | openrouter | sancho-speech | whisper-http |",
  "                      local-whisper | local-parakeet | sarvam (alias: --engine)",
  "  --model <id|path>   Model for the provider (or a local model path)",
  "  --language <tag>    Language hint (default: en; e.g. en, hi, en-IN) (alias: --lang)",
  "  --seconds <n>       Recording length in seconds (default: 10)",
  "  --auto-stop         Stop recording after ~3s of silence (max 60s)",
  "  --device <name>     Audio input device (see --list)",
  "  --stream            Stream interim transcripts when the provider supports it",
  "  --speak             Speak the transcript back (TTS)",
  "  --tts-provider <id> openai-tts | openrouter-tts | sancho-speech-tts | sarvam-tts | local-tts",
  "  --voice <name>      TTS voice name",
  "  --out <path>        Save synthesized speech audio to a file",
  "  --base-url <url>    Override the provider endpoint (sancho-speech, whisper-http, …)",
  "  --api-key <key>     Override the provider key for this call (prefer env vars)",
  "  --json              Machine-readable result",
  "  --verbose           Show provider attempts and timings",
  "",
  "Without --provider, providers are tried in order: configured provider (DIRGHA_VOICE_PROVIDER",
  "or ~/.dirgha/config.json voice.provider), then groq → openai → openrouter → sancho-speech →",
  "whisper-http → local-whisper → local-parakeet → sarvam, skipping any that are not configured.",
].join("\n");
