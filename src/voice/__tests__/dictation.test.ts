import { describe, expect, it } from "vitest";
import {
  beginDictation,
  confirmDictation,
  dictationApplyWithinBudget,
  markDictationUnavailable,
  receiveDictation,
  rejectDictation,
} from "../dictation.js";
import { FakeTtsAdapter, pickVoiceForLocale, resolveSpeechLocale } from "../tts-adapter.js";
import {
  VOICE_TELEMETRY_ALLOWED_KEYS,
  createVoiceTelemetrySink,
  sanitizeVoiceTelemetry,
} from "../telemetry.js";
import {
  HOLD_THRESHOLD_MS,
  IDLE_HOLD_TO_TALK,
  LOW_CONFIDENCE_THRESHOLD,
  VOICE_LATENCY_BUDGET_MS,
  createBargeInController,
  createManualClock,
  createReadBackSpeechController,
  evaluateTranscriptResult,
  isHoldToTalkListening,
  reduceHoldToTalk,
  repairPromptKey,
  withinLatencyBudget,
} from "../voice-ux.js";
import {
  CONFIRM_PHRASES,
  REJECT_PHRASES,
  confirmEventFromText,
  rejectEventFromText,
  transcribeFinal,
  voiceIntentFromText,
  type VoiceIntentProvider,
} from "../voice-intent.js";

describe("dictation state machine", () => {
  it("starts dictating and receives a final transcript as pending confirmation only", () => {
    const started = beginDictation(100);
    expect(started.status).toBe("dictating");
    const pending = receiveDictation(started, { text: "  2 tablets ", confidence: 0.92 }, 250);
    expect(pending.status).toBe("pending_confirm");
    expect(pending.text).toBe("2 tablets");
    expect(pending.confidence).toBe(0.92);
    // Not applied until explicitly confirmed.
    expect(confirmDictation(started).status).toBe("dictating");
  });

  it("repairs empty, non-final and low-confidence dictation instead of applying it", () => {
    const empty = receiveDictation(beginDictation(), { text: "   ", final: true });
    expect(empty).toMatchObject({ status: "repair", repairReason: "empty" });
    const nonFinal = receiveDictation(beginDictation(), { text: "Ibuprofen", final: false });
    expect(nonFinal).toMatchObject({ status: "repair", repairReason: "empty" });
    const low = receiveDictation(beginDictation(), { text: "Ibuprofen", confidence: 0.2, final: true });
    expect(low).toMatchObject({ status: "repair", repairReason: "low_confidence" });
    expect(low.text).toBeUndefined();
  });

  it("confirm applies the pending text; reject discards it and never resurrects a confirmed one", () => {
    const pending = receiveDictation(beginDictation(), { text: "2 tablets", confidence: 0.9 });
    const confirmed = confirmDictation(pending);
    expect(confirmed.status).toBe("confirmed");
    expect(confirmed.text).toBe("2 tablets");
    expect(rejectDictation(confirmed).status).toBe("confirmed");
    const rejected = rejectDictation(pending);
    expect(rejected.status).toBe("rejected");
    expect(rejected.text).toBeUndefined();
    expect(confirmDictation(rejected).status).toBe("rejected");
  });

  it("marks unavailable sessions and checks the apply budget", () => {
    expect(markDictationUnavailable(beginDictation(), "no_recorder")).toMatchObject({ status: "unavailable", unavailableReason: "no_recorder" });
    expect(dictationApplyWithinBudget(100, 100 + VOICE_LATENCY_BUDGET_MS.dictationApply)).toBe(true);
    expect(dictationApplyWithinBudget(100, 100 + VOICE_LATENCY_BUDGET_MS.dictationApply + 1)).toBe(false);
  });
});

describe("transcript repair evaluation", () => {
  it("repairs empty and whitespace-only results", () => {
    for (const text of ["", "   ", "\n\t"]) {
      expect(evaluateTranscriptResult({ text })).toEqual({ kind: "repair", reason: "empty", promptKey: "voice.repair.empty" });
    }
    expect(repairPromptKey("empty")).toBe("voice.repair.empty");
  });

  it("repairs no-speech results even if a stale transcript is present", () => {
    expect(evaluateTranscriptResult({ text: "hello", hadSpeech: false })).toEqual({
      kind: "repair",
      reason: "no_speech",
      promptKey: "voice.repair.noSpeech",
    });
  });

  it("repairs low-confidence results and accepts at or above the threshold", () => {
    expect(LOW_CONFIDENCE_THRESHOLD).toBe(0.55);
    expect(evaluateTranscriptResult({ text: "mujhe khansi hai", confidence: 0.2 })).toEqual({
      kind: "repair",
      reason: "low_confidence",
      promptKey: "voice.repair.lowConfidence",
    });
    expect(evaluateTranscriptResult({ text: "  mujhe khansi hai ", confidence: 0.55 })).toEqual({ kind: "accepted", text: "mujhe khansi hai" });
    expect(evaluateTranscriptResult({ text: "fever", confidence: null })).toEqual({ kind: "accepted", text: "fever" });
    expect(evaluateTranscriptResult({ text: "fever" })).toEqual({ kind: "accepted", text: "fever" });
  });
});

describe("voice intents (final transcripts only)", () => {
  class FakeVoiceIntentProvider implements VoiceIntentProvider {
    calls = 0;
    constructor(private readonly results: readonly { text: string; final: boolean }[]) {}
    async transcribeOnce(): Promise<{ text: string; final: boolean }> {
      const result = this.results[this.calls] ?? { text: "", final: true };
      this.calls += 1;
      return result;
    }
  }

  it("non-final transcripts are ignored; a final transcript is returned trimmed", async () => {
    const provider = new FakeVoiceIntentProvider([
      { text: "Approve reminder tomorrow", final: false },
      { text: "  Approve reminder tomorrow morning  ", final: true },
    ]);
    expect(await transcribeFinal(provider)).toBeNull();
    expect(await transcribeFinal(provider)).toBe("Approve reminder tomorrow morning");
  });

  it("empty final transcripts yield no intent", async () => {
    const provider = new FakeVoiceIntentProvider([{ text: "   ", final: true }]);
    expect(await transcribeFinal(provider)).toBeNull();
  });

  it("confirm phrases match Sancho's set and reject phrases are separate", () => {
    expect([...CONFIRM_PHRASES]).toEqual(["confirm", "confirm approval", "approve"]);
    expect(confirmEventFromText("Confirm approval", 2000)).toEqual({ type: "confirm", via: "voice", nowMs: 2000 });
    expect(confirmEventFromText("Tell me about reminders", 2000)).toBeNull();
    expect(confirmEventFromText("confirm approval please", 2000)).toBeNull();
    expect(rejectEventFromText("Cancel", 3000)).toEqual({ type: "reject", via: "voice", nowMs: 3000 });
    expect(rejectEventFromText("cancel that", 3000)).toBeNull();
    expect(voiceIntentFromText("  APPROVE ")).toEqual({ kind: "confirm" });
    expect(voiceIntentFromText("reject")).toEqual({ kind: "reject" });
    expect(voiceIntentFromText("what is the weather")).toBeNull();
    expect([...REJECT_PHRASES]).toContain("discard");
  });
});

describe("hold-to-talk with tap mirror", () => {
  it("press-and-hold starts on press and stops on release after the hold threshold", () => {
    const down = reduceHoldToTalk(IDLE_HOLD_TO_TALK, { type: "pointerDown", atMs: 1000 });
    expect(down.effect).toBe("start");
    expect(down.state.phase).toBe("holding");
    expect(isHoldToTalkListening(down.state)).toBe(true);
    const up = reduceHoldToTalk(down.state, { type: "pointerUp", atMs: 1000 + HOLD_THRESHOLD_MS });
    expect(up.effect).toBe("stop");
    expect(up.state.phase).toBe("idle");
  });

  it("a quick tap latches listening on and the next tap stops it", () => {
    const down = reduceHoldToTalk(IDLE_HOLD_TO_TALK, { type: "pointerDown", atMs: 1000 });
    const up = reduceHoldToTalk(down.state, { type: "pointerUp", atMs: 1120 });
    expect(up.effect).toBe("latch");
    expect(up.state.phase).toBe("toggled");
    const secondDown = reduceHoldToTalk(up.state, { type: "pointerDown", atMs: 2000 });
    expect(secondDown.state.phase).toBe("toggled_held");
    const secondUp = reduceHoldToTalk(secondDown.state, { type: "pointerUp", atMs: 2050 });
    expect(secondUp.effect).toBe("stop");
  });

  it("keyboard Space/Enter mirror the gesture and Escape cancels", () => {
    const down = reduceHoldToTalk(IDLE_HOLD_TO_TALK, { type: "keyDown", atMs: 10, key: " " });
    expect(down.effect).toBe("start");
    const up = reduceHoldToTalk(down.state, { type: "keyUp", atMs: 20, key: " " });
    expect(up.effect).toBe("latch");
    const cancel = reduceHoldToTalk(up.state, { type: "escape" });
    expect(cancel.effect).toBe("stop");
    expect(reduceHoldToTalk(IDLE_HOLD_TO_TALK, { type: "keyDown", atMs: 10, key: "a" }).effect).toBe("none");
    const holding = reduceHoldToTalk(IDLE_HOLD_TO_TALK, { type: "pointerDown", atMs: 5 }).state;
    expect(reduceHoldToTalk(holding, { type: "cancel" })).toEqual({ state: IDLE_HOLD_TO_TALK, effect: "stop" });
  });
});

describe("read-back speech controller (fake adapter)", () => {
  it("speaks the answer and reports ended/idle with sanitized telemetry", async () => {
    const telemetry = createVoiceTelemetrySink();
    const clock = createManualClock(1000);
    const adapter = new FakeTtsAdapter({ startLatencyMs: 120, clock, now: () => clock.now(), telemetry });
    const controller = createReadBackSpeechController(adapter, { now: () => clock.now(), telemetry });
    const outcome = await controller.speak("  hello there  ", "en-IN");
    expect(outcome).toBe("ended");
    expect(controller.status()).toBe("idle");
    expect(adapter.metadata).toEqual([{ locale: "en-IN", outcome: "ended", timeToStartMs: 120 }]);
    const events = telemetry.events();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ surface: "readback", locale: "en-IN", adapter: "fake", outcome: "ended", timeToStartMs: 120, withinBudget: true });
    expect(Object.keys(events[0]!).every((key) => (VOICE_TELEMETRY_ALLOWED_KEYS as readonly string[]).includes(key))).toBe(true);
  });

  it("reports unavailable honestly and never claims to speak", async () => {
    const adapter = new FakeTtsAdapter({ available: false });
    const controller = createReadBackSpeechController(adapter);
    expect(await controller.speak("hello", "en")).toBe("unavailable");
    expect(controller.status()).toBe("unavailable");
    expect(adapter.speakCalls).toBe(0);
  });

  it("barge-in stop cancels an in-flight utterance and a newer speak supersedes it", async () => {
    const adapter = new FakeTtsAdapter({ holdOpen: true });
    const controller = createReadBackSpeechController(adapter);
    const first = controller.speak("first", "en");
    expect(controller.status()).toBe("speaking");
    controller.stop();
    expect(await first).toBe("stopped");
    expect(controller.status()).toBe("stopped");
    expect(adapter.stopCalls).toBe(1);
    const second = controller.speak("second", "en");
    const third = controller.speak("third", "en");
    expect(await second).toBe("stopped");
    adapter.releaseAll("ended");
    expect(await third).toBe("ended");
  });

  it("barge-in controller stops both speech and recording", () => {
    let speech = 0;
    let recording = 0;
    const barge = createBargeInController({ stopSpeech: () => (speech += 1), stopRecording: () => (recording += 1) });
    barge.bargeIn();
    expect(barge.count()).toBe(1);
    expect(speech).toBe(1);
    expect(recording).toBe(1);
  });

  it("latency budgets and locale helpers behave as pinned", () => {
    expect(withinLatencyBudget("readBackStart", 100, 500)).toBe(true);
    expect(withinLatencyBudget("readBackStart", 100, 501)).toBe(false);
    expect(withinLatencyBudget("bargeInStop", 100, 99)).toBe(false);
    expect(resolveSpeechLocale("hi-Latn")).toBe("hi-IN");
    expect(resolveSpeechLocale("ta")).toBe("ta-IN");
    expect(resolveSpeechLocale("ar-SA")).toBe("ar-SA");
    expect(resolveSpeechLocale("en-GB")).toBe("en-IN");
    const voices = [
      { lang: "en-US", name: "Remote", localService: false },
      { lang: "en-IN", name: "Local", localService: true },
      { lang: "hi-IN", name: "Hindi", localService: true },
    ];
    expect(pickVoiceForLocale(voices, "en-IN")?.name).toBe("Local");
    expect(pickVoiceForLocale(voices, "hi-IN")?.name).toBe("Hindi");
    expect(pickVoiceForLocale(voices, "fr-FR")).toBeNull();
  });
});

describe("voice telemetry sanitizer", () => {
  it("drops unknown fields (transcripts, paths) and malformed records", () => {
    const clean = sanitizeVoiceTelemetry({
      surface: "cli",
      locale: "en-IN",
      adapter: "groq",
      outcome: "accepted",
      atMs: 1234,
      durationMs: 50,
      transcript: "secret words",
      path: "/home/user/secret.wav",
    });
    expect(clean).toEqual({ surface: "cli", locale: "en-IN", adapter: "groq", outcome: "accepted", atMs: 1234, durationMs: 50 });
    expect(sanitizeVoiceTelemetry({ surface: "nope", locale: "en", adapter: "a", outcome: "accepted", atMs: 1 })).toBeNull();
    expect(sanitizeVoiceTelemetry({ surface: "cli", locale: "en", adapter: "a", outcome: "accepted", atMs: -1 })).toBeNull();
    expect(sanitizeVoiceTelemetry({ surface: "cli", locale: "not a locale!", adapter: "a", outcome: "accepted", atMs: 1 })).toBeNull();
  });
});
