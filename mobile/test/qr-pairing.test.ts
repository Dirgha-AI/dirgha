/**
 * QR pairing boundary: payload parsing, injectable camera, permission denial,
 * cancellation, single stop, and instrumentation that never carries the code.
 *
 * Run with:
 *   node --experimental-strip-types --test mobile/test/qr-pairing.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PairingDisplay,
  PairingScanner,
  buildPairingPayload,
  parsePairingPayload,
  type CameraPort,
} from "../src/ios/qr-pairing.ts";

const CODE = `pair_${"a".repeat(24)}`;

interface FakeCamera extends CameraPort {
  calls: { permission: number; start: number; stop: number };
  started: Promise<void>;
  emitCode(text: string): void;
  emitError(): void;
}

function fakeCamera(options: {
  permission?: "granted" | "denied" | "unavailable";
  permissionError?: Error;
  startError?: Error;
  emitCode?: string;
  emitError?: boolean;
} = {}): FakeCamera {
  const calls = { permission: 0, start: 0, stop: 0 };
  let handlers: { onCode(text: string): void; onError(error: { code: string; message: string }): void } | null =
    null;
  let markStarted: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  return {
    calls,
    started,
    emitCode(text) {
      handlers?.onCode(text);
    },
    emitError() {
      handlers?.onError({ code: "camera", message: "lost" });
    },
    async requestPermission() {
      calls.permission += 1;
      if (options.permissionError) throw options.permissionError;
      return options.permission ?? "granted";
    },
    async start(input) {
      calls.start += 1;
      handlers = input;
      if (options.startError) throw options.startError;
      if (options.emitCode) input.onCode(options.emitCode);
      if (options.emitError) input.onError({ code: "camera", message: "lost" });
      markStarted();
    },
    async stop() {
      calls.stop += 1;
    },
  };
}

test("pairing links round-trip and normalize the server", () => {
  assert.deepEqual(parsePairingPayload(buildPairingPayload({ code: CODE })), {
    ok: true,
    payload: { code: CODE },
  });
  assert.deepEqual(
    parsePairingPayload(buildPairingPayload({ code: CODE, server: "https://dirgha.ai/" })),
    { ok: true, payload: { code: CODE, server: "https://dirgha.ai" } },
  );
});

test("the https fallback reads the code from the fragment", () => {
  const link = `https://dirgha.ai/pair#code=${encodeURIComponent(CODE)}&server=${encodeURIComponent("https://cp.example.com")}`;
  assert.deepEqual(parsePairingPayload(link), {
    ok: true,
    payload: { code: CODE, server: "https://cp.example.com" },
  });
});

test("foreign, malformed and unsafe payloads are rejected", () => {
  const cases: Array<[string, string]> = [
    ["", "empty"],
    ["not a url", "not-pairing-link"],
    [`https://example.com/pair?code=${CODE}`, "not-pairing-link"],
    ["dirgha://pair", "missing-code"],
    ["dirgha://pair?code=short", "bad-code"],
    [`dirgha://pair?code=${CODE}&server=http://insecure.example`, "bad-server"],
    [`dirgha://pair?code=${CODE}&server=https://user:pass@example.com`, "bad-server"],
  ];
  for (const [raw, reason] of cases) {
    assert.deepEqual(parsePairingPayload(raw), { ok: false, reason }, raw);
  }
});

test("a scanned code is accepted and the camera stops exactly once", async () => {
  const camera = fakeCamera();
  const scanner = new PairingScanner(camera);
  const pending = scanner.scan();
  await camera.started;
  camera.emitCode(buildPairingPayload({ code: CODE }));
  camera.emitCode(buildPairingPayload({ code: CODE }));
  const result = await pending;
  assert.deepEqual(result, { status: "scanned", payload: { code: CODE } });
  assert.equal(camera.calls.stop, 1);
  assert.deepEqual(scanner.events, ["scan:started", "scan:code-accepted", "scan:stopped"]);
});

test("camera permission denial falls back to manual entry without starting", async () => {
  const camera = fakeCamera({ permission: "denied" });
  const result = await new PairingScanner(camera).scan();
  assert.equal(result.status, "denied");
  assert.equal(result.status === "denied" && result.fallback, "manual-entry");
  assert.equal(camera.calls.start, 0);
  assert.equal(camera.calls.stop, 0);
});

test("a throwing permission check is treated as unavailable", async () => {
  const camera = fakeCamera({ permissionError: new Error("no plugin") });
  const result = await new PairingScanner(camera).scan();
  assert.equal(result.status, "unavailable");
  assert.equal(result.status === "unavailable" && result.fallback, "manual-entry");
});

test("camera errors and start failures stop the camera and fall back", async () => {
  const errorCamera = fakeCamera({ emitError: true });
  const first = await new PairingScanner(errorCamera).scan();
  assert.equal(first.status, "unavailable");
  assert.equal(errorCamera.calls.stop, 1);

  const brokenCamera = fakeCamera({ startError: new Error("denied by os") });
  const second = await new PairingScanner(brokenCamera).scan();
  assert.equal(second.status, "unavailable");
  assert.equal(brokenCamera.calls.stop, 1);
});

test("an invalid code is reported and the camera stops", async () => {
  const camera = fakeCamera();
  const scanner = new PairingScanner(camera);
  const pending = scanner.scan();
  await camera.started;
  camera.emitCode("https://example.com/not-pairing");
  const result = await pending;
  assert.deepEqual(result, { status: "invalid", reason: "not-pairing-link" });
  assert.equal(camera.calls.stop, 1);
});

test("cancel resolves a pending scan and a second scan reports busy", async () => {
  const camera = fakeCamera();
  const scanner = new PairingScanner(camera);
  const pending = scanner.scan();
  await camera.started;
  assert.deepEqual(await scanner.scan(), { status: "busy" });
  assert.equal(await scanner.cancel(), true);
  assert.deepEqual(await pending, { status: "cancelled" });
  assert.equal(camera.calls.stop, 1);
  assert.equal(await scanner.cancel(), false);
});

test("instrumentation never carries the pairing code", async () => {
  const camera = fakeCamera();
  const scanner = new PairingScanner(camera);
  const pending = scanner.scan();
  await camera.started;
  camera.emitCode(buildPairingPayload({ code: CODE }));
  await pending;
  assert.ok(!scanner.events.join(" ").includes(CODE));
  assert.ok(!scanner.events.join(" ").includes("pair_"));
});

test("the display boundary renders and clears the payload", async () => {
  const shown: string[] = [];
  let cleared = 0;
  const display = new PairingDisplay({
    show: (payload) => {
      shown.push(payload);
    },
    clear: () => {
      cleared += 1;
    },
  });
  const payload = await display.show({ code: CODE });
  assert.equal(payload, buildPairingPayload({ code: CODE }));
  assert.deepEqual(shown, [payload]);
  assert.equal(display.payload, payload);
  await display.clear();
  assert.equal(cleared, 1);
  assert.equal(display.payload, null);
});
