/**
 * Notification sound alerts behind an injectable audio sink.
 *
 * The default sink is silent: a host with no audio output (CI, a headless
 * server, a dumb terminal) must never emit a bell. Callers that know the
 * terminal can make a sound pass `createBellSink()` explicitly, or wire a
 * richer sink (desktop notification, speech, ...) through the same
 * interface. Everything is synchronously testable with a recording sink.
 */

export type NotificationSoundEvent =
  | "approval_requested"
  | "approval_granted"
  | "approval_denied"
  | "turn_complete"
  | "error";

/** The minimal audio surface: one call per event, never throws. */
export interface AudioSink {
  play(event: NotificationSoundEvent): void;
}

export interface NotificationSoundOptions {
  /** User preference. Defaults to false - alerts are opt-in. */
  enabled?: boolean;
  /** Where sounds go. Absent means silent. */
  sink?: AudioSink | null;
  /**
   * Whether the host can actually make a sound. Defaults to
   * {@link detectAudioHost}; pass explicitly when the capability is known.
   */
  hostHasAudio?: boolean;
  /** Environment used for the host probe. Defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** Platform used for the host probe. Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
}

export interface NotificationSound {
  /** Play the event when enabled and audible. Returns whether it played. */
  notify(event: NotificationSoundEvent): boolean;
  setEnabled(enabled: boolean): void;
  isEnabled(): boolean;
  /** True when the sink can actually be reached on this host. */
  isAudible(): boolean;
}

/**
 * Best-effort "can this host make a sound" probe. It is deliberately
 * conservative: headless Linux, CI and dumb terminals are treated as
 * silent unless the user explicitly opts in with DIRGHA_SOUND=on.
 */
export function detectAudioHost(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (env["DIRGHA_SOUND"] === "off") return false;
  if (env["DIRGHA_SOUND"] === "on") return true;
  if (env["TERM"] === "dumb") return false;
  if (env["CI"] !== undefined && env["CI"] !== "" && env["CI"] !== "false") return false;
  if (
    platform === "linux" &&
    !env["DISPLAY"] &&
    !env["WAYLAND_DISPLAY"] &&
    !env["PULSE_SERVER"]
  ) {
    return false;
  }
  return true;
}

/**
 * Bell sink: writes BEL to the supplied writer. The writer is injectable
 * so tests capture the byte instead of beeping the developer's terminal.
 */
export function createBellSink(
  write: (chunk: string) => void = (chunk) => {
    try {
      process.stdout.write(chunk);
    } catch {
      /* a terminal that cannot bell is not an error */
    }
  },
): AudioSink {
  return {
    play(): void {
      write("\x07");
    },
  };
}

/** An in-memory sink for tests and for callers that forward events elsewhere. */
export function createRecordingSink(): AudioSink & { events: NotificationSoundEvent[] } {
  const events: NotificationSoundEvent[] = [];
  return {
    events,
    play(event): void {
      events.push(event);
    },
  };
}

export function createNotificationSound(
  opts: NotificationSoundOptions = {},
): NotificationSound {
  let enabled = opts.enabled === true;
  const sink = opts.sink ?? null;
  const hostHasAudio =
    opts.hostHasAudio ??
    detectAudioHost(opts.env ?? process.env, opts.platform ?? process.platform);

  const isAudible = (): boolean => enabled && hostHasAudio && sink !== null;

  return {
    notify(event) {
      if (!isAudible() || sink === null) return false;
      try {
        sink.play(event);
      } catch {
        // A failing sink must never break an approval flow.
        return false;
      }
      return true;
    },
    setEnabled(next) {
      enabled = next;
    },
    isEnabled() {
      return enabled;
    },
    isAudible,
  };
}
