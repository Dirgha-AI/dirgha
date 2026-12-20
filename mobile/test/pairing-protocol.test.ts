/**
 * Pairing link protocol, QR display port and instrumented scan flow.
 *
 * Run with:
 *   node --experimental-strip-types --test mobile/test/pairing-protocol.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildPairingDeepLink,
  normalizeServer,
  parsePairingDeepLink,
} from "../src/pairing/protocol.ts";
import { PairingQrView, type QrRenderer } from "../src/pairing/qr.ts";
import {
  scanPairingCode,
  type BarcodeScanner,
  type PairingScanEvent,
} from "../src/pairing/scanner.ts";

const CODE = `pair_${"a".repeat(24)}.${"s".repeat(43)}`;

test("a pairing deep link round-trips, with and without a server", () => {
  assert.deepEqual(parsePairingDeepLink(buildPairingDeepLink({ code: CODE })), { code: CODE });
  assert.deepEqual(
    parsePairingDeepLink(buildPairingDeepLink({ code: CODE, server: "https://dirgha.ai/" })),
    { code: CODE, server: "https://dirgha.ai" },
  );
});

test("the https fallback keeps the code in the fragment", () => {
  const link = `https://dirgha.ai/pair#code=${encodeURIComponent(CODE)}&server=${encodeURIComponent("https://cp.example.com")}`;
  assert.deepEqual(parsePairingDeepLink(link), { code: CODE, server: "https://cp.example.com" });
});

test("malformed or foreign links are rejected", () => {
  for (const raw of [
    "",
    "https://example.com/other#code=" + encodeURIComponent(CODE),
    "other://pair?code=" + encodeURIComponent(CODE),
    "dirgha://pair",
    "dirgha://pair?code=not-a-code",
    `dirgha://pair?code=${encodeURIComponent(CODE)}&server=javascript%3Aalert(1)`,
    `dirgha://pair?code=${encodeURIComponent(CODE)}&server=${encodeURIComponent("https://user:pass@example.com")}`,
  ]) {
    assert.equal(parsePairingDeepLink(raw), null, raw);
  }
  assert.throws(() => normalizeServer("javascript:alert(1)"));
});

test("the QR view renders the deep link and can be cleared", async () => {
  const rendered: string[] = [];
  let clears = 0;
  const renderer: QrRenderer = {
    render(payload) {
      rendered.push(payload);
    },
    clear() {
      clears += 1;
    },
  };
  const view = new PairingQrView(renderer);
  const shown = await view.show({ code: CODE, server: "https://dirgha.ai", expiresAt: "2026-12-19T00:02:00.000Z" });
  assert.deepEqual(rendered, [shown.payload]);
  assert.equal(parsePairingDeepLink(shown.payload)?.code, CODE);
  assert.equal(shown.expiresAt, "2026-12-19T00:02:00.000Z");
  assert.deepEqual(view.displayed, shown);
  await view.clear();
  assert.equal(clears, 1);
  assert.equal(view.displayed, null);
});

function scannerReturning(result: string | null): BarcodeScanner & { calls: number } {
  const scanner = {
    calls: 0,
    async scan() {
      scanner.calls += 1;
      return result;
    },
  };
  return scanner;
}

test("an instrumented scan reports phases without leaking the code", async () => {
  const events: PairingScanEvent[] = [];
  const scanner = scannerReturning(buildPairingDeepLink({ code: CODE }));
  const scanned = await scanPairingCode(scanner, (event) => events.push(event));
  assert.deepEqual(scanned, { code: CODE });
  assert.equal(scanner.calls, 1);
  assert.deepEqual(events, [
    { type: "scan_started" },
    { type: "scan_completed", codeLength: CODE.length },
  ]);
  const serialized = JSON.stringify(events);
  assert.equal(serialized.includes(CODE), false);
  assert.equal(serialized.includes(CODE.split(".")[1] as string), false);
});

test("a cancelled scan and a foreign QR are distinguished", async () => {
  const cancelled: PairingScanEvent[] = [];
  assert.equal(
    await scanPairingCode(scannerReturning(null), (event) => cancelled.push(event)),
    null,
  );
  assert.deepEqual(cancelled, [{ type: "scan_started" }, { type: "scan_cancelled" }]);

  const rejected: PairingScanEvent[] = [];
  assert.equal(
    await scanPairingCode(scannerReturning("https://example.com/menu"), (event) => rejected.push(event)),
    null,
  );
  assert.deepEqual(rejected, [
    { type: "scan_started" },
    { type: "scan_rejected", reason: "not_a_pairing_link" },
  ]);
});
