/**
 * Regression for SANC-640 D2: session appends are serialized so concurrent
 * fire-and-forget writes land on disk in call order and no lines interleave.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../session.js";

describe("serialized session appends", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "session-append-order-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("persists 60 concurrent appends in exact call order", async () => {
    const store = new SessionStore(tmpDir);
    const session = await store.create(`race-${Date.now()}`);
    const N = 60;
    await Promise.all(
      Array.from({ length: N }, (_, i) =>
        session.append({
          type: "message",
          ts: new Date().toISOString(),
          message: { role: "assistant", content: [{ type: "text", text: `m${i}` }] },
        }),
      ),
    );
    const messages = await session.messages();
    expect(messages).toHaveLength(N);
    const texts = messages.map((m) =>
      Array.isArray(m.content) ? m.content.map((p) => (p.type === "text" ? p.text : "")).join("") : String(m.content),
    );
    expect(texts).toEqual(Array.from({ length: N }, (_, i) => `m${i}`));
    // Every line on disk is valid JSON (no interleaving).
    const raw = await session.replayAllTrusted();
    expect(raw.filter((e) => e.type === "message")).toHaveLength(N);
  });
});
