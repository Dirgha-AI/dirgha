import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createEndpointDetector, rmsLevel } from "../endpointing.js";
import {
  detectRecorder,
  listAudioInputDevices,
  parseArecordDevices,
  parseFfmpegDevices,
  readAudioFile,
  recordAudio,
  recordUntilSilence,
  type RecorderChild,
} from "../recorder.js";

function pcm16(samples: readonly number[]): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  samples.forEach((sample, index) => view.setInt16(index * 2, sample, true));
  return bytes;
}

describe("RMS level and endpointing", () => {
  it("computes RMS on a 0..1 scale from 16-bit PCM", () => {
    expect(rmsLevel(pcm16([0, 0, 0, 0]))).toBe(0);
    expect(rmsLevel(pcm16([16384, 16384]))).toBeCloseTo(0.5, 3);
    expect(rmsLevel(pcm16([-32768, -32768]))).toBeCloseTo(1, 3);
    expect(rmsLevel(new Uint8Array([1]))).toBe(0);
  });

  it("stops after the silence window once speech has been heard", () => {
    const detector = createEndpointDetector({ silenceMs: 3000, noSpeechTimeoutMs: 12000, maxDurationMs: 60000 });
    expect(detector.pushLevel(0.1, 0)).toBe("continue");
    expect(detector.heardSpeech()).toBe(true);
    expect(detector.pushLevel(0.01, 1000)).toBe("continue");
    expect(detector.pushLevel(0.01, 3999)).toBe("continue");
    expect(detector.pushLevel(0.01, 4000)).toBe("stop");
  });

  it("reports no_speech after the no-speech timeout and stops at the hard cap", () => {
    const detector = createEndpointDetector({ silenceMs: 3000, noSpeechTimeoutMs: 12000, maxDurationMs: 60000 });
    expect(detector.pushLevel(0.001, 0)).toBe("continue");
    expect(detector.pushLevel(0.001, 12000)).toBe("continue");
    expect(detector.pushLevel(0.001, 12001)).toBe("no_speech");
    const capped = createEndpointDetector({ maxDurationMs: 5000 });
    expect(capped.pushLevel(0.5, 0)).toBe("continue");
    expect(capped.pushLevel(0.5, 5000)).toBe("stop");
  });

  it("resets the silence timer when speech resumes", () => {
    const detector = createEndpointDetector({ silenceMs: 3000 });
    detector.pushLevel(0.1, 0);
    detector.pushLevel(0.0, 1000);
    detector.pushLevel(0.1, 2000);
    expect(detector.pushLevel(0.0, 3000)).toBe("continue");
    expect(detector.pushLevel(0.0, 5000)).toBe("continue");
    expect(detector.pushLevel(0.0, 6000)).toBe("stop");
  });
});

describe("recorder command construction", () => {
  it("builds arecord/sox/ffmpeg commands with and without a device", () => {
    const calls: Array<{ command: string; args: readonly string[] }> = [];
    const runner = (command: string, args: readonly string[]) => {
      calls.push({ command, args });
      return { status: 0 };
    };
    expect(recordAudio("arecord", "/tmp/a.wav", 5, { runner })).toBe(true);
    expect(calls[0]).toEqual({ command: "arecord", args: ["-d", "5", "-f", "S16_LE", "-r", "16000", "-c", "1", "/tmp/a.wav"] });
    recordAudio("arecord", "/tmp/a.wav", 5, { runner, device: "hw:1,0" });
    expect(calls[1]?.args).toContain("-D");
    expect(calls[1]?.args[calls[1].args.indexOf("-D") + 1]).toBe("hw:1,0");
    recordAudio("sox", "/tmp/b.wav", 5, { runner });
    expect(calls[2]?.command).toBe("sox");
    expect(calls[2]?.args.slice(0, 2)).toEqual(["-d", "-r"]);
    expect(calls[2]?.args).toContain("trim");
    recordAudio("ffmpeg", "/tmp/c.wav", 5, { runner, device: "plughw:0", platform: "linux" });
    expect(calls[3]?.args).toEqual(expect.arrayContaining(["-f", "alsa", "-i", "plughw:0"]));
    recordAudio("ffmpeg", "/tmp/d.wav", 5, { runner, device: "Microphone (Realtek Audio)", platform: "win32" });
    expect(calls[4]?.args).toEqual(expect.arrayContaining(["-f", "dshow", "-i", "audio=Microphone (Realtek Audio)"]));
    recordAudio("ffmpeg", "/tmp/e.wav", 5, { runner, platform: "darwin" });
    expect(calls[5]?.args).toEqual(expect.arrayContaining(["-f", "avfoundation", "-i", ":0"]));
    expect(recordAudio("arecord", "/tmp/a.wav", 5, { runner: () => ({ status: 1 }) })).toBe(false);
  });

  it("detects the first available recorder from PATH", () => {
    const bin = mkdtempSync(join(tmpdir(), "dirgha-rec-"));
    writeFileSync(join(bin, "ffmpeg"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(bin, "ffmpeg"), 0o755);
    expect(detectRecorder({ PATH: bin })).toBe("ffmpeg");
    expect(detectRecorder({ PATH: "/nonexistent" })).toBeNull();
  });
});

describe("audio input device listing", () => {
  it("parses arecord -l output into capture devices", () => {
    const raw = [
      "**** List of CAPTURE Hardware Devices ****",
      "card 0: PCH [HDA Intel PCH], device 0: ALC295 Analog [ALC295 Analog]",
      "  Subdevices: 1/1",
      "  Subdevice #0: subdevice #0",
      "card 1: USB [USB Audio Device], device 0: USB Audio [USB Audio]",
    ].join("\n");
    expect(parseArecordDevices(raw)).toEqual([
      { id: "hw:0,0", name: "card 0: HDA Intel PCH — device 0: ALC295 Analog" },
      { id: "hw:1,0", name: "card 1: USB Audio Device — device 0: USB Audio" },
    ]);
  });

  it("parses ffmpeg avfoundation and dshow device lists", () => {
    const mac = [
      "[AVFoundation indev @ 0x1] AVFoundation video devices:",
      "[AVFoundation indev @ 0x1] [0] FaceTime HD Camera",
      "[AVFoundation indev @ 0x1] AVFoundation audio devices:",
      "[AVFoundation indev @ 0x1] [0] MacBook Pro Microphone",
      "[AVFoundation indev @ 0x1] [1] External Mic",
    ].join("\n");
    expect(parseFfmpegDevices(mac, "darwin")).toEqual([
      { id: "0", name: "MacBook Pro Microphone" },
      { id: "1", name: "External Mic" },
    ]);
    const win = [
      '[dshow @ 0x1] "Microphone (Realtek Audio)" (audio)',
      '[dshow @ 0x1] "Integrated Camera" (video)',
    ].join("\n");
    expect(parseFfmpegDevices(win, "win32")).toEqual([{ id: "Microphone (Realtek Audio)", name: "Microphone (Realtek Audio)" }]);
  });

  it("lists devices through the platform tool and reports when none exists", () => {
    const bin = mkdtempSync(join(tmpdir(), "dirgha-rec-"));
    writeFileSync(join(bin, "arecord"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(bin, "arecord"), 0o755);
    const result = listAudioInputDevices({
      env: { PATH: bin },
      platform: "linux",
      run: () => ({ status: 0, stdout: "card 0: PCH [HDA Intel PCH], device 0: ALC295 Analog [ALC295 Analog]\n", stderr: "" }),
    });
    expect(result.recorder).toBe("arecord");
    expect(result.devices).toEqual([{ id: "hw:0,0", name: "card 0: HDA Intel PCH — device 0: ALC295 Analog" }]);
    const none = listAudioInputDevices({ env: { PATH: "/nonexistent" }, platform: "linux", run: () => ({ status: 1, stdout: "", stderr: "" }) });
    expect(none).toEqual({ recorder: null, devices: [], raw: "" });
    const ffmpegOnly = mkdtempSync(join(tmpdir(), "dirgha-rec-"));
    writeFileSync(join(ffmpegOnly, "ffmpeg"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(ffmpegOnly, "ffmpeg"), 0o755);
    let ran = false;
    const linuxFfmpeg = listAudioInputDevices({
      env: { PATH: ffmpegOnly },
      platform: "linux",
      run: () => {
        ran = true;
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    expect(linuxFfmpeg).toEqual({ recorder: "ffmpeg", devices: [], raw: "" });
    expect(ran).toBe(false);
  });
});

describe("audio file reading", () => {
  it("reads a file and rejects missing, empty and oversize files", () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-audio-"));
    const ok = join(dir, "clip.wav");
    writeFileSync(ok, new Uint8Array([1, 2, 3]));
    expect(readAudioFile(ok)).toEqual(new Uint8Array([1, 2, 3]));
    expect(() => readAudioFile(join(dir, "missing.wav"))).toThrowError(/not found/);
    const empty = join(dir, "empty.wav");
    writeFileSync(empty, new Uint8Array());
    expect(() => readAudioFile(empty)).toThrowError(/empty/);
    const big = join(dir, "big.wav");
    writeFileSync(big, new Uint8Array([0]));
    truncateSync(big, 25_000_001);
    expect(() => readAudioFile(big)).toThrowError(/too large/);
  });
});

describe("auto-stop recording (recordUntilSilence)", () => {
  function fakeChild(script: (child: FakeChild) => void): { factory: () => RecorderChild; child: FakeChild } {
    const child = new FakeChild();
    const factory = (): RecorderChild => {
      queueMicrotask(() => script(child));
      return child;
    };
    return { factory, child };
  }

  class FakeChild extends EventEmitter implements RecorderChild {
    stdout = new EventEmitter();
    killed = false;
    kill(): void {
      this.killed = true;
      this.emit("close", 0);
    }
    emitData(chunk: Uint8Array): void {
      this.stdout.emit("data", chunk);
    }
  }

  it("captures speech, stops after silence and wraps the PCM in a WAV", async () => {
    let now = 0;
    const { factory, child } = fakeChild((c) => {
      c.emitData(pcm16([1000, 1000, 1000, 1000]));
      now = 100;
      c.emitData(pcm16([0, 0, 0, 0]));
      now = 3200;
      c.emitData(pcm16([0, 0, 0, 0]));
    });
    const result = await recordUntilSilence("arecord", { spawnFactory: factory, now: () => now, silenceMs: 3000 });
    expect(result.reason).toBe("stopped");
    expect(result.heardSpeech).toBe(true);
    expect(child.killed).toBe(true);
    expect(Buffer.from(result.wav.subarray(0, 4)).toString("ascii")).toBe("RIFF");
    expect(result.wav.byteLength).toBe(44 + 24);
  });

  it("reports no_speech when only silence is captured", async () => {
    let now = 0;
    const { factory } = fakeChild((c) => {
      c.emitData(pcm16([0, 0]));
      now = 12_100;
      c.emitData(pcm16([0, 0]));
    });
    const result = await recordUntilSilence("arecord", { spawnFactory: factory, now: () => now, noSpeechTimeoutMs: 12_000 });
    expect(result.reason).toBe("no_speech");
    expect(result.heardSpeech).toBe(false);
  });

  it("reports error when the recorder cannot start", async () => {
    const result = await recordUntilSilence("arecord", {
      spawnFactory: () => {
        throw new Error("spawn failed");
      },
    });
    expect(result.reason).toBe("error");
  });

  it("builds platform-specific ffmpeg raw capture arguments", async () => {
    const captured: string[][] = [];
    for (const platform of ["win32", "darwin", "linux"] as const) {
      const { factory } = fakeChild((c) => {
        c.emit("close", 0);
      });
      await recordUntilSilence("ffmpeg", {
        platform,
        device: platform === "linux" ? undefined : "Mic",
        spawnFactory: (command, args) => {
          captured.push([command, ...args]);
          return factory();
        },
      });
    }
    expect(captured[0]).toEqual(expect.arrayContaining(["ffmpeg", "-f", "dshow", "-i", "audio=Mic", "-f", "s16le"]));
    expect(captured[1]).toEqual(expect.arrayContaining(["ffmpeg", "-f", "avfoundation", "-i", ":Mic", "-f", "s16le"]));
    expect(captured[2]).toEqual(expect.arrayContaining(["ffmpeg", "-f", "alsa", "-i", "default", "-f", "s16le"]));
  });
});
